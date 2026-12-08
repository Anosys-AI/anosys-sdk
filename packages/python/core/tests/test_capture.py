"""Tests for unified capture control of the application SDKs (anosys_sdk_core.capture)."""

import json

import pytest

from anosys_sdk_core.capture import (
    app_consent_value, finalize_app_record, prepare_app_record, resolve_app_level, strip_content,
)
from anosys_sdk_core.privacy import FULL, METADATA, OFF

SPAN = {
    "otel_trace_id": "t1", "otel_name": "chat", "gen_ai_request_model": "gpt-5",
    "gen_ai_usage_input_tokens": 12, "otel_duration_ms": 3.5, "cvb2": False,
    "llm_input": "my secret prompt", "llm_output": "answer",
    "gen_ai_input_messages": [{"role": "user", "content": "hi"}],
    "cvs18": json.dumps({"gen_ai.prompt": "hi"}), "cvs199": "{raw span}", "cvs105": "dynamic attribute text",
    "cvs200": "openAI_Python_Telemetry", "consent": "stale",
}


@pytest.fixture(autouse=True)
def isolated(monkeypatch, tmp_path):
    for var in ("ANOSYS_DISABLE", "ANOSYS_COLLECTION_LEVEL", "ANOSYS_ENCRYPTION_KEY"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.chdir(tmp_path)
    return tmp_path


def test_default_is_full_and_never_reads_the_consent_file(monkeypatch, tmp_path):
    monkeypatch.setenv("ANOSYS_CONSENT_FILE", str(tmp_path / "missing.json"))
    assert resolve_app_level() == (FULL, "default")


def test_precedence(monkeypatch, isolated):
    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", "metadata")
    assert resolve_app_level() == (METADATA, "ANOSYS_COLLECTION_LEVEL")
    assert resolve_app_level(True) == (FULL, "argument")          # argument beats env
    assert resolve_app_level(False) == (METADATA, "argument")
    assert resolve_app_level("off") == (OFF, "argument")
    (isolated / ".anosys").write_text("level=metadata\n")
    assert resolve_app_level(True) == (METADATA, ".anosys")       # project file is a ceiling
    assert resolve_app_level("off") == (OFF, "argument")          # ... that only lowers
    monkeypatch.setenv("ANOSYS_DISABLE", "1")
    assert resolve_app_level(True) == (OFF, "ANOSYS_DISABLE")


def test_metadata_keeps_only_numbers_flags_and_allowlisted_strings():
    out = finalize_app_record(SPAN, METADATA)
    assert out == {
        "otel_trace_id": "t1", "otel_name": "chat", "gen_ai_request_model": "gpt-5",
        "gen_ai_usage_input_tokens": 12, "otel_duration_ms": 3.5, "cvb2": False,
        "cvs200": "openAI_Python_Telemetry", "cvs198": "metadata;app",
        # fingerprints of the prompt: sha256('[{"content":"hi","role":"user"}]')[:32] and its length
        "cvs197": '{"anosys.input_chars":"32","anosys.prompt_hash":"4e79873118cd9be7a1f0308b9cd77295"}',
    }
    assert "secret" not in json.dumps(out) and "dynamic" not in json.dumps(out)


def test_prompt_fingerprints_are_hashes_of_model_calls_only():
    from anosys_sdk_core.capture import content_fingerprint
    call = {"gen_ai_request_model": "gpt-5", "llm_input": "summarize the ticket",
            "gen_ai_system_instructions": "You are a support agent."}
    found = content_fingerprint(call)
    assert set(found) == {"anosys.prompt_hash", "anosys.input_chars", "anosys.system_hash"}
    assert found["anosys.input_chars"] == "20" and len(found["anosys.prompt_hash"]) == 32
    assert "ticket" not in json.dumps(found) and "support" not in json.dumps(found)
    # the same prompt, however its JSON is spaced or ordered, has the same hash
    a = content_fingerprint({"llm_model": "m", "gen_ai_input_messages": '[{"role": "user", "content": "hi"}]'})
    b = content_fingerprint({"llm_model": "m", "gen_ai_input_messages": [{"content": "hi", "role": "user"}]})
    assert a == b
    assert content_fingerprint({"llm_input": "jane@example.com"}) == {}  # function arguments, not a prompt


def test_structural_keys_survive_metadata_within_their_rules():
    attributes = {
        "anosys.node_id": "api.orders.post_pay", "anosys.sharing_mode": "structure",
        "anosys.signature": "(order_id: str, " + "x" * 300 + ")", "anosys.code_ref": "app/orders.py:12",
        "anosys.condition": "c" * 250, "anosys.fault_test": True, "http.status_code": 404,
        "gen_ai.prompt.name": "a prompt with spaces",
    }
    out = finalize_app_record({"cvs18": json.dumps(attributes), "llm_input": "x"}, METADATA)
    structural = json.loads(out["cvs197"])
    assert len(structural["anosys.signature"]) == 300 and len(structural["anosys.condition"]) == 200
    assert structural["anosys.fault_test"] == "true" and structural["http.status_code"] == "404"
    assert "anosys.code_ref" not in structural  # structure sharing: file paths stay home
    assert "gen_ai.prompt.name" not in structural  # not a code-level name
    full = finalize_app_record({"cvs18": json.dumps({**attributes, "anosys.sharing_mode": "full"})}, METADATA)
    assert json.loads(full["cvs197"])["anosys.code_ref"] == "app/orders.py:12"


def test_extra_allowed_columns():
    out = finalize_app_record({"cvs78": "triage_agent", "llm_input": "x"}, METADATA, ["cvs78"])
    assert out == {"cvs78": "triage_agent", "cvs198": "metadata;app"}


def test_full_and_off():
    full = finalize_app_record(SPAN, FULL)
    assert full["llm_input"] == "my secret prompt" and full["cvs198"] == "full;app"
    assert "consent" not in full
    assert finalize_app_record(SPAN, OFF) is None
    assert prepare_app_record(SPAN, OFF) is None


def test_app_label_never_claims_policy_acceptance():
    for level in (FULL, METADATA):
        assert app_consent_value(level).endswith(";app")


def test_prepare_encrypts_after_filtering(monkeypatch):
    monkeypatch.setenv("ANOSYS_ENCRYPTION_KEY", "pass")
    monkeypatch.setenv("ANOSYS_ENCRYPTION_SALT", "ws")
    out = prepare_app_record(SPAN, FULL)
    assert out["llm_input"].startswith("enc2:") and out["cvs198"] == "full;app"


def test_strip_content_drops_objects_and_none():
    assert strip_content({"a": None, "b": {"x": 1}, "c": 1}) == {"c": 1}


def test_prompt_fingerprints_use_the_workspace_keys_when_encryption_is_on(monkeypatch):
    from anosys_sdk_core.capture import content_fingerprint
    call = {"llm_model": "m", "gen_ai_input_messages": [{"content": "hi", "role": "user"}],
            "gen_ai_system_instructions": "Be brief."}
    monkeypatch.delenv("ANOSYS_ENCRYPTION_KEY", raising=False)
    plain = content_fingerprint(call)
    assert plain["anosys.prompt_hash"] == "4e79873118cd9be7a1f0308b9cd77295"  # sha256, no key
    monkeypatch.setenv("ANOSYS_ENCRYPTION_KEY", "test-passphrase")
    monkeypatch.setenv("ANOSYS_ENCRYPTION_SALT", "ws-salt")
    keyed = content_fingerprint(call)
    # HMAC-SHA256 with a key from the passphrase and salt; the JavaScript SDK gives the same values
    assert keyed["anosys.prompt_hash"] == "98e3cbcc3e4d355e7adde7afb4f6a12d"
    assert keyed["anosys.system_hash"] == "d1b089010029a37cd525596c37894c2c"
    assert keyed["anosys.input_chars"] == plain["anosys.input_chars"]
    assert content_fingerprint(call) == keyed  # repeats still match within the workspace
    monkeypatch.setenv("ANOSYS_ENCRYPTION_SALT", "other-workspace")
    assert content_fingerprint(call)["anosys.prompt_hash"] not in (keyed["anosys.prompt_hash"], plain["anosys.prompt_hash"])
