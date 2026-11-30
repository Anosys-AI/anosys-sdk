"""Provider / model-family / source-tag resolution for OpenAI-compatible endpoints.

One mocked span per vendor and model family. The case table is shared with the JS test
(packages/js/openai/test/provider_cases.json) so both SDKs must agree.
"""

import json
from pathlib import Path

import pytest

from anosys_sdk_openai.hooks import extract_span_info

CASES = json.loads((Path(__file__).parent / "provider_cases.json").read_text(encoding="utf-8"))


def _span(case):
    attributes = {
        "gen_ai.system": "openai",
        "gen_ai.request.model": case["model"],
        "gen_ai.usage.input_tokens": 11,
        "gen_ai.usage.output_tokens": 7,
    }
    if case["host"]:
        attributes["server.address"] = case["host"]
    return {
        "name": "ChatCompletion",
        "context": {"trace_id": "0x1", "span_id": "0x2"},
        "start_time": "2026-11-10T00:00:00Z",
        "end_time": "2026-11-10T00:00:01Z",
        "attributes": attributes,
    }


@pytest.mark.parametrize("case", CASES, ids=[c["id"] for c in CASES])
def test_provider_system_and_source_tag(case):
    data = extract_span_info(_span(case))
    assert data["gen_ai_provider_name"] == case["provider"]
    assert data["gen_ai_system"] == case["system"]
    expected_tag = "openAI_Python_Telemetry" if case["tag"] == "DEFAULT" else case["tag"]
    assert data["cvs200"] == expected_tag
    if case.get("expect_host"):
        assert data["cvs14"] == case["expect_host"]
    assert data["gen_ai_usage_total_tokens"] == 18


def test_total_tokens_derived_from_input_and_output():
    span = _span({"model": "gpt-4o", "host": "api.openai.com"})
    data = extract_span_info(span)
    assert data["gen_ai_usage_total_tokens"] == 18


def test_bool_and_dict_token_values_are_ignored():
    span = _span({"model": "gpt-4o", "host": "api.openai.com"})
    span["attributes"]["gen_ai.usage.input_tokens"] = True
    span["attributes"]["gen_ai.usage.output_tokens"] = {"value": 3}
    data = extract_span_info(span)
    assert data.get("gen_ai_usage_input_tokens") is None
    assert data.get("gen_ai_usage_output_tokens") is None
