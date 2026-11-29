"""
CLI entry point for anosys-codex.

Commands:
  install    Register the AnoSys notify hook in ~/.codex/config.toml
  uninstall  Remove the AnoSys notify hook from ~/.codex/config.toml
  status     Show current hook registration status
  privacy    Show or change what is collected (off | metadata | full)
  doctor     Show installed copies, the active hook and local files
  purge      Delete local queued records and logs
  mcp        Configure AnoSys Public MCP server and SKILL.md
  run        Execute the hook (invoked by Codex CLI on notify events)
"""

from __future__ import annotations

import argparse
import json
import sys

from anosys_sdk_core.hook_cli import (
    add_maintenance_parsers, add_privacy_parser, is_env_key_source, mask_key, print_doctor, resolve_install_api_key, vet_env_api_key,
)
from anosys_sdk_core.mcp_installer import add_mcp_install_flags, add_mcp_subparser, apply_install_mcp_flags
from anosys_sdk_core.privacy import METADATA, effective_level, write_consent

from anosys_sdk_codex.installer import (
    INGESTION_URL,
    OtelConfigError,
    hook_command,
    backup,
    get_config_path,
    get_env_path,
    has_anosys_hook,
    has_anosys_otel,
    load_toml,
    remove_codex_config,
    remove_codex_env,
    remove_codex_otel,
    update_codex_config,
    update_codex_env,
    update_codex_otel,
    validate_api_key,
    check_api_key,
    read_codex_env_key,
)


def _prompt(prompt: str, default: str = "") -> str:
    try:
        val = input(prompt).strip()
        return val if val else default
    except (EOFError, KeyboardInterrupt):
        print()
        sys.exit(0)


def cmd_install(args: argparse.Namespace) -> None:
    print("\nAnoSys OpenAI Codex Hook Installer")
    print("=" * 45)

    yes = getattr(args, "yes", False)

    try:
        api_key, key_source = resolve_install_api_key(args.api_key, getattr(args, "api_key_file", None))
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)
    if api_key and key_source != "--api-key":
        print(f"Using the logs API key from {key_source} ({mask_key(api_key)}).")
    # A key from the environment (or .env) may be another integration's: check it before saving it.
    key_checked = False
    if api_key and is_env_key_source(key_source):
        api_key, key_checked = vet_env_api_key(api_key, key_source, lambda k: check_api_key(k, "cc"))
    if not api_key and not yes:
        api_key = _prompt("AnoSys API key for logs (leave blank to skip): ")

    if api_key and not key_checked:
        print("Validating Logs API key...")
        if not validate_api_key(api_key, "cc"):
            print("⚠️  Warning: Logs API key validation failed: key does not belong to a CC (Claude Code / Codex) pixel or is invalid.")
        else:
            print("✅ Logs API key is valid (CC pixel).")

    # Codex's own OTel export is a separate opt-in (--otel-key): its events carry
    # your account email. Prompt text stays out (log_user_prompt = false).
    otel_key = (getattr(args, "otel_key", None) or "").strip()
    if otel_key:
        print("Validating OTEL API key...")
        if not validate_api_key(otel_key, "otel"):
            print("⚠️  Warning: OTEL API key validation failed (invalid key or incompatible type).")
        else:
            print("✅ OTEL API key is valid.")

    auto_update = args.auto_update
    if auto_update is None:
        if yes:
            auto_update = True
        else:
            choice = _prompt("Would you like to automatically update ~/.codex/config.toml? (Y/n): ", "y").lower()
            auto_update = choice != "n"

    config_path = get_config_path()
    env_path = get_env_path()

    if getattr(args, "redaction", False):
        write_consent(METADATA, method="install --redaction")

    if auto_update:
        print(f"\nUpdating {config_path} ...")
        backup_path = backup(config_path)
        update_codex_config(path=config_path)
        # No new key (e.g. `install --otel-key ...` alone): keep the one already installed, never wipe it.
        kept_key = False
        if not api_key and read_codex_env_key(env_path):
            api_key, kept_key = read_codex_env_key(env_path), True
        update_codex_env(api_key=api_key, path=env_path)
        otel_note = None
        if otel_key:
            try:
                update_codex_otel(otel_key, path=config_path)
                otel_note = (f"  Codex OTel export: enabled ({INGESTION_URL}/v1/...); "
                             "events include your account email, prompts are not logged")
            except OtelConfigError as exc:
                otel_note = f"  ⚠️  Codex OTel export NOT enabled: {exc}"

        if backup_path:
            print(f"  Backed up original settings -> {backup_path}")
        print(f"  Hook command registered in notify: {hook_command()}")
        print(f"  Ingestion URL: {INGESTION_URL}")
        if kept_key:
            print(f"  Logs API key: kept the existing key ({mask_key(api_key)})")
        elif api_key:
            print(f"  Logs API key: {mask_key(api_key)}")
        level, source = effective_level()
        print(f"  Collecting: {level} (from {source})")
        if otel_note:
            print(otel_note)
        print("\n✅ Codex hook installed successfully.")
        print("\nBy default only metadata is sent (no prompts, answers, commands or files).")
        print("To send full content, accept the data-collection policy: anosys-codex privacy full")
        print("\nRestart Codex CLI to load the notification command.")
        print("   The notify callback is separate from lifecycle hooks listed by /hooks.")
        print("   Verify callback execution and delivery in ~/.codex/state/anosys_hook.log.\n")
        apply_install_mcp_flags("codex", args)
    else:
        print("\n================================================================")
        print("Add the following to your ~/.codex/config.toml file:")
        print(f"\nnotify = {json.dumps(hook_command())}\n")
        print("And create ~/.codex/anosys-env.sh with:")
        print(f'export ANOSYS_HOOK_APIKEY="{"<your logs API key>" if api_key else ""}"')
        print(f'export ANOSYS_HOOK_ENDPOINT_URL="{INGESTION_URL}"')
        print("================================================================\n")


def cmd_uninstall(args: argparse.Namespace) -> None:
    print("\nAnoSys OpenAI Codex Hook Uninstaller")
    print("=" * 45)

    config_path = get_config_path()
    env_path = get_env_path()

    backup_path = backup(config_path)
    removed_config = remove_codex_config(config_path)
    removed_env = remove_codex_env(env_path)
    try:
        removed_otel = remove_codex_otel(config_path)
    except OtelConfigError as exc:
        removed_otel = False
        print(f"  ⚠️  Could not remove the Anosys [otel] block: {exc}")

    if backup_path:
        print(f"  Backed up settings -> {backup_path}")
    if removed_config:
        print(f"  Removed hook entry from {config_path}")
    else:
        print(f"  No AnoSys hook entry found in {config_path}")

    if removed_env:
        print(f"  Removed {env_path}")
    if removed_otel:
        print(f"  Removed the Anosys [otel] export from {config_path}")

    print("\n✅ AnoSys Codex hook uninstalled successfully.\n")


def cmd_status(args: argparse.Namespace) -> None:
    config_path = get_config_path()
    env_path = get_env_path()

    print("\nAnoSys Codex Hook Status")
    print("=" * 45)
    print(f"Codex Config: {config_path}")
    print(f"Env File:     {env_path}")

    if not config_path.is_file():
        print("\n⚠️  Codex config.toml does not exist.")
        return

    data = load_toml(config_path)
    installed = has_anosys_hook(data)

    level, source = effective_level()
    if installed:
        print("\nStatus: ✅ Installed and active in config.toml")
        print(f"Collecting: {level} (from {source})")
        notify_list = data.get("notify", [])
        print(f"Notify hooks: {notify_list}")
    else:
        print("\nStatus: ❌ Not registered in config.toml")

    if env_path.is_file():
        print("Env file exists: ✅ Yes")
    else:
        print("Env file exists: ❌ No")
    print(f"Codex OTel export: {'✅ Anosys.ai' if has_anosys_otel(config_path) else '— not set up by Anosys'}")
    print()


def cmd_run(args: argparse.Namespace) -> None:
    from anosys_sdk_codex.hook_runner import run
    run(sys.argv[2:])


def _purge_paths():
    from anosys_sdk_codex import hook_runner as h
    return [h.PENDING_FILE, h.LOG_FILE, h.LOG_FILE.with_name(h.LOG_FILE.name + ".1"),
            h.LOG_FILE.with_name(h.LOG_FILE.name + ".2"), h.PAUSE_FILE]


def _doctor() -> None:
    from anosys_sdk_codex import hook_runner as h
    data = load_toml(get_config_path())
    print_doctor(
        "anosys-codex", ["anosys-codex"], "anosys_sdk_codex.hook_runner",
        json.dumps(data.get("notify")) if has_anosys_hook(data) else None,
        {"config": get_config_path(), "env file": get_env_path(), "state": h.STATE_FILE,
         "pending queue": h.PENDING_FILE, "log": h.LOG_FILE},
    )


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="anosys-codex",
        description="AnoSys CLI integration for OpenAI Codex",
    )
    subparsers = parser.add_subparsers(dest="command", help="Available commands")

    p_install = subparsers.add_parser("install", help="Install AnoSys hook into ~/.codex/config.toml")
    p_install.add_argument("--api-key", help="AnoSys logs API key (visible in shell history and ps; prefer --api-key-file or $ANOSYS_API_KEY)")
    p_install.add_argument("--api-key-file", metavar="PATH",
                           help="Read the logs API key from a file (first line). Without --api-key or this, $ANOSYS_API_KEY is used, then a prompt")
    p_install.add_argument("-y", "--yes", action="store_true", default=False, help="Automatic yes to prompts (non-interactive)")
    # Kept so old install commands still work; collection is set with `privacy`
    p_install.add_argument("--redaction", action="store_true", default=False, help=argparse.SUPPRESS)
    p_install.add_argument("--no-redaction", action="store_true", default=False, help=argparse.SUPPRESS)
    p_install.add_argument("--otel-key", metavar="KEY",
                           help="Also enable Codex's own OTel export (includes your account email; no prompts)")
    p_install.add_argument("--auto-update", dest="auto_update", action="store_true", default=None)
    p_install.add_argument("--no-auto-update", dest="auto_update", action="store_false")
    add_mcp_install_flags(p_install)
    p_install.set_defaults(func=cmd_install)

    p_uninstall = subparsers.add_parser("uninstall", help="Remove AnoSys hook from ~/.codex/config.toml")
    p_uninstall.set_defaults(func=cmd_uninstall)

    p_status = subparsers.add_parser("status", help="Check hook installation status")
    p_status.set_defaults(func=cmd_status)

    add_privacy_parser(subparsers, "anosys-codex")
    add_maintenance_parsers(subparsers, _purge_paths, _doctor)
    add_mcp_subparser(subparsers, "codex")

    p_run = subparsers.add_parser("run", help="Run the hook (invoked by Codex notify)")
    p_run.add_argument("rest", nargs=argparse.REMAINDER, help="Codex notification JSON")
    p_run.set_defaults(func=cmd_run)

    args = parser.parse_args(argv)
    if not hasattr(args, "func"):
        parser.print_help()
        sys.exit(1)

    args.func(args)


if __name__ == "__main__":
    main()
