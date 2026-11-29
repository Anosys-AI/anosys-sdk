"""Runtime and utility coverage tests for anosys-sdk-openai-agents."""

import json
from types import SimpleNamespace

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor, SpanExportResult
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from anosys_sdk_core.privacy import FULL, METADATA, OFF
from anosys_sdk_openai_agents import processor
from anosys_sdk_openai_agents.utils import clean_nulls, safe_serialize


# ──────────────────────────────────────────────────────────────────────────────
# utils.py
# ──────────────────────────────────────────────────────────────────────────────

class _WithDict:
    def dict(self):
        return {"k": "v", "nested": [1, None]}


class _WithExport:
    def export(self):
        return {"exported": True}


class _PlainObj:
    def __init__(self):
        self.alpha = 42


class _ExplodingDict:
    def dict(self):
        raise RuntimeError("boom")


def test_safe_serialize_variants():
    assert safe_serialize(None) is None
    assert safe_serialize("abc") == "abc"
    assert safe_serialize(7) == 7
    assert safe_serialize([1, {"a": True}]) == [1, {"a": True}]
    assert safe_serialize(_WithDict()) == {"k": "v", "nested": [1, None]}
    assert safe_serialize(_WithExport()) == {"exported": True}
    assert safe_serialize(_PlainObj()) == {"alpha": 42}
    assert "Unserializable: boom" in safe_serialize(_ExplodingDict())
    assert isinstance(safe_serialize({1, 2}), str)


def test_clean_nulls_removes_empty_containers_and_nones():
    data = {
        "keep": 0,
        "flag": False,
        "drop_none": None,
        "drop_empty_dict": {"nested_none": None},
        "drop_empty_list": [None, {}],
        "list": [1, None, {"x": None}, {"y": 2}],
    }
    assert clean_nulls(data) == {
        "keep": 0,
        "flag": False,
        "list": [1, {"y": 2}],
    }
    assert clean_nulls("leaf") == "leaf"


# ──────────────────────────────────────────────────────────────────────────────
# processor.py helpers & AnosysHttpExporter
# ──────────────────────────────────────────────────────────────────────────────

def test_drop_uncaptured_and_redact_content(monkeypatch):
    monkeypatch.setitem(processor._capture_flags, "inputs", False)
    monkeypatch.setitem(processor._capture_flags, "outputs", False)
    monkeypatch.setitem(processor._capture_flags, "parameters", True)

    record = {
        "llm_input": "secret prompt alice@example.com",
        "llm_output": "secret reply 555-123-4567",
        "llm_invocation_parameters": '{"temperature": 0}',
        "cvs199": '{"raw": 1}',
        "cvs69": "gpt-4o",
    }
    dropped = processor._drop_uncaptured(record)
    assert "llm_input" not in dropped
    assert "llm_output" not in dropped
    assert "cvs199" not in dropped
    assert dropped["llm_invocation_parameters"] == '{"temperature": 0}'
    assert dropped["cvs69"] == "gpt-4o"

    redacted = processor._redact_content({
        "llm_input": "email bob@example.com",
        "cvs69": "model-bob@example.com",
        "cvs62": "agent-alice@example.com",
    })
    assert "bob@example.com" not in redacted["llm_input"]
    assert redacted["cvs69"] == "model-bob@example.com"
    assert redacted["cvs62"] == "agent-alice@example.com"


def test_trace_config_handles_unsupported_pii_redaction(monkeypatch):
    def fake_config(**kwargs):
        if "pii_redaction" in kwargs:
            raise TypeError("unsupported")
        return kwargs

    monkeypatch.setattr(processor, "TraceConfig", fake_config)
    cfg = processor._trace_config(pii_redaction=True, hide_inputs=True)
    assert cfg == {"hide_inputs": True}


def test_http_exporter_filters_scopes_user_context_and_privacy(monkeypatch):
    sent = []
    monkeypatch.setattr(processor, "send_app_record", lambda url, data: sent.append((url, data)))
    monkeypatch.setattr(processor, "_log_api_url", "https://example.invalid/ingest")
    monkeypatch.setattr(processor, "_capture_level", FULL)
    monkeypatch.setitem(processor._pii, "enabled", True)

    mem = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(mem))

    # Non-owned span must be skipped
    other_tracer = provider.get_tracer("unrelated.scope")
    with other_tracer.start_as_current_span("other"):
        pass

    # Owned span should be exported
    agents_tracer = provider.get_tracer("openai.agents")
    with agents_tracer.start_as_current_span("agent_step") as span:
        span.set_attribute("gen_ai.system", "openai")
        span.set_attribute("gen_ai.request.model", "gpt-4o")
        span.set_attribute("input.value", "contact me at jane@example.com")

    exporter = processor.AnosysHttpExporter(get_user_context=lambda: {"session_id": "s-1", "token": "tok-1"})
    result = exporter.export(mem.get_finished_spans())
    assert result == SpanExportResult.SUCCESS
    assert len(sent) == 1
    url, record = sent[0]
    assert url == "https://example.invalid/ingest"
    assert "jane@example.com" not in record.get("llm_input", "")
    assert "cvs5" in record

    # Broken get_user_context and OFF level should not raise
    monkeypatch.setattr(processor, "_capture_level", OFF)
    sent.clear()
    broken_exporter = processor.AnosysHttpExporter(get_user_context=lambda: (_ for _ in ()).throw(RuntimeError("ctx fail")))
    broken_exporter.export(mem.get_finished_spans())
    assert sent == []

    # Broken span extraction must be swallowed cleanly
    monkeypatch.setattr(processor, "_capture_level", FULL)
    bad_span = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name="openai.agents"),
        attributes={},
    )
    assert broken_exporter.export([bad_span]) == SpanExportResult.SUCCESS
    broken_exporter.shutdown()


def test_setup_tracing_batch_and_existing_provider(monkeypatch):
    added = []
    instrument_calls = []

    class FakeInstrumentor:
        _is_instrumented_by_opentelemetry = True

        def uninstrument(self):
            instrument_calls.append("uninstrument")

        def instrument(self, **kwargs):
            instrument_calls.append(kwargs)

    fake_provider = TracerProvider()
    monkeypatch.setattr(fake_provider, "add_span_processor", lambda proc: added.append(proc))
    monkeypatch.setattr(processor.trace, "get_tracer_provider", lambda: fake_provider)
    monkeypatch.setattr(processor, "OpenAIAgentsInstrumentor", lambda: FakeInstrumentor())

    processor.setup_tracing("https://example.invalid/ingest", use_batch_processor=True)
    assert len(added) == 1
    assert "uninstrument" in instrument_calls


def test_logger_lifecycle_off_and_summary_callbacks(monkeypatch):
    # OFF level skips resolve_api_key and tracing setup
    called = []
    monkeypatch.setattr(processor, "resolve_api_key", lambda: called.append("resolve") or "https://example.invalid/ingest")
    off_logger = processor.AnosysOpenAIAgentsLogger(capture_content="off")
    assert off_logger.capture_level == OFF
    assert called == []

    # Active logger exercises on_trace_*, on_span_*, _log_summary, PII redaction, error path
    sent = []
    monkeypatch.setattr(processor, "_tracing_initialized", False)
    monkeypatch.setattr(processor, "setup_api", lambda url: None)
    monkeypatch.setattr(processor, "setup_tracing", lambda *a, **kw: None)
    monkeypatch.setattr(processor, "send_app_record", lambda url, data: sent.append(data))

    logger_inst = processor.AnosysOpenAIAgentsLogger(
        get_user_context=lambda: SimpleNamespace(session_id="sess-attr", token="tok-attr"),
        capture_inputs=True,
        capture_outputs=False,
        capture_parameters=False,
        pii_redaction=True,
    )
    assert logger_inst.capture_level == FULL

    trace_obj = SimpleNamespace(
        id="tr-1",
        object="trace",
        span_data={"type": "agent", "name": "Planner"},
    )
    span_obj = SimpleNamespace(
        id="sp-1",
        trace_id="tr-1",
        object="trace.span",
        span_data={
            "type": "generation",
            "input": "hello user@example.com",
            "output": "hidden output",
            "model": "gpt-4o",
        },
    )

    logger_inst.on_trace_start(trace_obj)
    logger_inst.on_trace_end(trace_obj)
    logger_inst.on_span_start(span_obj)
    logger_inst.on_span_end(span_obj)
    logger_inst.force_flush()
    logger_inst.shutdown()

    assert len(sent) == 4
    assert all("user@example.com" not in json.dumps(rec) for rec in sent)
    assert all("hidden output" not in rec for rec in sent)
    assert all(rec["cvs198"] == "full;app" for rec in sent)

    # _log_summary swallows serialization/mapping exceptions gracefully
    monkeypatch.setattr(processor, "span2json", lambda payload: (_ for _ in ()).throw(ValueError("bad span")))
    logger_inst._log_summary({"bad": True})

    # metadata via all three capture flags False
    monkeypatch.setattr(processor, "_tracing_initialized", True)
    meta_logger = processor.AnosysOpenAIAgentsLogger(
        capture_inputs=False,
        capture_outputs=False,
        capture_parameters=False,
    )
    assert meta_logger.capture_level == METADATA
