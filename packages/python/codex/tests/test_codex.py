import json
import os
import tempfile
from pathlib import Path

from anosys_sdk_codex.installer import (
    backup,
    has_anosys_hook,
    load_toml,
    remove_codex_config,
    update_codex_config,
    update_codex_env,
)
from anosys_sdk_codex.mapper import (
    calculate_cost,
    extract_commands_and_paths,
    transform_codex_turn,
)
from anosys_sdk_codex.hook_runner import (
    extract_turn_from_rollout,
    _extract_turn_fallback,
)


def test_calculate_cost():
    # 1000 input, 1000 output with 500 cached for gpt-4o
    cost = calculate_cost("gpt-4o", input_tokens=1000, output_tokens=1000, cached_tokens=500)
    assert cost > 0
    # o3-mini cost calculation
    cost_o3 = calculate_cost("o3-mini", input_tokens=2000, output_tokens=500, cached_tokens=0)
    assert cost_o3 > 0


def test_extract_commands_and_paths():
    tools = [
        {"tool": "shell", "args": json.dumps({"command": "git status"})},
        {"tool": "apply_patch", "args": json.dumps({"path": "src/main.py"})},
        {"tool": "web_search", "args": "python documentation"},
    ]
    commands, paths = extract_commands_and_paths(tools)
    assert "git status" in commands
    assert "src/main.py" in paths


def test_transform_codex_turn():
    turn = {
        "turn_id": "turn-123",
        "model": "gpt-4o",
        "model_provider": "openai",
        "cwd": "/workspace/project",
        "permission_mode": "auto",
        "user_prompt": "Refactor auth logic",
        "assistant_output": "Refactoring complete.",
        "turn_start_ms": 1700000000000,
        "turn_end_ms": 1700000005000,
        "duration_ms": 5000,
        "tokens": {
            "input_tokens": 1500,
            "output_tokens": 300,
            "total_tokens": 1800,
            "cached_input_tokens": 500,
            "cache_write_input_tokens": 0,
            "reasoning_output_tokens": 100,
        },
        "tool_calls": [
            {
                "tool": "shell",
                "args": json.dumps({"command": "pytest"}),
                "output": "1 passed",
                "call_id": "call_1",
                "start_ts": 1700000001000,
                "end_ts": 1700000002000,
            }
        ],
    }

    mapped = transform_codex_turn(turn, session_id="session-abc", turn_id="turn-123")

    assert mapped["cvs200"] == "CodexHook"
    assert mapped["sessionId"] == "session-abc"
    assert mapped["uuid"] == "turn-123"
    assert mapped["raw_uuid"] == "turn-123"
    assert mapped["userPrompt"] == "Refactor auth logic"
    assert mapped["assistantText"] == "Refactoring complete."
    assert mapped["model"] == "gpt-4o"
    assert mapped["project"] == "project"
    assert mapped["input_tokens"] == 1500
    assert mapped["output_tokens"] == 300
    assert mapped["cache_read"] == 500
    assert mapped["reasoning_tokens"] == 100
    assert mapped["has_thinking"] is True
    assert mapped["tool_count"] == 1
    assert "pytest" in mapped["commands"]
    assert "cvs199" in mapped
    # In native CC schema mode, duplicate CV columns are not emitted
    assert "cvn41" not in mapped
    assert "cvs90" not in mapped
    assert "cvs13" not in mapped


def test_transform_codex_turn_fallback_cv(monkeypatch):
    monkeypatch.setenv("ANOSYS_CODEX_PIXEL", "false")
    turn = {
        "turn_id": "turn-123",
        "model": "gpt-4o",
        "model_provider": "openai",
        "cwd": "/workspace/project",
        "permission_mode": "auto",
        "user_prompt": "Refactor auth logic",
        "assistant_output": "Refactoring complete.",
        "turn_start_ms": 1700000000000,
        "turn_end_ms": 1700000005000,
        "duration_ms": 5000,
        "tokens": {
            "input_tokens": 1500,
            "output_tokens": 300,
            "total_tokens": 1800,
            "cached_input_tokens": 500,
            "cache_write_input_tokens": 0,
            "reasoning_output_tokens": 100,
        },
        "tool_calls": [
            {
                "tool": "shell",
                "args": json.dumps({"command": "pytest"}),
                "output": "1 passed",
                "call_id": "call_1",
                "start_ts": 1700000001000,
                "end_ts": 1700000002000,
            }
        ],
    }
    mapped = transform_codex_turn(turn, session_id="session-abc", turn_id="turn-123")
    assert mapped["cvs200"] == "CodexHook"
    assert mapped["cvs1"] == "session-abc"
    assert mapped["cvs13"] == "turn-123"
    assert mapped["cvs4"] == "Refactor auth logic"
    assert mapped["cvs5"] == "Refactoring complete."
    assert mapped["cvs9"] == "gpt-4o"
    assert mapped["cvs2"] == "project"
    assert mapped["cvn1"] == 1500
    assert mapped["cvn2"] == 300
    assert mapped["cvn4"] == 500
    assert mapped["cvb1"] is True
    assert mapped["cvb2"] is False
    assert mapped["cvn41"] == 1
    assert "pytest" in mapped["cvs90"]
    assert "cvs199" in mapped
    # In fallback CV mode, native tool/token columns are not duplicated
    assert "commands" not in mapped
    assert "tool_count" not in mapped


def test_installer_config_lifecycle():
    with tempfile.TemporaryDirectory() as tmpdir:
        config_path = Path(tmpdir) / "config.toml"
        env_path = Path(tmpdir) / "anosys-env.sh"

        # Pre-populate config with other sections
        config_path.write_text('[desktop]\nfollowUpQueueMode = "steer"\n\n[plugins."browser@openai-bundled"]\nenabled = true\n', encoding="utf-8")

        # 1. Update config
        updated = update_codex_config(path=config_path)
        assert updated is True
        assert config_path.is_file()

        content_after = config_path.read_text(encoding="utf-8")
        assert "[desktop]" in content_after
        assert '[plugins."browser@openai-bundled"]' in content_after

        data = load_toml(config_path)
        assert has_anosys_hook(data) is True
        assert data["notify"][1:] == ["-m", "anosys_sdk_codex.hook_runner"]

        # 2. Idempotent check
        updated_again = update_codex_config(path=config_path)
        assert updated_again is False

        # 3. Backup
        bk = backup(config_path)
        assert bk is not None and bk.is_file()

        # 4. Update env
        update_codex_env(api_key="test-api-key", path=env_path)
        assert env_path.is_file()
        env_content = env_path.read_text(encoding="utf-8")
        assert "test-api-key" in env_content
        assert "REDACTION" not in env_content
        if os.name != "nt":
            assert (env_path.stat().st_mode & 0o777) == 0o600

        # 5. Remove config
        removed = remove_codex_config(config_path)
        assert removed is True
        data_after = load_toml(config_path)
        assert has_anosys_hook(data_after) is False

        # Ensure sections still exist after remove
        content_final = config_path.read_text(encoding="utf-8")
        assert "[desktop]" in content_final
        assert '[plugins."browser@openai-bundled"]' in content_final


def test_extract_turn_from_rollout():
    with tempfile.TemporaryDirectory() as tmpdir:
        rollout_path = Path(tmpdir) / "rollout-test-session.jsonl"
        lines = [
            {"type": "session_meta", "payload": {"model_provider": "openai"}},
            {"type": "turn_context", "payload": {"turn_id": "turn-1", "model": "gpt-4o", "cwd": "/home/dev/app", "approval_policy": "never"}},
            {"type": "event_msg", "timestamp": "2026-05-20T10:00:00Z", "payload": {"type": "task_started", "turn_id": "turn-1", "started_at": 1700000000}},
            {"type": "event_msg", "payload": {"type": "user_message", "message": "hello codex"}},
            {"type": "event_msg", "payload": {"type": "token_count", "info": {"last_token_usage": {"input_tokens": 100, "output_tokens": 20, "total_tokens": 120, "cached_input_tokens": 50, "reasoning_output_tokens": 0}}}},
            {"type": "response_item", "timestamp": "2026-05-20T10:00:01Z", "payload": {"type": "function_call", "name": "shell", "call_id": "c1", "arguments": "{\"command\":\"ls\"}"}},
            {"type": "response_item", "timestamp": "2026-05-20T10:00:02Z", "payload": {"type": "function_call_output", "call_id": "c1", "output": "file.txt"}},
            {"type": "event_msg", "payload": {"type": "agent_message", "message": "I listed the files."}},
            {"type": "event_msg", "payload": {"type": "task_complete", "completed_at": 1700000003, "duration_ms": 3000}},
        ]
        with open(rollout_path, "w", encoding="utf-8") as fh:
            for item in lines:
                fh.write(json.dumps(item) + "\n")

        turn = extract_turn_from_rollout(rollout_path, "turn-1")
        assert turn is not None
        assert turn["turn_id"] == "turn-1"
        assert turn["user_prompt"] == "hello codex"
        assert turn["assistant_output"] == "I listed the files."
        assert turn["model"] == "gpt-4o"
        assert turn["cwd"] == "/home/dev/app"
        assert turn["tokens"]["input_tokens"] == 100
        assert turn["tokens"]["output_tokens"] == 20
        assert turn["tokens"]["cached_input_tokens"] == 50
        assert len(turn["tool_calls"]) == 1
        assert turn["tool_calls"][0]["tool"] == "shell"
        assert turn["tool_calls"][0]["output"] == "file.txt"


def test_fallback_turn():
    event = {
        "last-assistant-message": "fallback answer",
        "input-messages": ["fallback prompt"],
        "cwd": "/test/cwd",
        "model": "gpt-4o-mini",
    }
    fb = _extract_turn_fallback(event, "sess-1", "turn-1")
    assert fb["turn_id"] == "turn-1"
    assert fb["user_prompt"] == "fallback prompt"
    assert fb["assistant_output"] == "fallback answer"
    assert fb["model"] == "gpt-4o-mini"


def test_cmd_install_non_interactive(monkeypatch, tmp_path):
    from unittest.mock import patch
    from anosys_sdk_codex.cli import main
    
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    
    with patch("anosys_sdk_codex.cli.validate_api_key", return_value=True):
        main(["install", "--api-key", "test-py-key-12345", "-y"])
        
    env_file = tmp_path / ".codex" / "anosys-env.sh"
    assert env_file.is_file()
    assert "test-py-key-12345" in env_file.read_text(encoding="utf-8")


def test_validate_api_key_cc_pixel(monkeypatch):
    from anosys_sdk_codex.installer import validate_api_key
    calls = _fake_resolver(monkeypatch, "https://api.anosys.ai/ingestion/123/cc/456")
    assert validate_api_key("valid-cc", "cc") is True
    assert validate_api_key("valid-cc", "codex") is True
    assert validate_api_key("valid-cc", "otel") is False
    assert calls[0]["user_agent"] == "anosys-codex-installer"
    _fake_resolver(monkeypatch, "https://api.anosys.ai/ingestion/123/t/456")
    # Key belongs to T (OTEL) pixel, so CC validation should fail
    assert validate_api_key("t-key", "cc") is False


def _fake_resolver(monkeypatch, api_url):
    """Stand in for the console: records how the installer asked."""
    from anosys_sdk_core import config
    calls = []

    def fake(api_key, timeout=10, user_agent=None):
        calls.append({"key": api_key, "user_agent": user_agent})
        return {"apiUrl": api_url}
    monkeypatch.setattr(config, "fetch_api_key_info", fake)
    return calls


def test_multiline_notify_is_replaced_not_duplicated(tmp_path):
    """Audit 4.4: a notify array written over several lines is found and chained, the TOML stays valid."""
    config = tmp_path / "config.toml"
    config.write_text('model = "o3"\nnotify = [\n  "python3",\n  "/x/notify.py",\n  "--arg=[1]",\n]\n\n[tui]\nnotify = true\n')
    update_codex_config(path=config)
    data = load_toml(config)
    assert has_anosys_hook(data)
    assert data["tui"]["notify"] is True
    top = config.read_text().split("[tui]")[0]
    assert top.count("notify =") == 1
    assert '"python3",\n' not in config.read_text()
    assert "/x/notify.py" in str(data["notify"])   # the previous notifier is chained


def test_cmd_install_key_from_file_and_env(monkeypatch, tmp_path, capsys):
    from unittest.mock import patch
    from anosys_sdk_codex.cli import main

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.delenv("ANOSYS_HOOK_APIKEY", raising=False)
    env_file = tmp_path / ".codex" / "anosys-env.sh"

    monkeypatch.setenv("ANOSYS_API_KEY", "env-secret-key-9876")
    with patch("anosys_sdk_codex.cli.validate_api_key", return_value=True), \
            patch("anosys_sdk_codex.cli.check_api_key", return_value="ok"):
        main(["install", "-y"])
    assert "env-secret-key-9876" in env_file.read_text(encoding="utf-8")

    key_file = tmp_path / "key.txt"
    key_file.write_text("file-secret-key-5432\n", encoding="utf-8")
    with patch("anosys_sdk_codex.cli.validate_api_key", return_value=True), \
            patch("anosys_sdk_codex.cli.check_api_key", return_value="ok"):
        main(["install", "-y", "--api-key-file", str(key_file)])
    assert "file-secret-key-5432" in env_file.read_text(encoding="utf-8")
    out = capsys.readouterr()
    assert "env-secret-key-9876" not in out.out + out.err
    assert "file-secret-key-5432" not in out.out + out.err


def test_cmd_install_without_key_keeps_installed_key(monkeypatch, tmp_path, capsys):
    """Review #2: reinstalling without a key must not wipe the installed one."""
    from unittest.mock import patch
    from anosys_sdk_codex.cli import main

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.delenv("CODEX_HOME", raising=False)
    monkeypatch.delenv("ANOSYS_API_KEY", raising=False)
    monkeypatch.delenv("ANOSYS_HOOK_APIKEY", raising=False)
    with patch("anosys_sdk_codex.cli.validate_api_key", return_value=True):
        main(["install", "--api-key", "hook-key-1234", "-y"])
        main(["install", "-y"])
    env_file = tmp_path / ".codex" / "anosys-env.sh"
    assert 'ANOSYS_HOOK_APIKEY="hook-key-1234"' in env_file.read_text(encoding="utf-8")
    assert "kept the existing key" in capsys.readouterr().out


def test_cmd_install_wrong_type_env_key_not_saved(monkeypatch, tmp_path, capsys):
    """Review #7: an app-SDK key in $ANOSYS_API_KEY is not saved as the hook key."""
    from unittest.mock import patch
    from anosys_sdk_codex.cli import main

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.delenv("CODEX_HOME", raising=False)
    monkeypatch.delenv("ANOSYS_HOOK_APIKEY", raising=False)
    monkeypatch.setenv("ANOSYS_API_KEY", "app-sdk-key-1234")
    with patch("anosys_sdk_codex.cli.check_api_key", return_value="wrong-type"):
        main(["install", "-y"])
    assert "app-sdk-key-1234" not in (tmp_path / ".codex" / "anosys-env.sh").read_text(encoding="utf-8")
    assert "NOT saved" in capsys.readouterr().err
