"""Tests for anosys_sdk_core.hook_cli shared utilities and subcommands."""

import argparse
import os
import stat
from pathlib import Path

import pytest

from anosys_sdk_core import hook_cli
from anosys_sdk_core.privacy import FULL, METADATA, OFF, POLICY_VERSION


def test_privacy_subcommand_interactive_and_errors(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ANOSYS_HOME", str(tmp_path / ".anosys"))

    # Status
    hook_cli.cmd_privacy(argparse.Namespace(level="status", accept_policy=None), "test-tool")
    out = capsys.readouterr().out
    assert "test-tool: collecting at" in out

    # Non-interactive metadata
    hook_cli.cmd_privacy(argparse.Namespace(level=METADATA, accept_policy=None), "test-tool")
    assert "metadata" in capsys.readouterr().out

    # Full rejected
    monkeypatch.setattr("builtins.input", lambda _: "no")
    with pytest.raises(SystemExit) as exc:
        hook_cli.cmd_privacy(argparse.Namespace(level=FULL, accept_policy=None), "test-tool")
    assert exc.value.code == 1

    # Full accepted interactively
    monkeypatch.setattr("builtins.input", lambda _: "accept")
    hook_cli.cmd_privacy(argparse.Namespace(level=FULL, accept_policy=None), "test-tool")
    assert "full" in capsys.readouterr().out

    # Wrong policy version exits 1
    with pytest.raises(SystemExit) as exc:
        hook_cli.cmd_privacy(argparse.Namespace(level=FULL, accept_policy="wrong-ver"), "test-tool")
    assert exc.value.code == 1

    # Valid --accept-policy flag
    hook_cli.cmd_privacy(argparse.Namespace(level=OFF, accept_policy=POLICY_VERSION), "test-tool")
    assert "off" in capsys.readouterr().out


def test_purge_and_doctor_and_parsers(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ANOSYS_HOME", str(tmp_path / ".anosys"))

    f1 = tmp_path / "pending.jsonl"
    f2 = tmp_path / "hook.log"
    absent = tmp_path / "missing.log"

    # Nothing to purge
    hook_cli.cmd_purge(argparse.Namespace(yes=True), [absent])
    assert "Nothing to purge." in capsys.readouterr().out

    # Cancelled purge
    f1.write_text("data", encoding="utf-8")
    monkeypatch.setattr("builtins.input", lambda _: "n")
    hook_cli.cmd_purge(argparse.Namespace(yes=False), [f1])
    assert f1.exists()

    # Forced purge
    f2.write_text("x" * 2048, encoding="utf-8")
    hook_cli.cmd_purge(argparse.Namespace(yes=True), [f1, f2])
    assert not f1.exists() and not f2.exists()

    # print_doctor with executable on PATH and size formatting
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    exe = bin_dir / "fake-anosys-bin"
    exe.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    exe.chmod(0o755)
    existing_file = tmp_path / "state.json"
    existing_file.write_text('{"ok":true}', encoding="utf-8")
    monkeypatch.setenv("PATH", str(bin_dir))

    hook_cli.print_doctor("fake-tool", ["fake-anosys-bin"], "demo.mod", "hook cmd", {"state": existing_file, "log": absent})
    doc = capsys.readouterr().out
    assert "fake-tool doctor" in doc
    assert "fake-anosys-bin" in doc
    assert "[absent]" in doc

    # Parser registration smoke
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd")
    hook_cli.add_privacy_parser(sub, "demo-tool")
    hook_cli.add_maintenance_parsers(sub, lambda: [absent], lambda: print("doctor-called"))
    parsed = parser.parse_args(["doctor"])
    parsed.func(parsed)
    assert "doctor-called" in capsys.readouterr().out


def test_hook_logging_run_safely_and_key_helpers(monkeypatch, tmp_path):
    log_path = tmp_path / "logs" / "hook.log"
    logger = hook_cli.setup_hook_logging(log_path, "test_hook_cli_logger_unique")
    logger.info("hello id=1")
    for h in list(logger.handlers):
        h.flush()
    assert log_path.exists()
    assert stat.S_IMODE(log_path.stat().st_mode) == 0o600
    # Calling again returns cached logger
    assert hook_cli.setup_hook_logging(log_path, "test_hook_cli_logger_unique") is logger

    # Read-only / OSError fallback uses NullHandler
    monkeypatch.setattr(Path, "mkdir", lambda *a, **kw: (_ for _ in ()).throw(OSError("ro fs")))
    ro_logger = hook_cli.setup_hook_logging(tmp_path / "ro" / "h.log", "test_hook_cli_logger_ro")
    assert any(h.__class__.__name__ == "NullHandler" for h in ro_logger.handlers)

    # run_hook_safely swallows errors cleanly
    hook_cli.run_hook_safely(lambda: (_ for _ in ()).throw(RuntimeError("boom")), logger)
    assert isinstance(hook_cli.which("python3") or "", str)

    # Key vetting & masking
    assert hook_cli.mask_key("abcd") == "****"
    assert hook_cli.mask_key("12345678") == "****5678"
    assert hook_cli.vet_env_api_key("mysecretkey1", "$ANOSYS_API_KEY", lambda _: "ok") == ("mysecretkey1", True)
    assert hook_cli.vet_env_api_key("mysecretkey1", "$ANOSYS_API_KEY", lambda _: "wrong-type") == ("", False)
    assert hook_cli.vet_env_api_key("mysecretkey1", "$ANOSYS_API_KEY", lambda _: "unknown") == ("mysecretkey1", True)
