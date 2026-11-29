"""Lifecycle tests for anosys_sdk_antigravity.hook_runner."""

import io
import json
import sys

from anosys_sdk_core.privacy import FULL, METADATA, OFF
from anosys_sdk_antigravity import hook_runner


def test_antigravity_hook_runner_turns_pause_dryrun_and_off(monkeypatch, tmp_path, capsys):
    state_dir = tmp_path / "state"
    state_dir.mkdir()
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ANOSYS_HOME", str(tmp_path / ".anosys"))
    monkeypatch.setattr(hook_runner, "STATE_DIR", state_dir)
    monkeypatch.setattr(hook_runner, "PENDING_FILE", state_dir / "pending.jsonl")
    monkeypatch.setattr(hook_runner, "PAUSE_FILE", state_dir / "paused.json")
    monkeypatch.setattr(hook_runner, "LOG_FILE", state_dir / "hook.log")

    # Build a synthetic multi-turn transcript JSONL file
    transcript = tmp_path / "conv-ag-1" / "transcript.jsonl"
    transcript.parent.mkdir(parents=True)
    records = [
        {"step_index": 1, "type": "USER_INPUT", "created_at": "2026-11-29T10:00:00Z", "content": "<USER_REQUEST>first prompt</USER_REQUEST>"},
        {"step_index": 2, "type": "PLANNER_RESPONSE", "created_at": "2026-11-29T10:00:02Z", "content": "first reply"},
        {"step_index": 3, "type": "USER_INPUT", "created_at": "2026-11-29T10:01:00Z", "content": "<USER_REQUEST>second prompt</USER_REQUEST>"},
        {"step_index": 4, "type": "PLANNER_RESPONSE", "created_at": "2026-11-29T10:01:03Z", "content": "active second reply"},
    ]
    transcript.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")

    delivered = []
    monkeypatch.setattr(
        hook_runner,
        "deliver",
        lambda url, recs, queue, pause_file, **kw: delivered.append((url, recs)) or len(recs),
    )

    cfg = {"api_key": "ag-test-key", "ingestion_url": "https://example.invalid/ingest", "dry_run": False}
    hook_input = {"transcriptPath": str(transcript), "conversationId": "conv-ag-1", "workspacePaths": [str(tmp_path)]}

    # 1. PreInvocation skips the active final turn and emits only turn 0
    hook_runner.process_turns("pre_invocation", hook_input, config=cfg, level=FULL)
    assert len(delivered) == 1
    assert len(delivered[0][1]) == 1

    # 2. Stop emits remaining turn 1 and skips already-emitted turn 0
    hook_runner.process_turns("stop", hook_input, config=cfg, level=METADATA)
    assert len(delivered) == 2
    assert len(delivered[1][1]) == 1
    assert delivered[1][1][0]["cvs198"].startswith("metadata")

    # 3. Repeating stop sends nothing (all turns already processed)
    hook_runner.process_turns("stop", hook_input, config=cfg, level=FULL)
    assert len(delivered) == 2

    # 4. Dry-run send returns count without calling deliver
    assert hook_runner.send([{"a": 1}], {**cfg, "dry_run": True}) == 1

    # 5. Missing transcriptPath & empty turns are clean no-ops
    hook_runner.process_turns("stop", {}, config=cfg, level=FULL)
    empty_t = tmp_path / "conv-empty" / "t.txt"
    empty_t.parent.mkdir()
    empty_t.write_text("", encoding="utf-8")
    hook_runner.process_turns("stop", {"transcriptPath": str(empty_t)}, config=cfg, level=FULL)

    # 6. Full run() entrypoint handles OFF, paused, active, and always prints {}
    monkeypatch.setattr(sys, "argv", ["anosys-antigravity", "run", "stop"])
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(hook_input)))
    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", OFF)
    hook_runner.run()
    assert capsys.readouterr().out.strip() == "{}"

    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", METADATA)
    monkeypatch.setattr(hook_runner, "is_paused", lambda p: True)
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(hook_input)))
    hook_runner.run()
    assert capsys.readouterr().out.strip() == "{}"

    monkeypatch.setattr(hook_runner, "is_paused", lambda p: False)
    monkeypatch.setattr(hook_runner, "process_turns", lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("boom")))
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(hook_input)))
    hook_runner.run()
    assert capsys.readouterr().out.strip() == "{}"
