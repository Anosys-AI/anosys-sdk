"""App Graph checkpoints (anosys.node_id) are sent, once, whatever loggers are installed."""

import json

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor, SpanExporter, SpanExportResult
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from anosys_sdk_core.capture import owns_span


def _span(**attributes):
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    provider.get_tracer("shop").start_span("create order", attributes=attributes).end()
    return exporter.get_finished_spans()[0]


def test_a_checkpoint_is_claimed_by_one_exporter_and_stays_with_it():
    span, first, second = _span(**{"anosys.node_id": "api.orders.create"}), object(), object()
    assert owns_span(span, False, first) is True
    assert owns_span(span, False, second) is False
    assert owns_span(span, True, second) is False  # even if its own rule would take it
    assert owns_span(span, False, first) is True


def test_other_spans_follow_the_integration_rule():
    # a session alone never selects a span: every HTTP and database span of a request has one
    for span in (_span(**{"anosys.app_session": "093a21d9-f8cc"}), _span(), _span(**{"anosys.node_id": "llm.x", "gen_ai.system": "openai"})):
        assert owns_span(span, False, object()) is False
        assert owns_span(span, True, object()) is True


def test_a_malformed_span_falls_back_to_the_integration_rule():
    class Broken:
        @property
        def attributes(self):
            raise ValueError("broken")

    assert owns_span(Broken(), False, object()) is False
    assert owns_span(Broken(), True, object()) is True


EXPORTERS = ["anosys_sdk_openai.instrumentor", "anosys_sdk_openai_agents.processor", "anosys_sdk_anthropic.instrumentor", "anosys_sdk_claude_agents.instrumentor"]


@pytest.mark.parametrize("module", EXPORTERS)
def test_every_exporter_sends_checkpoints_with_their_ids(module, monkeypatch):
    mod = pytest.importorskip(module)
    sent = []
    monkeypatch.setattr(mod, "_log_api_url", "https://example.invalid/ingest", raising=False)
    monkeypatch.setattr(mod, "send_app_record", lambda *a, **k: sent.append(next(x for x in a if isinstance(x, dict))) or True)
    mod.AnosysHttpExporter().export([_span(**{"anosys.node_id": "api.orders.create", "anosys.layer": "api"}), _span(**{"db.system": "postgres"})])
    assert len(sent) == 1
    assert json.loads(sent[0]["cvs197"])["anosys.node_id"] == "api.orders.create"
    assert sent[0]["otel_name"] == "create order"


def test_two_loggers_on_one_provider_send_a_checkpoint_once():
    sent = []

    class Exporter(SpanExporter):
        def export(self, spans):
            sent.extend(s for s in spans if owns_span(s, False, self))
            return SpanExportResult.SUCCESS

    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(Exporter()))
    provider.add_span_processor(SimpleSpanProcessor(Exporter()))
    provider.get_tracer("shop").start_span("x", attributes={"anosys.node_id": "fn.a"}).end()
    assert len(sent) == 1
