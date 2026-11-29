"""--otel-key: Claude Code's own OTel export (mirrors packages/js/claude-code/test/otel.test.js).

Generic OTEL_* names may belong to the user's own collector, so install records
what it replaced and uninstall / --no-otel restores exactly that.
"""

import copy
import json
import os
import subprocess
import sys

from anosys_sdk_claude_code import installer


def test_otel_env_has_traces_beta_flag():
    env = installer.otel_env("k")
    assert env["CLAUDE_CODE_ENABLE_TELEMETRY"] == "1"
    assert env["CLAUDE_CODE_ENHANCED_TELEMETRY_BETA"] == "1"
    assert env["OTEL_TRACES_EXPORTER"] == "otlp"
    assert env["OTEL_EXPORTER_OTLP_HEADERS"] == "anosys-apikey=k"


def test_restores_replaced_values():
    start = {"env": {"KEEP": "1", "OTEL_METRICS_EXPORTER": "console", "OTEL_SERVICE_NAME": "mine"}}
    settings, state = installer.apply_otel_env(copy.deepcopy(start), "k1")
    assert settings["env"]["OTEL_METRICS_EXPORTER"] == "otlp"
    settings, state = installer.apply_otel_env(settings, "k2", state)
    assert settings["env"]["OTEL_EXPORTER_OTLP_HEADERS"] == "anosys-apikey=k2"
    assert state["previous"]["OTEL_METRICS_EXPORTER"] == "console"
    assert installer.remove_otel_env(settings, state)["env"] == start["env"]


def test_leaves_key_user_changed():
    settings, state = installer.apply_otel_env({"env": {}}, "k")
    settings["env"]["OTEL_LOGS_EXPORTER"] = "none"
    out = installer.remove_otel_env(settings, state)
    assert out["env"]["OTEL_LOGS_EXPORTER"] == "none"
    assert "OTEL_EXPORTER_OTLP_ENDPOINT" not in out["env"]


def test_conflict_with_user_collector():
    assert installer.otel_conflict({"env": {"OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4318"}}, None) == "OTEL_EXPORTER_OTLP_ENDPOINT"
    assert installer.otel_conflict({"env": {"OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer x"}}, None) == "OTEL_EXPORTER_OTLP_HEADERS"
    assert installer.otel_conflict({"env": {"OTEL_EXPORTER_OTLP_ENDPOINT": installer.OTEL_INGESTION_URL,
                                            "OTEL_EXPORTER_OTLP_HEADERS": "anosys-apikey=old"}}, None) is None
    assert installer.otel_conflict({"env": {}}, None) is None


def test_legacy_cleanup_only_when_pointing_at_anosys():
    legacy = {"env": {"KEEP": "1", **{k: v for k, v in installer.LEGACY_OTEL_VALUES.items()},
                      "OTEL_EXPORTER_OTLP_HEADERS": "anosys-apikey=abc"}}
    assert installer.remove_otel_env(legacy, None)["env"] == {"KEEP": "1"}
    theirs = {"env": {"OTEL_METRICS_EXPORTER": "otlp", "OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4318"}}
    assert installer.remove_otel_env(copy.deepcopy(theirs), None)["env"] == theirs["env"]


def test_hook_env_does_not_remove_user_otel():
    out = installer.update_env({"env": {"OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4318"}}, {"ANOSYS_HOOK_DRY_RUN": "false"})
    assert out["env"]["OTEL_EXPORTER_OTLP_ENDPOINT"] == "http://localhost:4318"


def test_inheritance_warning():
    assert installer.otel_inheritance_warning("2.1.128") is None
    assert installer.otel_inheritance_warning("2.2.0") is None
    assert "older than 2.1.128" in installer.otel_inheritance_warning("2.1.127")
    assert "Could not read" in installer.otel_inheritance_warning(None)
    assert installer.claude_code_version(lambda: "2.1.300 (Claude Code)\n") == "2.1.300"

    def boom():
        raise OSError("ENOENT")
    assert installer.claude_code_version(boom) is None


def _run(home, *args):
    env = dict(os.environ, HOME=str(home), USERPROFILE=str(home), PATH=os.path.dirname(sys.executable),
               PYTHONPATH=os.pathsep.join(p for p in sys.path if p),
               ANOSYS_API_KEY="", ANOSYS_HOOK_APIKEY="", ANOSYS_RESOLVER_URL="http://127.0.0.1:9/none")
    return subprocess.run([sys.executable, "-m", "anosys_sdk_claude_code.cli", *args],
                          env=env, capture_output=True, text=True, timeout=60)


def test_cli_round_trip(tmp_path):
    settings_path = tmp_path / ".claude" / "settings.json"
    settings_path.parent.mkdir(parents=True)
    original = {"env": {"KEEP": "x", "OTEL_METRICS_EXPORTER": "console"}, "theme": "dark"}
    settings_path.write_text(json.dumps(original))

    r = _run(tmp_path, "install", "-y", "--otel-key", "otel-secret-key")
    assert r.returncode == 0, r.stderr
    s = json.loads(settings_path.read_text())
    assert s["env"]["OTEL_EXPORTER_OTLP_HEADERS"] == "anosys-apikey=otel-secret-key"
    assert s["env"]["CLAUDE_CODE_ENHANCED_TELEMETRY_BETA"] == "1"
    assert "otel-secret-key" not in r.stdout + r.stderr

    r = _run(tmp_path, "install", "-y", "--no-otel")
    assert r.returncode == 0, r.stderr
    s = json.loads(settings_path.read_text())
    assert s["env"]["OTEL_METRICS_EXPORTER"] == "console"
    assert "OTEL_EXPORTER_OTLP_HEADERS" not in s["env"]

    _run(tmp_path, "install", "-y", "--otel-key", "k")
    r = _run(tmp_path, "uninstall")
    assert r.returncode == 0, r.stderr
    s = json.loads(settings_path.read_text())
    assert s["env"] == original["env"]
    assert s["theme"] == "dark"
    assert not (tmp_path / ".claude" / "state" / "anosys_otel_env.json").exists()


def test_cli_keeps_user_collector(tmp_path):
    settings_path = tmp_path / ".claude" / "settings.json"
    settings_path.parent.mkdir(parents=True)
    settings_path.write_text(json.dumps({"env": {"OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4318"}}))
    r = _run(tmp_path, "install", "-y", "--otel-key", "k")
    assert r.returncode == 0, r.stderr
    assert "NOT enabled" in r.stdout + r.stderr
    s = json.loads(settings_path.read_text())
    assert s["env"]["OTEL_EXPORTER_OTLP_ENDPOINT"] == "http://localhost:4318"
    assert "OTEL_EXPORTER_OTLP_HEADERS" not in s["env"]


def test_cli_key_from_env_and_file(tmp_path):
    home_env = tmp_path / "h1"
    home_env.mkdir()
    env_extra = dict(os.environ, ANOSYS_API_KEY="env-secret-key-9876")
    r = subprocess.run([sys.executable, "-m", "anosys_sdk_claude_code.cli", "install", "-y"],
                       env=dict(env_extra, HOME=str(home_env), USERPROFILE=str(home_env), PATH=os.path.dirname(sys.executable),
                                PYTHONPATH=os.pathsep.join(p for p in sys.path if p), ANOSYS_RESOLVER_URL="http://127.0.0.1:9/none"),
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    s = json.loads((home_env / ".claude" / "settings.json").read_text())
    assert s["env"]["ANOSYS_HOOK_APIKEY"] == "env-secret-key-9876"
    assert "env-secret-key-9876" not in r.stdout + r.stderr

    home_file = tmp_path / "h2"
    home_file.mkdir()
    key_file = home_file / "key.txt"
    key_file.write_text("file-secret-key-5432\n")
    r = _run(home_file, "install", "-y", "--api-key-file", str(key_file))
    assert r.returncode == 0, r.stderr
    s = json.loads((home_file / ".claude" / "settings.json").read_text())
    assert s["env"]["ANOSYS_HOOK_APIKEY"] == "file-secret-key-5432"
    assert "file-secret-key-5432" not in r.stdout + r.stderr

    r = _run(tmp_path / "h3", "install", "-y", "--api-key-file", str(tmp_path / "nope"))
    assert r.returncode == 1
    assert "Cannot read --api-key-file" in r.stderr


def test_cli_manual_mode_prints_placeholders(tmp_path):
    r = _run(tmp_path, "install", "-y", "--no-auto-update", "--api-key", "flag-secret-key-1111", "--otel-key", "otel-secret-2222")
    assert r.returncode == 0, r.stderr
    assert "flag-secret-key-1111" not in r.stdout
    assert "otel-secret-2222" not in r.stdout
    assert "<your logs API key>" in r.stdout


def test_reinstall_without_key_keeps_installed_key(tmp_path):
    """Review #2: `install -y --no-otel` must not wipe the hook key."""
    settings_path = tmp_path / ".claude" / "settings.json"
    assert _run(tmp_path, "install", "-y", "--api-key", "hook-key-1234", "--otel-key", "otel-k").returncode == 0
    r = _run(tmp_path, "install", "-y", "--no-otel")
    assert r.returncode == 0, r.stderr
    s = json.loads(settings_path.read_text())
    assert s["env"]["ANOSYS_HOOK_APIKEY"] == "hook-key-1234"
    assert "OTEL_EXPORTER_OTLP_HEADERS" not in s["env"]
    assert "kept the existing key" in r.stdout
    assert "hook-key-1234" not in r.stdout

    legacy_home = tmp_path / "legacy"
    (legacy_home / ".claude").mkdir(parents=True)
    (legacy_home / ".claude" / "settings.json").write_text(json.dumps({"env": {"ANOSYS_HOOK_API_KEY": "legacy-key-9999"}}))
    assert _run(legacy_home, "install", "-y").returncode == 0
    s = json.loads((legacy_home / ".claude" / "settings.json").read_text())
    assert s["env"]["ANOSYS_HOOK_APIKEY"] == "legacy-key-9999"
    assert "ANOSYS_HOOK_API_KEY" not in s["env"]


def test_status_reports_otel_only_install(tmp_path):
    """Review #6: status shows the AnoSys OTel export even without the Stop hook."""
    (tmp_path / ".claude").mkdir()
    (tmp_path / ".claude" / "settings.json").write_text(json.dumps({"env": installer.otel_env("otel-only-key")}))
    r = _run(tmp_path, "status")
    assert r.returncode == 0, r.stderr
    assert "hook is NOT installed" in r.stdout
    assert "OTel export to AnoSys: ENABLED" in r.stdout
    assert "--no-otel" in r.stdout
    assert "otel-only-key" not in r.stdout


def test_wrong_type_env_key_is_not_saved(tmp_path):
    """Review #7: an app-SDK key in $ANOSYS_API_KEY is not saved as the hook key."""
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    api_url = {"v": "https://api.anosys.ai/ingestion/1/g/2"}

    class H(BaseHTTPRequestHandler):
        def _serve(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"apiUrl": api_url["v"]}).encode())
        do_GET = do_POST = _serve

        def log_message(self, *a):
            pass

    server = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}/api/resolveapikeys"

    def run(home, *args, **env):
        e = dict(os.environ, HOME=str(home), USERPROFILE=str(home), PATH=os.path.dirname(sys.executable),
                 PYTHONPATH=os.pathsep.join(p for p in sys.path if p), ANOSYS_API_KEY="", ANOSYS_HOOK_APIKEY="",
                 ANOSYS_RESOLVER_URL=url)
        e.update(env)
        return subprocess.run([sys.executable, "-m", "anosys_sdk_claude_code.cli", *args],
                              env=e, capture_output=True, text=True, timeout=60)
    try:
        h1 = tmp_path / "h1"
        h1.mkdir()
        r = run(h1, "install", "-y", ANOSYS_API_KEY="app-sdk-key-1234")
        assert r.returncode == 0, r.stderr
        assert "NOT saved" in r.stderr
        s = json.loads((h1 / ".claude" / "settings.json").read_text())
        assert "ANOSYS_HOOK_APIKEY" not in s["env"]
        assert "app-sdk-key-1234" not in r.stdout + r.stderr

        api_url["v"] = "https://api.anosys.ai/ingestion/1/cc/2"
        h2 = tmp_path / "h2"
        h2.mkdir()
        assert run(h2, "install", "-y", ANOSYS_API_KEY="cc-key-5678").returncode == 0
        assert json.loads((h2 / ".claude" / "settings.json").read_text())["env"]["ANOSYS_HOOK_APIKEY"] == "cc-key-5678"

        api_url["v"] = "https://api.anosys.ai/ingestion/1/g/2"
        r = run(h2, "install", "-y", "--api-key", "explicit-key-0002")
        assert json.loads((h2 / ".claude" / "settings.json").read_text())["env"]["ANOSYS_HOOK_APIKEY"] == "explicit-key-0002"

        h3 = tmp_path / "h3"
        h3.mkdir()
        r = run(h3, "install", "-y", ANOSYS_API_KEY="env-key-0001", ANOSYS_RESOLVER_URL="http://127.0.0.1:9/none")
        assert "Could not check" in r.stderr
        assert json.loads((h3 / ".claude" / "settings.json").read_text())["env"]["ANOSYS_HOOK_APIKEY"] == "env-key-0001"
    finally:
        server.shutdown()
        server.server_close()
