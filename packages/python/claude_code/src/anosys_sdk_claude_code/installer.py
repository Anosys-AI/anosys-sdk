"""
Safely patch ~/.claude/settings.json with AnoSys-managed values.

Handles idempotent install/uninstall of the AnoSys Stop hook using
the {"owner": "anosys"} marker for safe roundtrip updates.
"""

import json
import os
import shutil
import sys
import tempfile
from typing import Optional

# Hook keys: always ours, removed on uninstall.
ANOSYS_ENV_KEYS = {
    "ANOSYS_HOOK_ENDPOINT_URL",
    "ANOSYS_HOOK_API_KEY",
    "ANOSYS_HOOK_APIKEY",
    "ANOSYS_CLAUDE_PIXEL",
    "ANOSYS_HOOK_DRY_RUN",
    "OTEL_EXPORTER_OTLP_ANOSYS_APIKEY",  # legacy — kept for clean uninstall
    "REDACTION",  # legacy — collection is set with `anosys-claude-code privacy`
}

# ── Claude Code's own OTel export (--otel-key) ────────────────────────────────
# These are generic names a user may also set for their own collector, so they
# are written only with --otel-key, the values they replaced are recorded in
# OTEL_STATE_PATH, and uninstall / --no-otel puts back exactly what was there.
# Claude Code (v2.1.128 and later) does not pass OTEL_* variables to the
# processes it starts (Bash tool, hooks, MCP servers), so these reach Claude
# Code's exporter only. Mirrors packages/js/claude-code/src/installer.js.

OTEL_INGESTION_URL = "https://api.anosys.ai/ingestion"
OTEL_MIN_CLAUDE_VERSION = "2.1.128"
OTEL_STATE_PATH = os.path.expanduser("~/.claude/state/anosys_otel_env.json")


def otel_env(otel_api_key: str) -> dict:
    """The env block --otel-key writes. Traces need the beta flag as well (Claude Code docs, monitoring-usage)."""
    return {
        "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
        "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
        "OTEL_SERVICE_NAME": "claude-code",
        "OTEL_TRACES_EXPORTER": "otlp",
        "OTEL_METRICS_EXPORTER": "otlp",
        "OTEL_LOGS_EXPORTER": "otlp",
        "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
        "OTEL_EXPORTER_OTLP_ENDPOINT": OTEL_INGESTION_URL,
        "OTEL_EXPORTER_OTLP_HEADERS": f"anosys-apikey={otel_api_key}",
        "OTEL_METRICS_INCLUDE_ACCOUNT_UUID": "false",
    }


# Values older versions wrote without a state file: removed only when the export points at AnoSys.
LEGACY_OTEL_VALUES = {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_SERVICE_NAME": "claude-code",
    "OTEL_TRACES_EXPORTER": "otlp",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": OTEL_INGESTION_URL,
    "OTEL_METRICS_INCLUDE_ACCOUNT_UUID": "false",
}


def _is_anosys_otel_headers(value: object) -> bool:
    return isinstance(value, str) and value.startswith("anosys-apikey=")


def load_otel_state(path: Optional[str] = None) -> Optional[dict]:
    try:
        with open(path or OTEL_STATE_PATH, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and isinstance(data.get("added"), dict) and isinstance(data.get("previous"), dict):
            return data
    except (OSError, ValueError):
        pass
    return None


def save_otel_state(state: Optional[dict], path: Optional[str] = None) -> None:
    path = path or OTEL_STATE_PATH
    if not state:
        try:
            os.unlink(path)
        except OSError:
            pass
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(state, fh, indent=2)
        fh.write("\n")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def otel_conflict(settings: dict, state: Optional[dict]) -> Optional[str]:
    """The env key that holds someone else's OTLP destination, or None. --otel-key does not take it over."""
    env = settings.get("env") or {}
    ours = (state or {}).get("added") or {}
    endpoint = env.get("OTEL_EXPORTER_OTLP_ENDPOINT")
    if endpoint is not None and endpoint != ours.get("OTEL_EXPORTER_OTLP_ENDPOINT") and endpoint != OTEL_INGESTION_URL:
        return "OTEL_EXPORTER_OTLP_ENDPOINT"
    headers = env.get("OTEL_EXPORTER_OTLP_HEADERS")
    if headers is not None and headers != ours.get("OTEL_EXPORTER_OTLP_HEADERS") and not _is_anosys_otel_headers(headers):
        return "OTEL_EXPORTER_OTLP_HEADERS"
    return None


def apply_otel_env(settings: dict, otel_api_key: str, state: Optional[dict] = None):
    """Write the --otel-key env; returns (settings, state) with the replaced values recorded."""
    values = otel_env(otel_api_key)
    env = dict(settings.get("env") or {})
    previous = dict((state or {}).get("previous") or {})
    added = (state or {}).get("added") or {}
    for key, value in values.items():
        # A key we already wrote keeps the value from before our first install.
        if key not in added or env.get(key) != added[key]:
            previous[key] = env.get(key) if key in env else None
        env[key] = value
    settings["env"] = env
    return settings, {"version": 1, "added": values, "previous": previous}


def remove_otel_env(settings: dict, state: Optional[dict] = None) -> dict:
    """Undo --otel-key: each key we wrote and that still holds our value goes back
    to what it was (or is removed). A key changed since is left alone. Without a
    state file (older installs) the keys are removed only when they hold the values
    older versions wrote and the export points at AnoSys."""
    env = dict(settings.get("env") or {})
    if state:
        for key, value in state["added"].items():
            if env.get(key) != value or key not in env:
                continue
            prev = state["previous"].get(key)
            if prev is None:
                env.pop(key, None)
            else:
                env[key] = prev
    elif env.get("OTEL_EXPORTER_OTLP_ENDPOINT") == OTEL_INGESTION_URL or _is_anosys_otel_headers(env.get("OTEL_EXPORTER_OTLP_HEADERS")):
        for key, value in LEGACY_OTEL_VALUES.items():
            if env.get(key) == value:
                env.pop(key, None)
        if _is_anosys_otel_headers(env.get("OTEL_EXPORTER_OTLP_HEADERS")):
            env.pop("OTEL_EXPORTER_OTLP_HEADERS", None)
    settings["env"] = env
    return settings


def has_anosys_otel(settings: dict) -> bool:
    """True when Claude Code's OTel export currently points at AnoSys."""
    env = settings.get("env") or {}
    return env.get("OTEL_EXPORTER_OTLP_ENDPOINT") == OTEL_INGESTION_URL or _is_anosys_otel_headers(env.get("OTEL_EXPORTER_OTLP_HEADERS"))


def _version_tuple(v: str) -> tuple:
    out = []
    for part in str(v).split("."):
        try:
            out.append(int(part))
        except ValueError:
            out.append(0)
    return tuple(out)


def claude_code_version(run=None) -> Optional[str]:
    """The installed Claude Code version (`claude --version`), or None."""
    import re
    import subprocess
    try:
        out = run() if run else subprocess.run(
            ["claude", "--version"], capture_output=True, text=True, timeout=10, check=False).stdout
    except Exception:
        return None
    m = re.search(r"(\d+\.\d+\.\d+)", str(out or ""))
    return m.group(1) if m else None


def otel_inheritance_warning(version: Optional[str]) -> Optional[str]:
    """A warning for --otel-key when Claude Code may pass OTEL_* on to the processes it starts, else None."""
    if version and _version_tuple(version) >= _version_tuple(OTEL_MIN_CLAUDE_VERSION):
        return None
    which = (f"Claude Code {version} is older than {OTEL_MIN_CLAUDE_VERSION}" if version
             else f"Could not read the Claude Code version (need {OTEL_MIN_CLAUDE_VERSION} or later)")
    return (f"{which}: older versions pass OTEL_* variables on to the commands, tests and servers they start, "
            "so OpenTelemetry-instrumented programs run from Claude Code would also export to AnoSys. "
            "Update Claude Code (claude update) to keep this export to Claude Code itself.")


# Markers of every Stop-hook form this package has ever written
HOOK_MARKERS = ("anosys-claude-code", "anosys_sdk_claude_code")


def hook_command() -> str:
    """The Stop-hook command: this interpreter by absolute path, never a bare PATH lookup."""
    return f'"{sys.executable}" -m anosys_sdk_claude_code.cli run'

SETTINGS_PATH = os.path.expanduser("~/.claude/settings.json")
BACKUP_PATH = SETTINGS_PATH + ".bak"


def load_settings(path: str = SETTINGS_PATH) -> dict:
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            content = fh.read().strip()
        return json.loads(content) if content else {}
    except json.JSONDecodeError as exc:
        sys.exit(
            f"ERROR: {path} contains invalid JSON and cannot be parsed safely.\n"
            f"  {exc}\n"
            f"Please fix the file manually and re-run the installer."
        )


def backup(path: str = SETTINGS_PATH) -> Optional[str]:
    if os.path.exists(path):
        import time
        timestamp = time.strftime('%Y%m%d%H%M%S', time.gmtime())
        backup_path = f"{path}.{timestamp}.bak"
        shutil.copy2(path, backup_path)
        os.chmod(backup_path, 0o600)  # backups can hold the API key
        return backup_path
    return None


def write_atomic(path: str, data: dict) -> None:
    directory = os.path.dirname(path)
    os.makedirs(directory, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(dir=directory, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
            fh.write("\n")
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def update_env(settings: dict, new_env: dict) -> dict:
    env = dict(settings.get("env") or {})
    for key in ANOSYS_ENV_KEYS:
        env.pop(key, None)
    env.update(new_env)
    settings["env"] = env
    return settings


def _is_anosys_hook_entry(entry: object) -> bool:
    """Ours if tagged owner=anosys or if its command runs any AnoSys Claude Code hook form."""
    if not isinstance(entry, dict):
        return False
    if str(entry.get("owner", "")).lower() == "anosys":
        return True
    return any(marker in str(entry.get("command", "")) for marker in HOOK_MARKERS)


def _strip_anosys_from_group(group: dict) -> Optional[dict]:
    inner = group.get("hooks")
    if not isinstance(inner, list):
        return group
    cleaned = [h for h in inner if not _is_anosys_hook_entry(h)]
    if not cleaned:
        return None
    result = dict(group)
    result["hooks"] = cleaned
    return result


def update_stop_hooks(settings: dict, hook_command: str) -> dict:
    hooks_section = settings.setdefault("hooks", {})
    stop_groups = hooks_section.get("Stop", [])
    if not isinstance(stop_groups, list):
        stop_groups = []
    cleaned_groups = []
    for group in stop_groups:
        stripped = _strip_anosys_from_group(group)
        if stripped is not None:
            cleaned_groups.append(stripped)
    anosys_group = {
        "hooks": [
            {
                "owner": "anosys",
                "type": "command",
                "command": hook_command,
            }
        ]
    }
    cleaned_groups.append(anosys_group)
    hooks_section["Stop"] = cleaned_groups
    settings["hooks"] = hooks_section
    return settings


def remove_stop_hooks(settings: dict) -> dict:
    hooks_section = settings.get("hooks", {})
    stop_groups = hooks_section.get("Stop", [])
    if not isinstance(stop_groups, list):
        return settings
    cleaned_groups = []
    for group in stop_groups:
        stripped = _strip_anosys_from_group(group)
        if stripped is not None:
            cleaned_groups.append(stripped)
    hooks_section["Stop"] = cleaned_groups
    settings["hooks"] = hooks_section
    return settings


def existing_hook_key(settings: dict) -> str:
    """The hook's logs key already in settings.json (or the legacy name), or ""."""
    env = settings.get("env") or {}
    return str(env.get("ANOSYS_HOOK_APIKEY") or env.get("ANOSYS_HOOK_API_KEY") or "").strip()


def remove_env(settings: dict, otel_state: Optional[dict] = None) -> dict:
    """Remove the hook's keys and, for installs without an OTel state file, AnoSys OTel values."""
    env = dict(settings.get("env") or {})
    for key in ANOSYS_ENV_KEYS:
        env.pop(key, None)
    settings["env"] = env
    return remove_otel_env(settings, otel_state)


def has_anosys_hook(settings: dict) -> bool:
    for group in settings.get("hooks", {}).get("Stop", []):
        if not isinstance(group, dict):
            continue
        for h in group.get("hooks", []):
            if _is_anosys_hook_entry(h):
                return True
    return False


def get_anosys_hook_command(settings: dict) -> Optional[str]:
    for group in settings.get("hooks", {}).get("Stop", []):
        if not isinstance(group, dict):
            continue
        for h in group.get("hooks", []):
            if _is_anosys_hook_entry(h):
                return h.get("command")
    return None


def check_api_key(api_key: str, key_type: str = "cc") -> str:
    """"ok" | "wrong-type" | "unknown" (see anosys_sdk_core.config.check_api_key_type)."""
    from anosys_sdk_core.config import check_api_key_type
    return check_api_key_type(api_key, key_type, user_agent="anosys-claude-code-installer")


def validate_api_key(api_key: str, key_type: str = "cc") -> bool:
    """Whether the console resolves the key to an endpoint of this type (warn-only check
    at install). The key is sent in a POST body, not the URL; see
    anosys_sdk_core.config.fetch_api_key_info (ANOSYS_RESOLVER_URL overrides the console)."""
    from anosys_sdk_core.config import validate_api_key_type
    return validate_api_key_type(api_key, key_type, user_agent="anosys-claude-code-installer")
