"""In-process CLI lifecycle tests for anosys_sdk_claude_code.cli."""

import json
import sys

import pytest

from anosys_sdk_claude_code import cli, hook_runner, installer, mapper


def test_claude_code_cli_full_lifecycle(monkeypatch, tmp_path, capsys):
    settings_file = tmp_path / ".claude" / "settings.json"
    otel_state_file = tmp_path / ".claude" / "state" / "anosys_otel_env.json"
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ANOSYS_HOME", str(tmp_path / ".anosys"))
    monkeypatch.setenv("ANOSYS_API_KEY", "")
    monkeypatch.setenv("ANOSYS_HOOK_APIKEY", "")
    monkeypatch.setenv("PATH", str(tmp_path))

    # Isolate every filesystem path used by cli / installer / hook_runner
    monkeypatch.setattr(installer, "SETTINGS_PATH", str(settings_file))
    monkeypatch.setattr(installer, "BACKUP_PATH", str(settings_file) + ".bak")
    monkeypatch.setattr(installer, "OTEL_STATE_PATH", str(otel_state_file))
    monkeypatch.setattr(cli, "SETTINGS_PATH", str(settings_file))
    monkeypatch.setattr(cli, "load_settings", lambda p=None: installer.load_settings(str(settings_file)))
    monkeypatch.setattr(cli, "backup", lambda p=None: installer.backup(str(settings_file)))
    monkeypatch.setattr(cli, "load_otel_state", lambda p=None: installer.load_otel_state(str(otel_state_file)))
    monkeypatch.setattr(cli, "save_otel_state", lambda state, p=None: installer.save_otel_state(state, str(otel_state_file)))

    monkeypatch.setattr(hook_runner, "STATE_FILE", tmp_path / "state.json")
    monkeypatch.setattr(hook_runner, "PENDING_RECORDS_FILE", tmp_path / "pending.jsonl")
    monkeypatch.setattr(hook_runner, "PAUSE_FILE", tmp_path / "paused.json")
    monkeypatch.setattr(hook_runner, "LOG_FILE", tmp_path / "hook.log")
    monkeypatch.setattr(mapper, "UNHANDLED_LOG_PATH", tmp_path / "unhandled.jsonl")

    # Stub network validation & MCP side-effects
    monkeypatch.setattr(cli, "validate_api_key", lambda key, kind: True)
    monkeypatch.setattr(cli, "check_api_key", lambda key, kind: "ok")
    monkeypatch.setattr(cli, "claude_code_version", lambda: (2, 1, 130))
    monkeypatch.setattr(cli, "apply_install_mcp_flags", lambda harness, args: None)

    # 1. status when nothing installed
    monkeypatch.setattr(sys, "argv", ["anosys-claude-code", "status"])
    cli.main()
    assert "NOT installed" in capsys.readouterr().out

    # 2. manual config (--no-auto-update)
    monkeypatch.setattr(sys, "argv", ["anosys-claude-code", "install", "-y", "--api-key", "cc-key-1234", "--otel-key", "otel-key-1234", "--no-auto-update"])
    cli.main()
    out = capsys.readouterr().out
    assert "<your logs API key>" in out

    # 3. install conflict (--otel-key + --no-otel)
    monkeypatch.setattr(sys, "argv", ["anosys-claude-code", "install", "-y", "--api-key", "cc-key-1234", "--otel-key", "o1", "--no-otel"])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 1

    # 4. full auto-update install with --otel-key & --redaction
    monkeypatch.setattr(sys, "argv", ["anosys-claude-code", "install", "-y", "--api-key", "cc-key-1234", "--otel-key", "otel-key-5678", "--redaction"])
    cli.main()
    out = capsys.readouterr().out
    assert "Hook command registered" in out
    assert settings_file.exists()

    # 5. status when installed (hook + OTel)
    monkeypatch.setattr(sys, "argv", ["anosys-claude-code", "status"])
    cli.main()
    out = capsys.readouterr().out
    assert "INSTALLED" in out
    assert "ENABLED" in out

    # 6. reinstall without --api-key and with --no-otel preserves existing logs key & clears OTel
    monkeypatch.setattr(sys, "argv", ["anosys-claude-code", "install", "-y", "--no-otel"])
    cli.main()
    out = capsys.readouterr().out
    assert "kept the existing key" in out
    assert "OTel export: removed" in out

    # 7. doctor, purge, privacy status
    (tmp_path / "pending.jsonl").write_text("{}\n", encoding="utf-8")
    for subcmd in (["doctor"], ["purge", "-y"], ["privacy", "status"]):
        monkeypatch.setattr(sys, "argv", ["anosys-claude-code", *subcmd])
        cli.main()
    assert not (tmp_path / "pending.jsonl").exists()

    # 8. run subcommand calls hook_runner.main safely
    monkeypatch.setattr(hook_runner, "main", lambda: (_ for _ in ()).throw(RuntimeError("ignore hook fail")))
    monkeypatch.setattr(sys, "argv", ["anosys-claude-code", "run"])
    cli.main()

    # 9. uninstall removes everything cleanly, and second uninstall is a no-op
    monkeypatch.setattr(sys, "argv", ["anosys-claude-code", "uninstall"])
    cli.main()
    assert "removed successfully" in capsys.readouterr().out
    settings_after = json.loads(settings_file.read_text(encoding="utf-8"))
    assert not installer.has_anosys_hook(settings_after)

    monkeypatch.setattr(sys, "argv", ["anosys-claude-code", "uninstall"])
    cli.main()
    assert "nothing to remove" in capsys.readouterr().out
