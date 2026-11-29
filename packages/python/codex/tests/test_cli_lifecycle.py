"""In-process CLI lifecycle tests for anosys_sdk_codex.cli."""

import pytest

from anosys_sdk_codex import cli, hook_runner


def test_codex_cli_full_lifecycle(monkeypatch, tmp_path, capsys):
    codex_home = tmp_path / ".codex"
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ANOSYS_HOME", str(tmp_path / ".anosys"))
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    monkeypatch.setenv("ANOSYS_API_KEY", "")
    monkeypatch.setenv("ANOSYS_HOOK_APIKEY", "")
    monkeypatch.setenv("PATH", str(tmp_path))

    monkeypatch.setattr(hook_runner, "STATE_DIR", codex_home / "state")
    monkeypatch.setattr(hook_runner, "STATE_FILE", codex_home / "state" / "anosys_state.json")
    monkeypatch.setattr(hook_runner, "PENDING_FILE", codex_home / "state" / "pending_records.jsonl")
    monkeypatch.setattr(hook_runner, "PAUSE_FILE", codex_home / "state" / "anosys_paused.json")
    monkeypatch.setattr(hook_runner, "LOG_FILE", codex_home / "state" / "anosys_hook.log")

    monkeypatch.setattr(cli, "validate_api_key", lambda key, kind: True)
    monkeypatch.setattr(cli, "check_api_key", lambda key, kind: "ok")
    monkeypatch.setattr(cli, "apply_install_mcp_flags", lambda harness, args: None)

    # Missing subcommand prints help and exits 1
    with pytest.raises(SystemExit) as exc:
        cli.main([])
    assert exc.value.code == 1

    # Status before install
    cli.main(["status"])
    assert "does not exist" in capsys.readouterr().out

    # Manual (--no-auto-update)
    cli.main(["install", "-y", "--api-key", "codex-key-1234", "--no-auto-update"])
    assert "<your logs API key>" in capsys.readouterr().out

    # Full auto-update install with --otel-key & --redaction
    cli.main(["install", "-y", "--api-key", "codex-key-1234", "--otel-key", "otel-key-9999", "--redaction"])
    out = capsys.readouterr().out
    assert "Codex hook installed successfully" in out
    assert (codex_home / "config.toml").is_file()

    # Re-install without --api-key keeps installed key
    cli.main(["install", "-y"])
    assert "kept the existing key" in capsys.readouterr().out

    # Status when installed
    cli.main(["status"])
    out = capsys.readouterr().out
    assert "Installed and active" in out
    assert "Env file exists: ✅ Yes" in out

    # Doctor & purge
    (codex_home / "state").mkdir(parents=True, exist_ok=True)
    (codex_home / "state" / "pending_records.jsonl").write_text("{}\n", encoding="utf-8")
    cli.main(["doctor"])
    cli.main(["purge", "-y"])
    assert not (codex_home / "state" / "pending_records.jsonl").exists()

    # Run delegates to hook_runner.run
    ran = []
    monkeypatch.setattr(hook_runner, "run", lambda argv=None: ran.append(argv))
    cli.main(["run", "{}"])
    assert len(ran) == 1

    # Uninstall cleans config, env, and otel block
    cli.main(["uninstall"])
    assert "uninstalled successfully" in capsys.readouterr().out
