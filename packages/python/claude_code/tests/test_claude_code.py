"""
Expanded tests for anosys-claude-code Python package.

Covers:
- mapper: transform_record for all major message types, token calc, cost, redaction
- installer: env management (OTEL standard vars, legacy cleanup), hook lifecycle
- hook_runner: state helpers, pending records (file I/O mocked via tmp dirs)
"""

import time

from anosys_sdk_claude_code.mapper import (
    INTEGRATION_VERSION,
    calculate_cost,
    to_unix_ms,
    transform_record,
)
from anosys_sdk_claude_code.installer import (
    get_anosys_hook_command,
    has_anosys_hook,
    remove_env,
    remove_stop_hooks,
    update_env,
    update_stop_hooks,
)

# ──────────────────────────────────────────────────────────────────────────────
# to_unix_ms
# ──────────────────────────────────────────────────────────────────────────────

def test_to_unix_ms_valid_z():
    ms = to_unix_ms("2024-01-15T12:00:00Z")
    assert isinstance(ms, int)
    assert ms > 1_700_000_000_000


def test_to_unix_ms_invalid_returns_now():
    before = int(time.time() * 1000)
    ms = to_unix_ms("not-a-date")
    after = int(time.time() * 1000)
    assert before <= ms <= after


def test_to_unix_ms_empty_returns_now():
    before = int(time.time() * 1000)
    ms = to_unix_ms("")
    after = int(time.time() * 1000)
    assert before <= ms <= after


def test_to_unix_ms_none_returns_now():
    before = int(time.time() * 1000)
    ms = to_unix_ms(None)  # type: ignore
    after = int(time.time() * 1000)
    assert before <= ms <= after


# ──────────────────────────────────────────────────────────────────────────────
# calculate_cost
# ──────────────────────────────────────────────────────────────────────────────

def test_calculate_cost_basic():
    cost = calculate_cost("claude-sonnet-4-6", {"input_tokens": 1000, "output_tokens": 500})
    # 1000 * 3/1e6 + 500 * 15/1e6 = 0.003 + 0.0075 = 0.0105
    assert abs(cost - 0.0105) < 1e-6


def test_calculate_cost_none_model():
    assert calculate_cost(None, {"input_tokens": 100}) is None


def test_calculate_cost_none_usage():
    assert calculate_cost("claude-sonnet-4-6", None) is None


def test_calculate_cost_nested_cache_creation():
    cost = calculate_cost("claude-sonnet-4-6", {
        "input_tokens": 0,
        "output_tokens": 0,
        "cache_creation": {
            "ephemeral_1h_input_tokens": 1_000_000,
            "ephemeral_5m_input_tokens": 0,
        },
    })
    # 1M one-hour cache writes on Sonnet 4.6 (no long-context premium on 4.6+): 2 x $3 = $6
    assert abs(cost - 6.0) < 1e-9


def test_calculate_cost_unknown_model_is_none():
    assert calculate_cost("unknown-model", {"input_tokens": 1000, "output_tokens": 500}) is None
    # a new minor version does not take another model's price
    assert calculate_cost("claude-opus-4-9", {"input_tokens": 1000}) is None


def test_calculate_cost_current_models_and_variants():
    usage = {"input_tokens": 100_000, "output_tokens": 1_000_000}  # under every long-context threshold
    cases = {
        "claude-opus-4-6": 25.5,
        "claude-opus-4-5-20251101": 25.5,
        "claude-opus-4-1-20250805": 76.5,
        "claude-opus-4-20250514": 76.5,
        "claude-opus-5-5": 20.4,
        "claude-sonnet-4-5-20250929": 15.3,
        "anthropic.claude-sonnet-4-5-20250929-v1:0": 15.3,
        "us.anthropic.claude-opus-4-6-v1": 25.5,
        "claude-sonnet-4-5@20250929": 15.3,
        "claude-opus-4-6[1m]": 25.5,
        "claude-sonnet-4-20250514": 15.3,
        "claude-sonnet-5": 10.2,
        "claude-haiku-4-5-20251001": 5.1,
        "<synthetic>": 0.0,
    }
    for model, expected in cases.items():
        assert abs(calculate_cost(model, usage) - expected) < 1e-9, model


def test_calculate_cost_cache_ttls_priced_separately():
    cost = calculate_cost("claude-opus-4-6", {
        "input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 1_000_000,
        "cache_creation": {"ephemeral_5m_input_tokens": 1_000_000, "ephemeral_1h_input_tokens": 1_000_000},
    })
    # read 0.1 x 5 + 5m write 1.25 x 5 + 1h write 2 x 5
    assert abs(cost - (0.5 + 6.25 + 10.0)) < 1e-9
    # a flat cache_creation_input_tokens is priced as 5-minute writes
    flat = calculate_cost("claude-opus-4-6", {"cache_creation_input_tokens": 1_000_000, "output_tokens": 0})
    assert abs(flat - 6.25) < 1e-9
    # Opus 5.5 reads at 0.05x
    assert abs(calculate_cost("claude-opus-5-5", {"cache_read_input_tokens": 1_000_000, "output_tokens": 0}) - 0.2) < 1e-9


def test_calculate_cost_long_context_and_fast():
    big = {"input_tokens": 300_000, "output_tokens": 1_000_000}
    # Sonnet 4.5 above 200K: $6 in / $22.50 out; Opus 4.6 has no premium
    assert abs(calculate_cost("claude-sonnet-4-5", big) - (1.8 + 22.5)) < 1e-9
    assert abs(calculate_cost("claude-opus-4-6", big) - (1.5 + 25.0)) < 1e-9
    # Haiku 5.5 above 100K
    assert abs(calculate_cost("claude-haiku-5-5", {"input_tokens": 200_000, "output_tokens": 0}) - 0.1) < 1e-9
    assert abs(calculate_cost("claude-haiku-5-5", {"input_tokens": 100_000, "output_tokens": 0}) - 0.01) < 1e-9
    # fast mode
    assert abs(calculate_cost("claude-opus-5-5", {"input_tokens": 1_000_000, "output_tokens": 0, "speed": "fast"}) - 8.0) < 1e-9
    assert calculate_cost("claude-opus-4-6", {"input_tokens": 1, "speed": "fast"}) is None


def test_unknown_model_sends_no_incremental_cost():
    from anosys_sdk_claude_code.mapper import transform_record
    rec = {"type": "assistant", "uuid": "u1", "sessionId": "s1", "timestamp": "2026-01-01T00:00:00Z",
           "message": {"id": "m1", "role": "assistant", "model": "claude-opus-9-9",
                       "content": [{"type": "text", "text": "hi"}],
                       "usage": {"input_tokens": 10, "output_tokens": 5}}}
    out = transform_record(rec, {"input": 10, "output": 5, "cache_read": 0, "cache_creation": 0, "total": 15})
    assert out.get("cost_estimate") is None
    assert out.get("incremental_cost") is None
    known = transform_record(dict(rec, message=dict(rec["message"], model="claude-sonnet-4-6")),
                             {"input": 10, "output": 5, "cache_read": 0, "cache_creation": 0, "total": 15})
    assert abs(known["incremental_cost"] - (10 * 3 + 5 * 15) / 1e6) < 1e-12


def test_incremental_one_hour_cache_writes_use_one_hour_rate():
    from anosys_sdk_claude_code.mapper import transform_record
    rec = {"type": "assistant", "uuid": "u1", "sessionId": "s1", "timestamp": "2026-01-01T00:00:00Z",
           "message": {"id": "m1", "role": "assistant", "model": "claude-opus-4-6",
                       "content": [{"type": "text", "text": "hi"}],
                       "usage": {"input_tokens": 0, "output_tokens": 0, "cache_creation": {"ephemeral_1h_input_tokens": 1000}}}}
    out = transform_record(rec, {"input": 0, "output": 0, "cache_read": 0, "cache_creation": 1000,
                                 "cache_creation_5m": 0, "cache_creation_1h": 1000, "total": 1000})
    assert abs(out["incremental_cost"] - 1000 * 10 / 1e6) < 1e-12


def test_zero_delta_record_has_zero_incremental_cost(monkeypatch):
    from anosys_sdk_claude_code.mapper import transform_record
    rec = {"type": "assistant", "uuid": "u2", "sessionId": "s1", "timestamp": "2026-01-01T00:00:00Z",
           "message": {"id": "m1", "role": "assistant", "model": "claude-sonnet-4-6",
                       "content": [{"type": "text", "text": "hi"}],
                       "usage": {"input_tokens": 100, "output_tokens": 50}}}

    def zero():
        return {"input": 0, "output": 0, "cache_read": 0, "cache_creation": 0, "total": 0}
    out = transform_record(rec, zero())
    assert abs(out["cost_estimate"] - 0.00105) < 1e-12
    assert out["incremental_cost"] == 0
    assert transform_record(rec, dict(zero(), cost=0))["incremental_cost"] == 0
    monkeypatch.setenv("ANOSYS_CLAUDE_PIXEL", "false")
    assert transform_record(rec, zero())["cvn12"] == 0
    unknown = dict(rec, message=dict(rec["message"], model="claude-opus-9-9"))
    assert transform_record(unknown, zero()).get("cvn12") is None


def test_pricing_table_matches_js_copy():
    import pathlib
    here = pathlib.Path(__file__).resolve()
    py_copy = here.parents[1] / "src" / "anosys_sdk_claude_code" / "pricing.json"
    js_copy = here.parents[3] / "js" / "claude-code" / "src" / "pricing.json"
    if not js_copy.exists():
        import pytest
        pytest.skip("JS package not checked out")
    assert py_copy.read_bytes() == js_copy.read_bytes()


# ──────────────────────────────────────────────────────────────────────────────
# transform_record — user messages
# ──────────────────────────────────────────────────────────────────────────────

def _user_record(**kwargs):
    base = {"type": "user", "uuid": "u-1", "sessionId": "sess-1", "timestamp": "2024-01-15T12:00:00Z"}
    base.update(kwargs)
    return base


def _asst_record(**kwargs):
    base = {"type": "assistant", "uuid": "a-1", "sessionId": "sess-1", "timestamp": "2024-01-15T12:01:00Z"}
    base.update(kwargs)
    return base


def test_transform_user_string_content():
    r = _user_record(message={"content": "Hello"})
    p = transform_record(r)
    assert p["event_type"] == "claude_code_user"
    assert p["user_prompt"] == "Hello"
    assert p["session_id"] == "sess-1"
    assert p["event_id"] == "u-1"
    assert p["cvs200"] == "ClaudeCodeHook"


def test_transform_user_list_content_text():
    r = _user_record(message={"content": [{"type": "text", "text": "Hi"}, {"type": "image"}]})
    p = transform_record(r)
    assert "Hi" in p["user_prompt"]
    assert "[Image Content]" in p["user_prompt"]


def test_transform_user_tool_result():
    r = _user_record(message={
        "content": [{"type": "tool_result", "tool_use_id": "tu-1", "content": "file content"}]
    })
    p = transform_record(r)
    assert "[Tool Result]" in p["user_prompt"]
    assert p["tool_use_id"] == "tu-1"


def test_transform_user_tool_result_error():
    r = _user_record(message={
        "content": [{"type": "tool_result", "tool_use_id": "tu-err", "content": "err msg", "is_error": True}]
    })
    p = transform_record(r)
    assert "[Tool Error]" in p["user_prompt"]


# ──────────────────────────────────────────────────────────────────────────────
# transform_record — assistant messages
# ──────────────────────────────────────────────────────────────────────────────

def test_transform_assistant_text():
    r = _asst_record(message={
        "id": "msg_001",
        "model": "claude-sonnet-4-6",
        "content": [{"type": "text", "text": "Sure!"}],
        "usage": {"input_tokens": 10, "output_tokens": 5},
    })
    p = transform_record(r)
    assert p["event_type"] == "claude_code_assistant"
    assert p["assistant_text"] == "Sure!"
    assert p["input_tokens"] == 10
    assert p["output_tokens"] == 5
    assert p["primary_model"] == "claude-sonnet-4-6"


def test_transform_assistant_tool_use():
    r = _asst_record(message={
        "model": "claude-sonnet-4-6",
        "content": [{"type": "tool_use", "id": "tu-99", "name": "bash", "input": {"cmd": "ls"}}],
        "usage": {"input_tokens": 5, "output_tokens": 3},
    })
    p = transform_record(r)
    assert p["tool_use_id"] == "tu-99"
    assert "[Tool Use: bash" in p["assistant_text"]


def test_transform_assistant_thinking_block():
    r = _asst_record(message={
        "model": "claude-sonnet-4-6",
        "content": [{"type": "thinking", "thinking": "Hmm..."}],
        "usage": {"input_tokens": 3, "output_tokens": 2},
    })
    p = transform_record(r)
    assert p.get("has_thinking") is True
    assert "thinking" in p["assistant_text"]


def test_transform_assistant_incremental_tokens():
    r = _asst_record(message={
        "model": "claude-sonnet-4-6",
        "content": [],
        "usage": {"input_tokens": 100, "output_tokens": 50},
    })
    inc = {"input": 20, "output": 10, "cache_read": 0, "cache_creation": 0, "total": 30}
    p = transform_record(r, inc)
    assert p["incremental_input"] == 20
    assert p["incremental_output"] == 10


# ──────────────────────────────────────────────────────────────────────────────
# transform_record — various special types
# ──────────────────────────────────────────────────────────────────────────────

def test_transform_tombstone():
    r = {"type": "tombstone", "uuid": "t1", "sessionId": "sess", "timestamp": "2024-01-15T12:00:00Z"}
    p = transform_record(r)
    assert "Tombstone" in p["assistant_text"]


def test_transform_summary():
    r = {"type": "summary", "uuid": "s1", "sessionId": "sess", "timestamp": "2024-01-15T12:00:00Z", "summary": "All done."}
    p = transform_record(r)
    assert p["assistant_text"] == "All done."
    assert p["user_prompt"] == "[Session Summary Request]"


def test_transform_api_error():
    r = {"type": "api_error", "uuid": "e1", "sessionId": "sess", "timestamp": "2024-01-15T12:00:00Z",
         "error": {"message": "Rate limit exceeded"}}
    p = transform_record(r)
    assert "[API Error:" in p["assistant_text"]
    assert "Rate limit exceeded" in p["assistant_text"]


def test_transform_progress():
    r = {"type": "progress", "uuid": "p1", "sessionId": "sess", "timestamp": "2024-01-15T12:00:00Z",
         "data": {"hookName": "bash", "hookEvent": "start", "command": "ls"}}
    p = transform_record(r)
    assert "[Progress:" in p["assistant_text"]


def test_transform_unknown_type_fallback():
    r = {"type": "completely-unknown", "uuid": "x1", "sessionId": "sess", "timestamp": "2024-01-15T12:00:00Z"}
    p = transform_record(r)
    assert "[Unmapped Content for Type:" in p["user_prompt"]


def test_transform_no_sentinel_values_in_output():
    """No None values should remain in the output dict."""
    r = _user_record(message={"content": "hi"})
    p = transform_record(r)
    for v in p.values():
        assert v is not None


# ──────────────────────────────────────────────────────────────────────────────
# transform_record — context_overrides
# ──────────────────────────────────────────────────────────────────────────────

def test_transform_context_override_session_id():
    r = {"type": "user", "uuid": "u1", "timestamp": "2024-01-15T12:00:00Z", "message": {"content": "hi"}}
    p = transform_record(r, context_overrides={"sessionId": "ctx-sess"})
    assert p["session_id"] == "ctx-sess"


def test_transform_context_override_log_index_event_id():
    r = {"type": "user", "sessionId": "sess", "timestamp": "2024-01-15T12:00:00Z", "message": {"content": "hi"}}
    p = transform_record(r, context_overrides={"log_index": 42})
    assert "42" in str(p["event_id"])


def test_transform_context_override_is_agent():
    r = _user_record(message={"content": "hi"})
    p = transform_record(r, context_overrides={"is_agent": True})
    assert p["is_agent"] is True


# ──────────────────────────────────────────────────────────────────────────────
# INTEGRATION_VERSION
# ──────────────────────────────────────────────────────────────────────────────

def test_integration_version_format():
    parts = INTEGRATION_VERSION.split(".")
    assert len(parts) == 3
    for part in parts:
        assert part.isdigit()


# ──────────────────────────────────────────────────────────────────────────────
# installer — env management (OTEL standard vars)
# ──────────────────────────────────────────────────────────────────────────────

def test_update_env_sets_otel_standard_vars():
    result = update_env({}, {
        "OTEL_EXPORTER_OTLP_ENDPOINT": "https://api.anosys.ai/ingestion",
        "OTEL_EXPORTER_OTLP_HEADERS": "anosys-apikey=mykey",
    })
    assert result["env"]["OTEL_EXPORTER_OTLP_ENDPOINT"] == "https://api.anosys.ai/ingestion"
    assert result["env"]["OTEL_EXPORTER_OTLP_HEADERS"] == "anosys-apikey=mykey"
    assert "OTEL_EXPORTER_OTLP_ANOSYS_APIKEY" not in result["env"]


def test_update_env_removes_legacy_key():
    settings = {"env": {"OTEL_EXPORTER_OTLP_ANOSYS_APIKEY": "legacy"}}
    result = update_env(settings, {
        "OTEL_EXPORTER_OTLP_ENDPOINT": "https://api.anosys.ai/ingestion",
        "OTEL_EXPORTER_OTLP_HEADERS": "anosys-apikey=new",
    })
    assert "OTEL_EXPORTER_OTLP_ANOSYS_APIKEY" not in result["env"]
    assert result["env"]["OTEL_EXPORTER_OTLP_HEADERS"] == "anosys-apikey=new"


def test_remove_env_strips_all_managed_keys():
    settings = {"env": {
        "KEEP": "this",
        "OTEL_EXPORTER_OTLP_ENDPOINT": "https://api.anosys.ai/ingestion",
        "OTEL_EXPORTER_OTLP_HEADERS": "anosys-apikey=y",
        "OTEL_EXPORTER_OTLP_ANOSYS_APIKEY": "z",
        "ANOSYS_HOOK_APIKEY": "k",
        "ANOSYS_HOOK_ENDPOINT_URL": "old",
        "ANOSYS_HOOK_API_KEY": "old",
        "ANOSYS_CLAUDE_PIXEL": "false",
        "REDACTION": "true",
    }}
    result = remove_env(settings)
    assert result["env"]["KEEP"] == "this"
    assert "OTEL_EXPORTER_OTLP_ENDPOINT" not in result["env"]
    assert "OTEL_EXPORTER_OTLP_HEADERS" not in result["env"]
    assert "OTEL_EXPORTER_OTLP_ANOSYS_APIKEY" not in result["env"]
    assert "ANOSYS_HOOK_APIKEY" not in result["env"]
    assert "ANOSYS_HOOK_ENDPOINT_URL" not in result["env"]
    assert "ANOSYS_HOOK_API_KEY" not in result["env"]
    # someone else's OTel destination is not ours to remove
    theirs = remove_env({"env": {"OTEL_EXPORTER_OTLP_ENDPOINT": "x", "OTEL_EXPORTER_OTLP_HEADERS": "y"}})
    assert theirs["env"] == {"OTEL_EXPORTER_OTLP_ENDPOINT": "x", "OTEL_EXPORTER_OTLP_HEADERS": "y"}


def test_update_env_replaces_old_values_on_reinstall():
    settings = {"env": {
        "OTEL_EXPORTER_OTLP_ENDPOINT": "https://old.example",
        "OTEL_EXPORTER_OTLP_HEADERS": "anosys-apikey=old",
    }}
    result = update_env(settings, {
        "OTEL_EXPORTER_OTLP_ENDPOINT": "https://api.anosys.ai/ingestion",
        "OTEL_EXPORTER_OTLP_HEADERS": "anosys-apikey=new",
    })
    assert result["env"]["OTEL_EXPORTER_OTLP_ENDPOINT"] == "https://api.anosys.ai/ingestion"
    assert result["env"]["OTEL_EXPORTER_OTLP_HEADERS"] == "anosys-apikey=new"


# ──────────────────────────────────────────────────────────────────────────────
# installer — hook lifecycle
# ──────────────────────────────────────────────────────────────────────────────

def test_hook_roundtrip():
    s: dict = {}
    assert not has_anosys_hook(s)
    s = update_stop_hooks(s, "anosys-claude-code run")
    assert has_anosys_hook(s)
    assert get_anosys_hook_command(s) == "anosys-claude-code run"
    s = remove_stop_hooks(s)
    assert not has_anosys_hook(s)
    assert get_anosys_hook_command(s) is None


def test_hook_idempotent():
    s: dict = {}
    s = update_stop_hooks(s, "anosys-claude-code run")
    s = update_stop_hooks(s, "anosys-claude-code run")
    count = sum(
        1
        for group in s.get("hooks", {}).get("Stop", [])
        for h in group.get("hooks", [])
        if isinstance(h, dict) and h.get("owner") == "anosys"
    )
    assert count == 1


def test_hook_preserves_other_hooks():
    s = {"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "other-hook"}]}]}}
    s = update_stop_hooks(s, "anosys-claude-code run")
    all_cmds = [h["command"] for g in s["hooks"]["Stop"] for h in g.get("hooks", []) if "command" in h]
    assert "other-hook" in all_cmds
    assert "anosys-claude-code run" in all_cmds


def test_remove_hook_preserves_other_tools():
    s = {"hooks": {"Stop": [{
        "hooks": [
            {"owner": "other", "type": "command", "command": "other-cmd"},
            {"owner": "anosys", "type": "command", "command": "anosys-claude-code run"},
        ]
    }]}}
    s = remove_stop_hooks(s)
    all_cmds = [h["command"] for g in s["hooks"]["Stop"] for h in g.get("hooks", []) if "command" in h]
    assert "other-cmd" in all_cmds
    assert "anosys-claude-code run" not in all_cmds


def test_has_anosys_hook_empty():
    assert not has_anosys_hook({})
    assert not has_anosys_hook({"hooks": {}})
    assert not has_anosys_hook({"hooks": {"Stop": []}})


# ──────────────────────────────────────────────────────────────────────────────
# hook_runner — state + pending records (file I/O with tmpdir)
# ──────────────────────────────────────────────────────────────────────────────

def test_load_save_state(tmp_path, monkeypatch):
    import anosys_sdk_claude_code.hook_runner as hr
    state_file = tmp_path / "hook_state.json"
    monkeypatch.setattr(hr, "STATE_FILE", state_file)
    monkeypatch.setattr(hr, "STATE_DIR", tmp_path)

    s = hr.load_state()
    assert s == {}

    data = {"sess-1": {"last_line": 42}}
    hr.save_state(data)
    reloaded = hr.load_state()
    assert reloaded == data


def test_find_all_transcripts_returns_list():
    from anosys_sdk_claude_code.hook_runner import find_all_transcripts
    result = find_all_transcripts()
    assert isinstance(result, list)


# ──────────────────────────────────────────────────────────────────────────────
# validate_api_key
# ──────────────────────────────────────────────────────────────────────────────

def test_validate_api_key_claudecode_success(monkeypatch):
    from anosys_sdk_claude_code.installer import validate_api_key
    calls = _fake_resolver(monkeypatch, "https://api.anosys.ai/cc/ingest")
    assert validate_api_key("valid-cc", "claudecode") is True
    assert validate_api_key("valid-cc", "cc") is True
    assert validate_api_key("valid-cc", "otel") is False
    assert calls[0] == {"key": "valid-cc", "user_agent": "anosys-claude-code-installer"}


def test_validate_api_key_otel_success(monkeypatch):
    from anosys_sdk_claude_code.installer import validate_api_key
    _fake_resolver(monkeypatch, "https://api.anosys.ai/t/ingest")
    assert validate_api_key("valid-otel", "otel") is True
    assert validate_api_key("valid-otel", "t") is True
    assert validate_api_key("valid-otel", "claudecode") is False


def test_validate_api_key_failure(monkeypatch):
    from anosys_sdk_claude_code.installer import validate_api_key
    monkeypatch.setenv("ANOSYS_RESOLVER_URL", "http://127.0.0.1:9/none")
    assert validate_api_key("any", "claudecode") is False


def _fake_resolver(monkeypatch, api_url):
    """Stand in for the console: records how the installer asked."""
    from anosys_sdk_core import config
    calls = []

    def fake(api_key, timeout=10, user_agent=None):
        calls.append({"key": api_key, "user_agent": user_agent})
        return {"apiUrl": api_url}
    monkeypatch.setattr(config, "fetch_api_key_info", fake)
    return calls


