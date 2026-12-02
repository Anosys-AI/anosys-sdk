"""Tests for anosys_sdk_anthropic.instrumentor lifecycle and error paths."""

import json
from types import SimpleNamespace

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SpanExportResult

from anosys_sdk_core.privacy import FULL, METADATA, OFF
from anosys_sdk_anthropic import instrumentor


def test_is_anthropic_span_filters_explicit_non_anthropic_providers():
    openai_span = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name="custom.app"),
        attributes={"gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai"},
    )
    assert instrumentor._is_anthropic_span(openai_span) is False

    traceai_span = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name="traceai_openai"),
        attributes={"gen_ai.operation.name": "chat"},
    )
    assert instrumentor._is_anthropic_span(traceai_span) is False


def test_http_exporter_privacy_errors_and_shutdown(monkeypatch):
    posted = []
    monkeypatch.setattr(instrumentor, "send_app_record", lambda url, data: posted.append((url, data)))
    monkeypatch.setattr(instrumentor, "_log_api_url", "https://example.invalid/ingest")

    def _span(scope="com.anthropic.sdk.python", attrs=None):
        span_attrs = attrs if attrs is not None else {
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": "anthropic",
        }
        return SimpleNamespace(
            instrumentation_scope=SimpleNamespace(name=scope),
            attributes=span_attrs,
            to_json=lambda indent=None: json.dumps({
                "name": "anthropic.messages.create",
                "attributes": {
                    **span_attrs,
                    "gen_ai.usage.input_tokens": 5,
                    "gen_ai.usage.output_tokens": 3,
                },
                "status": {"status_code": "OK"},
                "events": [],
                "resource": {"attributes": {"service.name": "svc"}},
            }),
        )

    # Non-owned span skipped
    exp = instrumentor.AnosysHttpExporter(get_user_context=lambda: (_ for _ in ()).throw(RuntimeError("ctx err")))
    monkeypatch.setattr(instrumentor, "_capture_level", FULL)
    assert exp.export([_span("other.framework", attrs={}), _span()]) == SpanExportResult.SUCCESS
    assert len(posted) == 1

    # OFF skips send
    monkeypatch.setattr(instrumentor, "_capture_level", OFF)
    posted.clear()
    exp.export([_span()])
    assert posted == []

    # Invalid span JSON handled cleanly
    monkeypatch.setattr(instrumentor, "_capture_level", FULL)
    bad = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name="com.anthropic.sdk.python"),
        to_json=lambda indent=None: "{bad",
    )
    assert exp.export([bad]) == SpanExportResult.SUCCESS
    exp.shutdown()


def test_setup_tracing_and_logger_lifecycle(monkeypatch):
    added = []
    fake_provider = TracerProvider()
    monkeypatch.setattr(fake_provider, "add_span_processor", lambda proc: added.append(proc))
    monkeypatch.setattr(instrumentor.trace, "get_tracer_provider", lambda: fake_provider)

    instrumentor.setup_tracing("https://example.invalid/ingest", use_batch_processor=True)
    # the exporter's processor, then the web-session processor
    assert len(added) == 2
    assert type(added[1]).__name__ == "AnosysSessionSpanProcessor"

    # Warn if options called before TracerProvider is set
    monkeypatch.setattr(instrumentor.trace, "get_tracer_provider", lambda: object())
    opts = instrumentor.get_anthropic_open_telemetry_options()
    assert "tracer_provider" not in opts

    # OFF logger skips resolve_api_key
    calls = []
    monkeypatch.setattr(instrumentor, "resolve_api_key", lambda: calls.append("resolve") or "https://example.invalid/ingest")
    off_logger = instrumentor.AnosysAnthropicLogger(capture_content="off")
    assert off_logger.capture_level == OFF
    assert calls == []

    # Active metadata logger
    monkeypatch.delenv(instrumentor.CONTENT_MODE_ENV, raising=False)
    monkeypatch.setattr(instrumentor, "_tracing_initialized", False)
    monkeypatch.setattr(instrumentor, "setup_api", lambda url: None)
    monkeypatch.setattr(instrumentor, "setup_tracing", lambda *a, **kw: calls.append("setup"))

    meta_logger = instrumentor.AnosysAnthropicLogger(capture_content=False, use_batch_processor=True)
    assert meta_logger.capture_level == METADATA
    assert "resolve" in calls and "setup" in calls

    # Active full sets CONTENT_MODE_ENV when unset
    monkeypatch.setattr(instrumentor, "_tracing_initialized", False)
    full_logger = instrumentor.AnosysAnthropicLogger(capture_content=True)
    assert full_logger.capture_level == FULL
    assert instrumentor.os.environ.get(instrumentor.CONTENT_MODE_ENV) == "content"
