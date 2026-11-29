"""Lifecycle tests for anosys_sdk_codex.hook_runner."""

import json

from anosys_sdk_core.privacy import METADATA, OFF
from anosys_sdk_codex import hook_runner


def test_codex_hook_runner_rollout_fallback_dedup_and_env(monkeypatch, tmp_path):
    codex_home = tmp_path / ".codex"
    state_dir = codex_home / "state"
    sessions_dir = codex_home / "sessions" / "2026" / "11" / "29"
    sessions_dir.mkdir(parents=True)
    state_dir.mkdir(parents=True)

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ANOSYS_HOME", str(tmp_path / ".anosys"))
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    monkeypatch.setattr(hook_runner, "CODEX_HOME", codex_home)
    monkeypatch.setattr(hook_runner, "STATE_DIR", state_dir)
    monkeypatch.setattr(hook_runner, "STATE_FILE", state_dir / "anosys_state.json")
    monkeypatch.setattr(hook_runner, "PENDING_FILE", state_dir / "pending.jsonl")
    monkeypatch.setattr(hook_runner, "PAUSE_FILE", state_dir / "paused.json")
    monkeypatch.setattr(hook_runner, "LOG_FILE", state_dir / "hook.log")
    monkeypatch.setattr(hook_runner, "API_KEY", "codex-key-1234")
    monkeypatch.setattr(hook_runner, "DRY_RUN", False)

    # load_env_file loads missing keys without overwriting existing ones
    env_file = codex_home / "anosys-env.sh"
    env_file.write_text('# comment\nexport ANOSYS_DEMO_VAR="from_file"\nBADLINE\n', encoding="utf-8")
    monkeypatch.delenv("ANOSYS_DEMO_VAR", raising=False)
    hook_runner.load_env_file(env_file)
    assert "ANOSYS_DEMO_VAR" in hook_runner.os.environ

    # Rollout file matching session thread_id (covers full extract_turn_from_rollout event branches)
    rollout = sessions_dir / "rollout-20261129-thr-1.jsonl"
    rollout_events = [
        {"timestamp": "2026-11-29T10:00:00Z", "type": "session_meta", "payload": {"id": "thr-1", "model_provider": "openai"}},
        {"timestamp": "2026-11-29T10:00:00Z", "type": "turn_context", "payload": {"turn_id": "turn-1", "model": "gpt-5-mini", "cwd": str(tmp_path), "approval_policy": "on-request", "sandbox_policy": {"type": "workspace-write"}}},
        {"timestamp": "2026-11-29T10:00:00Z", "type": "event_msg", "payload": {"type": "task_started", "turn_id": "turn-1", "started_at": 1764410400}},
        {"timestamp": "2026-11-29T10:00:01Z", "type": "event_msg", "payload": {"type": "user_message", "message": "check files"}},
        {"timestamp": "2026-11-29T10:00:01Z", "type": "event_msg", "payload": {"type": "item_completed", "item": {"type": "CommandExecution", "id": "cmd-1", "command": ["ls", "-la"], "stdout": "a.py"}, "started_at_ms": 1764410401000, "completed_at_ms": 1764410401100}},
        {"timestamp": "2026-11-29T10:00:02Z", "type": "response_item", "payload": {"type": "function_call", "call_id": "fc-1", "name": "read_file", "arguments": "{\"path\":\"a.py\"}"}},
        {"timestamp": "2026-11-29T10:00:02Z", "type": "response_item", "payload": {"type": "function_call_output", "call_id": "fc-1", "output": "ok"}},
        {"timestamp": "2026-11-29T10:00:03Z", "type": "response_item", "payload": {"type": "custom_tool_call", "call_id": "cc-1", "name": "apply_patch", "input": "***"}},
        {"timestamp": "2026-11-29T10:00:03Z", "type": "response_item", "payload": {"type": "custom_tool_call_output", "call_id": "cc-1", "output": "patched"}},
        {"timestamp": "2026-11-29T10:00:03Z", "type": "event_msg", "payload": {"type": "web_search_end", "call_id": "ws-1"}},
        {"timestamp": "2026-11-29T10:00:04Z", "type": "response_item", "payload": {"type": "web_search_call", "action": {"type": "search", "query": "anosys"}, "status": "completed"}},
        {"timestamp": "2026-11-29T10:00:04Z", "type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 5}, "last_token_usage": {"input_tokens": 5, "output_tokens": 3, "total_tokens": 8}}}},
        {"timestamp": "2026-11-29T10:00:05Z", "type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 5}, "last_token_usage": {"input_tokens": 5, "output_tokens": 3, "total_tokens": 8}}}},
        {"timestamp": "2026-11-29T10:00:05Z", "type": "token_usage_record", "payload": {"turn_token_usage": {"input_tokens": 10, "output_tokens": 4, "total_tokens": 14}}},
        {"timestamp": "2026-11-29T10:00:06Z", "type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "done"}]}},
        {"timestamp": "2026-11-29T10:00:06Z", "type": "event_msg", "payload": {"type": "task_complete", "last_agent_message": "done", "completed_at": 1764410406, "duration_ms": 6000}},
        {"timestamp": "2026-11-29T10:00:07Z", "type": "event_msg", "payload": {"type": "task_started", "turn_id": "turn-2"}},
    ]
    rollout.write_text("\n".join(json.dumps(e) for e in rollout_events) + "\n", encoding="utf-8")
    assert hook_runner.find_rollout_file("thr-1") == rollout
    extracted = hook_runner.extract_turn_from_rollout(rollout, "turn-1")
    assert extracted is not None
    assert len(extracted["tool_calls"]) == 4
    assert extracted["tokens"]["total_tokens"] == 14

    sent = []
    monkeypatch.setattr(
        hook_runner,
        "deliver",
        lambda url, recs, queue, pause_file, **kw: sent.append(recs) or len(recs),
    )

    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", METADATA)
    notif = json.dumps({
        "type": "agent-turn-complete",
        "thread-id": "thr-1",
        "turn-id": "turn-1",
        "cwd": str(tmp_path),
        "input-messages": ["hello"],
        "last-assistant-message": "hi",
    })

    # First run processes turn-1 and saves state
    hook_runner.run([notif])
    assert len(sent) == 1
    assert "turn-1" in hook_runner.load_state()["thr-1"]["processed_turns"]

    # Duplicate turn-1 is skipped
    hook_runner.run([notif])
    assert len(sent) == 1

    # Fallback notification (no rollout) with OFF level, paused, invalid JSON, ignored event
    hook_runner.process_notification("not json")
    hook_runner.process_notification(json.dumps({"type": "ignored-event", "cwd": str(tmp_path)}))

    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", OFF)
    hook_runner.process_notification(notif)
    assert len(sent) == 1

    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", METADATA)
    hook_runner.process_notification(json.dumps({
        "type": "agent-turn-complete",
        "thread-id": "thr-fallback",
        "turn-id": "turn-fb-1",
        "cwd": str(tmp_path),
        "last-assistant-message": "done",
    }))
    assert len(sent) == 2

    # Dry-run send
    monkeypatch.setattr(hook_runner, "DRY_RUN", True)
    assert hook_runner.send([{"x": 1}]) == 1
