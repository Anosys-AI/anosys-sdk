"""
CLI entry point for anosys-claude-code.

Commands:
  install    Register the AnoSys Stop hook in ~/.claude/settings.json
  uninstall  Remove the AnoSys Stop hook from ~/.claude/settings.json
  status     Show current hook registration status
  privacy    Show or change what is collected (off | metadata | full)
  doctor     Show installed copies, the active hook and local files
  purge      Delete local queued records and logs
  mcp        Configure AnoSys Public MCP server and SKILL.md
  run        Execute the hook (invoked by Claude Code on every Stop event)
"""

import argparse
import asyncio
import sys

from anosys_sdk_core.hook_cli import (
    add_maintenance_parsers, add_privacy_parser, is_env_key_source, mask_key, print_doctor, resolve_install_api_key, vet_env_api_key,
)
from anosys_sdk_core.mcp_installer import add_mcp_install_flags, add_mcp_subparser, apply_install_mcp_flags
from anosys_sdk_core.privacy import METADATA, effective_level, write_consent

from anosys_sdk_claude_code.installer import (
    SETTINGS_PATH,
    hook_command,
    backup,
    get_anosys_hook_command,
    has_anosys_hook,
    load_settings,
    remove_env,
    remove_stop_hooks,
    update_env,
    update_stop_hooks,
    write_atomic,
    validate_api_key,
    check_api_key,
    existing_hook_key,
    OTEL_INGESTION_URL,
    apply_otel_env,
    claude_code_version,
    has_anosys_otel,
    load_otel_state,
    otel_conflict,
    otel_env,
    otel_inheritance_warning,
    remove_otel_env,
    save_otel_state,
)

INGESTION_URL = OTEL_INGESTION_URL


def _prompt(prompt: str, default: str = "") -> str:
    try:
        val = input(prompt).strip()
        return val if val else default
    except (EOFError, KeyboardInterrupt):
        print()
        sys.exit(0)


def cmd_install(args: argparse.Namespace) -> None:
    print("\nAnoSys Claude Code Hook Installer")
    print("=" * 40)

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
        api_key, key_checked = vet_env_api_key(api_key, key_source, lambda k: check_api_key(k, "claudecode"))
    if not api_key and not yes:
        api_key = _prompt("AnoSys API key for logs (leave blank to skip): ")
    if api_key and not key_checked:
        print("Validating Logs API key...")
        if not validate_api_key(api_key, "claudecode"):
            print("⚠️  Warning: Logs API key validation failed (invalid key or incompatible type).")
        else:
            print("✅ Logs API key is valid.")

    # Claude Code's own OTel export is a separate opt-in (--otel-key): it tags
    # every event with your account email and organization ids.
    otel_api_key = args.otel_key
    if otel_api_key:
        print("Validating OTEL API key...")
        if not validate_api_key(otel_api_key, "otel"):
            print("⚠️  Warning: OTEL API key validation failed (invalid key or incompatible type).")
        else:
            print("✅ OTEL API key is valid.")
    enable_otel = bool(otel_api_key)
    no_otel = getattr(args, "no_otel", False)
    if enable_otel and no_otel:
        print("Error: --otel-key and --no-otel cannot be used together.", file=sys.stderr)
        sys.exit(1)
    if enable_otel:
        warning = otel_inheritance_warning(claude_code_version())
        if warning:
            print(f"⚠️  {warning}", file=sys.stderr)

    auto_update = args.auto_update
    if auto_update is None:
        if yes:
            auto_update = True
        else:
            choice = _prompt("Would you like to automatically update ~/.claude/settings.json? (Y/n): ", "y").lower()
            auto_update = choice != 'n'

    new_env: dict = {
        "ANOSYS_HOOK_DRY_RUN": "false",
    }
    if api_key:
        new_env["ANOSYS_HOOK_APIKEY"] = api_key
    # Prompts and tool details stay out of Claude Code's telemetry: we never set
    # OTEL_LOG_USER_PROMPTS or OTEL_LOG_TOOL_DETAILS.

    if getattr(args, "redaction", False):
        write_consent(METADATA, method="install --redaction")

    if auto_update:
        print(f"\nUpdating {SETTINGS_PATH} ...")
        settings = load_settings()
        # No new key (e.g. `install -y --no-otel`): keep the one already installed, never wipe it.
        kept_key = False
        if not api_key and existing_hook_key(settings):
            api_key = existing_hook_key(settings)
            new_env["ANOSYS_HOOK_APIKEY"] = api_key
            kept_key = True
        backup_path = backup()
        settings = update_env(settings, new_env)
        settings = update_stop_hooks(settings, hook_command())
        otel_state = load_otel_state()
        otel_state_changed = False
        otel_removed = False
        if no_otel:
            otel_removed = has_anosys_otel(settings) or bool(otel_state)
            settings = remove_otel_env(settings, otel_state)
            otel_state, otel_state_changed = None, True
        elif enable_otel:
            conflict = otel_conflict(settings, otel_state)
            if conflict:
                print(f"⚠️  {conflict} is already set to another destination in {SETTINGS_PATH}; "
                      "Claude Code OTel export to AnoSys was NOT enabled, to keep your own collector. "
                      "Remove that setting and run install --otel-key again to switch.", file=sys.stderr)
                enable_otel = False
            else:
                settings, otel_state = apply_otel_env(settings, otel_api_key, otel_state)
                otel_state_changed = True
        write_atomic(SETTINGS_PATH, settings)
        if otel_state_changed:
            save_otel_state(otel_state)

        if backup_path:
            print(f"  Backed up original settings -> {backup_path}")
        print(f"  Hook command registered: {hook_command()}")
        print(f"  Ingestion URL: {INGESTION_URL}")
        if kept_key:
            print(f"  Logs API key: kept the existing key ({mask_key(api_key)})")
        elif api_key:
            print(f"  Logs API key: {mask_key(api_key)}")
        level, source = effective_level()
        print(f"  Collecting: {level} (from {source})")
        if enable_otel:
            print(f"  Claude Code OTel export: enabled ({INGESTION_URL}); metrics, events and traces (beta); events include your account email")
            print("    Set in ~/.claude/settings.json env; Claude Code does not pass OTEL_* on to the commands it runs.")
            print("    Remove with: anosys-claude-code install --no-otel (or uninstall)")
        elif otel_removed:
            print("  Claude Code OTel export: removed (earlier values restored)")
        print("\nBy default only metadata is sent (no prompts, answers, tool output or files).")
        print("To send full content, accept the data-collection policy: anosys-claude-code privacy full")
        print("\nDone. The hook will fire automatically after each Claude Code session.")
        apply_install_mcp_flags("claude-code", args)
    else:
        print("\n================================================================")
        print("Add the following to your ~/.claude/settings.json file options:")
        print("")
        
        # Keys are shown as placeholders: never print a whole key.
        shown_env = {**new_env, **(otel_env("<your OTel API key>") if enable_otel else {})}
        if shown_env.get("ANOSYS_HOOK_APIKEY"):
            shown_env["ANOSYS_HOOK_APIKEY"] = "<your logs API key>"
        manual_config = {
            "env": shown_env,
            "hooks": {
                "Stop": [
                    {
                        "owner": "anosys",
                        "hooks": [
                            {
                                "type": "command",
                                "command": hook_command(),
                            }
                        ]
                    }
                ]
            }
        }
        
        import json
        print(json.dumps(manual_config, indent=2))
        print("")
        print("================================================================")


def cmd_uninstall(args: argparse.Namespace) -> None:
    print(f"\nRemoving AnoSys hook from {SETTINGS_PATH} ...")
    settings = load_settings()
    otel_state = load_otel_state()
    had_otel = has_anosys_otel(settings) or bool(otel_state)
    if not has_anosys_hook(settings) and not had_otel:
        print("  No AnoSys hook found — nothing to remove.")
        return
    backup_path = backup()
    settings = remove_stop_hooks(settings)
    settings = remove_env(settings, otel_state)
    write_atomic(SETTINGS_PATH, settings)
    save_otel_state(None)
    if backup_path:
        print(f"  Backed up original settings -> {backup_path}")
    if had_otel:
        print("  Claude Code OTel export removed (earlier values restored).")
    print("  AnoSys hook removed successfully.")


def _print_otel_status(settings: dict) -> None:
    """The Claude Code OTel export part of `status`, shown with or without the Stop hook."""
    import re
    env = settings.get("env") or {}
    if not has_anosys_otel(settings):
        print("  Claude Code OTel export to AnoSys: not set")
        return
    print(f"  Claude Code OTel export to AnoSys: ENABLED ({env.get('OTEL_EXPORTER_OTLP_ENDPOINT') or INGESTION_URL})")
    match = re.search(r"anosys-apikey=([^,]*)", str(env.get("OTEL_EXPORTER_OTLP_HEADERS") or ""))
    otel_api_key = match.group(1) if match else None
    if otel_api_key:
        print("Validating OTEL API key...")
        if not validate_api_key(otel_api_key, "otel"):
            print("⚠️  Warning: OTEL API key validation failed (invalid key or incompatible type).")
        else:
            print("✅ OTEL API key is valid.")
    else:
        print("  OTEL API key: set (unable to extract key)")


def cmd_status(args: argparse.Namespace) -> None:
    settings = load_settings()
    if has_anosys_hook(settings):
        cmd = get_anosys_hook_command(settings)
        print("AnoSys hook is INSTALLED")
        print(f"  Command: {cmd}")
        env = settings.get("env", {})
        print(f"  Ingestion URL: {INGESTION_URL}")

        if "ANOSYS_HOOK_APIKEY" in env:
            api_key = env.get("ANOSYS_HOOK_APIKEY")
            print("Validating Logs API key...")
            if not validate_api_key(api_key, "claudecode"):
                print("⚠️  Warning: Logs API key validation failed (invalid key or incompatible type).")
            else:
                print("✅ Logs API key is valid.")
        else:
            print("  Logs API key: not set")

        _print_otel_status(settings)

        level, source = effective_level()
        print(f"  Collecting: {level} (from {source})")
    else:
        print("AnoSys hook is NOT installed.")
        if has_anosys_otel(settings):
            # uninstall removes an OTel-only install, so status reports it too
            _print_otel_status(settings)
            print("  Remove it with 'anosys-claude-code install --no-otel' or 'uninstall'.")
        else:
            print("  Run 'anosys-claude-code install' to set it up.")


def cmd_run(args: argparse.Namespace) -> None:
    from anosys_sdk_core.hook_cli import run_hook_safely
    from anosys_sdk_claude_code.hook_runner import log, main
    run_hook_safely(lambda: asyncio.run(main()), log)


def _purge_paths():
    from anosys_sdk_claude_code import hook_runner as h
    from anosys_sdk_claude_code.mapper import UNHANDLED_LOG_PATH
    # hook_state.json is kept on purpose: deleting it would re-send this session
    return [h.PENDING_RECORDS_FILE, h.LOG_FILE, h.LOG_FILE.with_name(h.LOG_FILE.name + ".1"),
            h.LOG_FILE.with_name(h.LOG_FILE.name + ".2"), h.PAUSE_FILE, UNHANDLED_LOG_PATH]


def _doctor() -> None:
    from pathlib import Path
    from anosys_sdk_claude_code import hook_runner as h
    from anosys_sdk_claude_code.mapper import UNHANDLED_LOG_PATH
    settings = load_settings()
    print_doctor(
        "anosys-claude-code", ["anosys-claude-code"], "anosys_sdk_claude_code.cli",
        get_anosys_hook_command(settings) if has_anosys_hook(settings) else None,
        {"settings": Path(SETTINGS_PATH), "state": h.STATE_FILE, "pending queue": h.PENDING_RECORDS_FILE,
         "log": h.LOG_FILE, "legacy dump": UNHANDLED_LOG_PATH},
    )


def main() -> None:
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    try:
        sys.stderr.reconfigure(encoding='utf-8')
    except Exception:
        pass

    parser = argparse.ArgumentParser(
        prog="anosys-claude-code",
        description="AnoSys observability hook for Claude Code"
    )
    sub = parser.add_subparsers(dest="command", metavar="COMMAND")
    sub.required = True

    p_install = sub.add_parser("install", help="Register the AnoSys Stop hook")
    p_install.add_argument("--api-key", metavar="KEY",
                           help="AnoSys API key for logs (visible in shell history and ps; prefer --api-key-file or $ANOSYS_API_KEY)")
    p_install.add_argument("--api-key-file", metavar="PATH",
                           help="Read the logs API key from a file (first line). Without --api-key or this, $ANOSYS_API_KEY is used, then a prompt")
    p_install.add_argument("-y", "--yes", "--non-interactive", dest="yes", action="store_true", default=False, help="Automatic yes to prompts (non-interactive mode)")
    # Kept so old install commands still work; collection is set with `privacy`
    p_install.add_argument("--redaction", action="store_true", help=argparse.SUPPRESS)
    p_install.add_argument("--no-redaction", action="store_true", help=argparse.SUPPRESS)
    p_install.add_argument("--otel-key", metavar="KEY",
                           help="Also enable Claude Code's own OTel export (includes your account email)")
    p_install.add_argument("--no-otel", action="store_true", default=False,
                           help="Remove Claude Code's OTel export to AnoSys and restore the values it replaced")
    p_install.add_argument("--auto-update", action="store_true", default=None, help="Automatically update settings.json")
    p_install.add_argument("--no-auto-update", action="store_false", dest="auto_update", help="Do not automatically update settings.json")
    add_mcp_install_flags(p_install)
    p_install.set_defaults(func=cmd_install)

    p_uninstall = sub.add_parser("uninstall", help="Remove the AnoSys Stop hook")
    p_uninstall.set_defaults(func=cmd_uninstall)

    p_status = sub.add_parser("status", help="Show hook registration status")
    p_status.set_defaults(func=cmd_status)

    add_privacy_parser(sub, "anosys-claude-code")
    add_maintenance_parsers(sub, _purge_paths, _doctor)
    add_mcp_subparser(sub, "claude-code")

    p_run = sub.add_parser("run", help="Execute the hook (called by Claude Code)")
    p_run.set_defaults(func=cmd_run)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
