"""In-process CLI lifecycle tests for anosys_sdk_antigravity.cli."""

import pytest

from anosys_sdk_antigravity import cli, constants, hook_runner, installer


def test_antigravity_cli_full_lifecycle(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ANOSYS_HOME", str(tmp_path / ".anosys"))
    monkeypatch.setenv("ANOSYS_API_KEY", "")
    monkeypatch.setenv("ANOSYS_HOOK_APIKEY", "")
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.chdir(tmp_path)

    cfg_dir = tmp_path / ".gemini" / "config"
    hooks_file = cfg_dir / "hooks.json"
    env_file = cfg_dir / "anosys-env.json"
    monkeypatch.setattr(constants, "GLOBAL_CONFIG_DIR", cfg_dir)
    monkeypatch.setattr(constants, "GLOBAL_HOOKS_FILE", hooks_file)
    monkeypatch.setattr(constants, "GLOBAL_ENV_FILE", env_file)
    monkeypatch.setattr(installer, "GLOBAL_HOOKS_FILE", hooks_file)
    monkeypatch.setattr(installer, "GLOBAL_ENV_FILE", env_file)
    monkeypatch.setattr(cli, "get_hooks_path", lambda workspace=False: hooks_file)
    monkeypatch.setattr(cli, "get_env_path", lambda workspace=False: env_file)

    state_dir = tmp_path / "state"
    state_dir.mkdir()
    monkeypatch.setattr(hook_runner, "STATE_DIR", state_dir)
    monkeypatch.setattr(hook_runner, "PENDING_FILE", state_dir / "pending_records.jsonl")
    monkeypatch.setattr(hook_runner, "PAUSE_FILE", state_dir / "anosys_paused.json")
    monkeypatch.setattr(hook_runner, "LOG_FILE", state_dir / "anosys_hook.log")

    monkeypatch.setattr(cli, "validate_api_key", lambda key, kind: True)
    monkeypatch.setattr(cli, "check_api_key", lambda key, kind: "ok")
    monkeypatch.setattr(cli, "apply_install_mcp_flags", lambda *a, **kw: None)

    # Missing subcommand prints help and exits 1
    with pytest.raises(SystemExit) as exc:
        cli.main([])
    assert exc.value.code == 1

    # Status before install
    cli.main(["status"])
    assert "does not exist" in capsys.readouterr().out

    # Manual (--no-auto-update)
    cli.main(["install", "-y", "--api-key", "ag-key-1234", "--no-auto-update"])
    assert "<your logs API key>" in capsys.readouterr().out

    # Full install (global) with --redaction
    cli.main(["install", "-y", "--api-key", "ag-key-1234", "--redaction"])
    assert "Antigravity hook installed successfully" in capsys.readouterr().out

    # Re-install without --api-key keeps installed key
    cli.main(["install", "-y"])
    assert "kept the existing key" in capsys.readouterr().out

    # Status installed
    cli.main(["status"])
    out = capsys.readouterr().out
    assert "Installed and active" in out
    assert "****1234" in out

    # Doctor & purge
    (state_dir / "pending_records.jsonl").write_text("{}\n", encoding="utf-8")
    cli.main(["doctor"])
    cli.main(["purge", "-y"])
    assert not (state_dir / "pending_records.jsonl").exists()

    # Run delegates to hook_runner.run
    ran = []
    monkeypatch.setattr(hook_runner, "run", lambda: ran.append(True))
    cli.main(["run", "stop"])
    assert ran == [True]

    # Uninstall
    cli.main(["uninstall"])
    assert "uninstalled successfully" in capsys.readouterr().out
