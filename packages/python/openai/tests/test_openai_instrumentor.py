"""Tests for anosys_sdk_openai.instrumentor and extra hooks edge cases."""

import json
from types import SimpleNamespace

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor, SpanExportResult
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from anosys_sdk_core.privacy import FULL, METADATA, OFF
from anosys_sdk_openai import instrumentor
from anosys_sdk_openai.hooks import extract_span_info


def test_http_exporter_filters_attaches_context_and_survives_errors(monkeypatch):
    sent = []
    monkeypatch.setattr(instrumentor, "send_app_record", lambda url, data: sent.append((url, data)))
    monkeypatch.setattr(instrumentor, "_log_api_url", "https://example.invalid/ingest")
    monkeypatch.setattr(instrumentor, "_capture_level", FULL)

    mem = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(mem))

    # Non-OpenAI scope span must be ignored
    with provider.get_tracer("fastapi.http").start_as_current_span("GET /health"):
        pass

    # Owned scope span must be exported with cvs5 user context
    with provider.get_tracer("traceai_openai").start_as_current_span("ChatCompletion") as span:
        span.set_attribute("gen_ai.request.model", "gpt-4o-mini")
        span.set_attribute("gen_ai.usage.input_tokens", 4)
        span.set_attribute("gen_ai.usage.output_tokens", 6)

    exporter = instrumentor.AnosysHttpExporter(get_user_context=lambda: {"session_id": "s-oai", "token": "t-oai"})
    assert exporter.export(mem.get_finished_spans()) == SpanExportResult.SUCCESS
    assert len(sent) == 1
    url, rec = sent[0]
    assert url == "https://example.invalid/ingest"
    assert "cvs5" in rec

    # OFF skips send
    monkeypatch.setattr(instrumentor, "_capture_level", OFF)
    sent.clear()
    broken = instrumentor.AnosysHttpExporter(get_user_context=lambda: (_ for _ in ()).throw(RuntimeError("ctx fail")))
    assert broken.export(mem.get_finished_spans()) == SpanExportResult.SUCCESS
    assert sent == []

    # Invalid span JSON is caught cleanly
    monkeypatch.setattr(instrumentor, "_capture_level", FULL)
    bad_span = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name="traceai_openai"),
        attributes={},
        to_json=lambda indent=None: "{bad",
    )
    assert broken.export([bad_span]) == SpanExportResult.SUCCESS
    broken.shutdown()


def test_setup_tracing_and_logger_init(monkeypatch):
    added = []
    calls = []

    class FakeOpenAIInstrumentor:
        _is_instrumented_by_opentelemetry = True

        def uninstrument(self):
            raise RuntimeError("uninst warn")

        def instrument(self, **kwargs):
            calls.append(kwargs)

    fake_provider = TracerProvider()
    monkeypatch.setattr(fake_provider, "add_span_processor", lambda proc: added.append(proc))
    monkeypatch.setattr(instrumentor.trace, "get_tracer_provider", lambda: fake_provider)
    monkeypatch.setattr(instrumentor, "OpenAIInstrumentor", lambda: FakeOpenAIInstrumentor())
    monkeypatch.setattr(instrumentor, "_capture_level", METADATA)

    instrumentor.setup_tracing("https://example.invalid/ingest", use_batch_processor=True)
    # the exporter's processor, then the web-session processor
    assert len(added) == 2
    assert type(added[1]).__name__ == "AnosysSessionSpanProcessor"
    assert calls and "config" in calls[0]

    # Logger OFF early return
    called = []
    monkeypatch.setattr(instrumentor, "resolve_api_key", lambda: called.append("resolve") or "https://example.invalid/ingest")
    off_logger = instrumentor.AnosysOpenAILogger(capture_content="off")
    assert off_logger.capture_level == OFF
    assert called == []

    # Active logger init
    monkeypatch.setattr(instrumentor, "_tracing_initialized", False)
    monkeypatch.setattr(instrumentor, "setup_api", lambda url: None)
    monkeypatch.setattr(instrumentor, "setup_tracing", lambda *a, **kw: called.append("setup"))
    active = instrumentor.AnosysOpenAILogger(capture_content=True)
    assert active.capture_level == FULL
    assert "resolve" in called and "setup" in called


def test_hooks_total_tokens_and_error_status():
    span = {
        "name": "ChatCompletion",
        "context": {"trace_id": "0x1", "span_id": "0x2"},
        "start_time": "2026-11-10T00:00:00Z",
        "end_time": "2026-11-10T00:00:01Z",
        "status": {"status_code": "ERROR", "description": "rate_limit"},
        "events": [{"name": "exception", "attributes": {"exception.type": "RateLimitError", "exception.message": "429"}}],
        "attributes": {
            "gen_ai.request.model": "anthropic/claude-haiku-4.5",
            "server.address": "openrouter.ai",
            "gen_ai.usage.input_tokens": 11,
            "gen_ai.usage.output_tokens": 7,
        },
    }
    out = extract_span_info(span)
    assert out["gen_ai_usage_total_tokens"] == 18
    assert out["otel_status_code"] == "ERROR"
    assert "rate_limit" in out["otel_status"]
    assert out["cvs200"] == "OpenRouterTelemetry"
