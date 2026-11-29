"""Lifecycle tests for anosys_sdk_claude_code.hook_runner."""

import asyncio
import json

from anosys_sdk_core.privacy import METADATA, OFF
from anosys_sdk_claude_code import hook_runner


def test_claude_code_hook_runner_transcripts_watermark_and_off(monkeypatch, tmp_path):
    state_dir = tmp_path / ".claude" / "state"
    projects_dir = tmp_path / ".claude" / "projects"
    proj = projects_dir / "demo-project"
    sub_dir = proj / "sess-1" / "subagents"
    sub_dir.mkdir(parents=True)

    main_t = proj / "sess-1.jsonl"
    sub_t = sub_dir / "agent-1.jsonl"
    (sub_dir / "agent-1.meta.json").write_text(json.dumps({"agentType": "explore", "description": "scan"}), encoding="utf-8")

    lines = [
        {
            "uuid": "u1",
            "type": "user",
            "sessionId": "sess-1",
            "cwd": str(tmp_path),
            "timestamp": "2026-11-29T10:00:00Z",
            "message": {"role": "user", "content": "hi"},
        },
        {
            "uuid": "a1",
            "type": "assistant",
            "sessionId": "sess-1",
            "cwd": str(tmp_path),
            "timestamp": "2026-11-29T10:00:01Z",
            "message": {
                "id": "msg-1",
                "role": "assistant",
                "model": "claude-haiku-4-5",
                "content": [{"type": "text", "text": "hello"}],
                "usage": {
                    "input_tokens": 10,
                    "output_tokens": 5,
                    "cache_read_input_tokens": 20,
                    "cache_creation": {"ephemeral_5m_input_tokens": 3, "ephemeral_1h_input_tokens": 2},
                },
            },
        },
    ]
    main_t.write_text("\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8")
    sub_t.write_text(json.dumps({**lines[0], "uuid": "su1"}) + "\n", encoding="utf-8")

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ANOSYS_HOME", str(tmp_path / ".anosys"))
    monkeypatch.setattr(hook_runner, "STATE_DIR", state_dir)
    monkeypatch.setattr(hook_runner, "STATE_FILE", state_dir / "hook_state.json")
    monkeypatch.setattr(hook_runner, "PENDING_RECORDS_FILE", state_dir / "pending.jsonl")
    monkeypatch.setattr(hook_runner, "PAUSE_FILE", state_dir / "paused.json")
    monkeypatch.setattr(hook_runner, "LOG_FILE", state_dir / "hook.log")
    monkeypatch.setattr(hook_runner, "EXPLICIT_TRANSCRIPT", str(main_t))
    monkeypatch.setattr(hook_runner, "API_KEY", "cc-key-1234")
    monkeypatch.setattr(hook_runner, "DRY_RUN", False)
    monkeypatch.setattr(hook_runner, "get_stdin_context", lambda: None)

    async def _fast_sleep(_):
        return None

    monkeypatch.setattr(asyncio, "sleep", _fast_sleep)

    # _scan_transcripts picks up both main & subagent
    scanned = hook_runner._scan_transcripts(projects_dir)
    assert len(scanned) == 2

    delivered = []
    monkeypatch.setattr(
        hook_runner,
        "deliver",
        lambda url, recs, queue, pause_file, **kw: delivered.append((recs, kw)) or len(recs),
    )

    # 1. Run processes new lines and saves watermark
    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", METADATA)
    asyncio.run(hook_runner.main())
    assert len(delivered) == 1
    assert len(delivered[0][0]) == 3  # 2 main + 1 subagent
    state = hook_runner.load_state()
    assert state["sess-1"]["last_line"] == 2
    assert state["sess-1:subagent:agent-1"]["last_line"] == 1

    # 2. Second run with no new lines sends 0 records
    asyncio.run(hook_runner.main())
    assert len(delivered[-1][0]) == 0

    # 3. Append a new message while OFF updates watermark without sending
    new_line = {**lines[0], "uuid": "u2"}
    main_t.write_text(main_t.read_text(encoding="utf-8") + json.dumps(new_line) + "\n", encoding="utf-8")
    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", OFF)
    before_count = len(delivered)
    asyncio.run(hook_runner.main())
    assert len(delivered) == before_count
    assert hook_runner.load_state()["sess-1"]["last_line"] == 3

    # 4. DRY_RUN send returns record count without calling deliver
    monkeypatch.setattr(hook_runner, "DRY_RUN", True)
    assert hook_runner.send([{"x": 1}, {"x": 2}]) == 2
