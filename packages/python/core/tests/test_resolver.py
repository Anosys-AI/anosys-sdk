"""Key resolution: the key goes in a POST body; a console without the POST (404/405)
gets the old GET once. Same cases as packages/js/core/test/resolver.test.mjs."""

import json
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from anosys_sdk_core import config


@contextmanager
def resolver(handler, monkeypatch):
    seen = []

    class H(BaseHTTPRequestHandler):
        def _serve(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length).decode() if length else ""
            entry = {"method": self.command, "path": self.path, "headers": dict(self.headers), "body": body}
            seen.append(entry)
            status, payload = handler(entry)
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            if payload is not None:
                self.wfile.write(json.dumps(payload).encode())

        do_GET = do_POST = _serve

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), H)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setenv("ANOSYS_RESOLVER_URL", f"http://127.0.0.1:{server.server_address[1]}/api/resolveapikeys")
    monkeypatch.delenv("ANOSYS_API_URL", raising=False)
    try:
        yield seen
    finally:
        server.shutdown()
        server.server_close()


def test_posts_key_as_json(monkeypatch):
    with resolver(lambda e: (200, {"apiUrl": "https://api.anosys.ai/ingestion/1/cc/2"}), monkeypatch) as seen:
        info = config.fetch_api_key_info("secret-key-123", user_agent="anosys-test")
        assert info["apiUrl"] == "https://api.anosys.ai/ingestion/1/cc/2"
        assert len(seen) == 1
        assert seen[0]["method"] == "POST"
        assert seen[0]["path"] == "/api/resolveapikeys"
        assert seen[0]["headers"]["Content-Type"] == "application/json"
        assert seen[0]["headers"]["User-Agent"] == "anosys-test"
        assert json.loads(seen[0]["body"]) == {"apikey": "secret-key-123", "type": "anosys"}


@pytest.mark.parametrize("status", [404, 405])
def test_falls_back_to_get_once(monkeypatch, status):
    def handler(e):
        return (status, None) if e["method"] == "POST" else (200, {"apiUrl": "https://x/t/1"})
    with resolver(handler, monkeypatch) as seen:
        assert config.fetch_api_key_info("k-1")["apiUrl"] == "https://x/t/1"
        assert [s["method"] for s in seen] == ["POST", "GET"]
        assert seen[1]["path"] == "/api/resolveapikeys?apikey=k-1"


def test_other_errors_do_not_fall_back_or_carry_key(monkeypatch):
    with resolver(lambda e: (500, None), monkeypatch) as seen:
        with pytest.raises(config.requests.exceptions.HTTPError) as exc:
            config.fetch_api_key_info("secret-key-123")
        assert str(exc.value) == "HTTP 500"
        assert len(seen) == 1
    with resolver(lambda e: (405, None) if e["method"] == "POST" else (403, None), monkeypatch) as seen:
        with pytest.raises(config.requests.exceptions.HTTPError, match="HTTP 403"):
            config.fetch_api_key_info("k")
        assert len(seen) == 2


def test_validate_and_resolve_use_post(monkeypatch):
    with resolver(lambda e: (200, {"apiUrl": "https://api.anosys.ai/ingestion/1/cc/2"}), monkeypatch) as seen:
        assert config.validate_api_key_type("k", "claudecode") is True
        assert config.validate_api_key_type("k", "antigravity") is True
        assert config.validate_api_key_type("k", "otel") is False
        assert config.resolve_api_key("k") == "https://api.anosys.ai/ingestion/1/cc/2"
        assert all(s["method"] == "POST" and "?" not in s["path"] for s in seen)
    with resolver(lambda e: (200, {"apiUrl": "https://api.anosys.ai/ingestion/1/t/2"}), monkeypatch):
        assert config.validate_api_key_type("k", "t") is True
        assert config.validate_api_key_type("k", "cc") is False
    assert config.validate_api_key_type("", "cc") is False
    monkeypatch.setenv("ANOSYS_RESOLVER_URL", "http://127.0.0.1:9/none")
    assert config.validate_api_key_type("k", "cc") is False


def test_check_api_key_type_tri_state(monkeypatch):
    """Review #7: a wrong key type is told apart from an unreachable console."""
    with resolver(lambda e: (200, {"apiUrl": "https://api.anosys.ai/ingestion/1/cc/2"}), monkeypatch):
        assert config.check_api_key_type("k", "cc") == "ok"
        assert config.check_api_key_type("k", "otel") == "wrong-type"
    with resolver(lambda e: (200, {"apiUrl": "https://www.anosys.ai"}), monkeypatch):
        assert config.check_api_key_type("k", "cc") == "wrong-type"
    with resolver(lambda e: (500, None), monkeypatch):
        assert config.check_api_key_type("k", "cc") == "unknown"
    monkeypatch.setenv("ANOSYS_RESOLVER_URL", "http://127.0.0.1:9/none")
    assert config.check_api_key_type("k", "cc") == "unknown"


def test_vet_env_api_key(capsys):
    from anosys_sdk_core.hook_cli import is_env_key_source, vet_env_api_key
    assert is_env_key_source("$ANOSYS_API_KEY") and not is_env_key_source("--api-key")
    assert not is_env_key_source("--api-key-file /k")
    assert vet_env_api_key("k1", "$ANOSYS_API_KEY", lambda k: "ok") == ("k1", True)
    assert vet_env_api_key("app-sdk-key-1234", "$ANOSYS_API_KEY", lambda k: "wrong-type") == ("", False)
    err = capsys.readouterr().err
    assert "NOT saved" in err and "app-sdk-key-1234" not in err
    assert vet_env_api_key("k3", "$ANOSYS_API_KEY", lambda k: "unknown") == ("k3", True)
    assert "Could not check" in capsys.readouterr().err
