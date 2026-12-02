"""Runtime instrumentation lifecycle tests for anosys-sdk-claude-agents."""

import asyncio
import json
import sys
from types import ModuleType, SimpleNamespace

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor, SpanExportResult
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from anosys_sdk_core.privacy import FULL, METADATA, OFF
from anosys_sdk_claude_agents import instrumentor
from anosys_sdk_claude_agents.mapping import CLAUDE_AGENTS_SCOPE


def test_trace_messages_without_tracer_and_with_errors(monkeypatch):
    async def simple_stream():
        yield {"type": "a"}
        yield {"type": "b"}

    monkeypatch.setattr(instrumentor, "_tracer", None)
    assert asyncio.run(_collect(instrumentor.trace_messages(simple_stream()))) == [
        {"type": "a"},
        {"type": "b"},
    ]

    exp = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exp))
    monkeypatch.setattr(instrumentor, "_tracer", provider.get_tracer(CLAUDE_AGENTS_SCOPE))

    closed = []

    class ExplodingStream:
        def __aiter__(self):
            return self

        async def __anext__(self):
            raise RuntimeError("stream boom")

        async def aclose(self):
            closed.append(True)

    with pytest.raises(RuntimeError, match="stream boom"):
        asyncio.run(_collect(instrumentor.trace_messages(ExplodingStream(), prompt="hi")))

    assert closed == [True]
    spans = exp.get_finished_spans()
    assert len(spans) == 1
    assert spans[0].status.status_code.name == "ERROR"


async def _collect(aiter):
    return [item async for item in aiter]


def test_instrument_and_uninstrument_with_fake_claude_sdk(monkeypatch):
    fake_sdk = ModuleType("claude_agent_sdk")
    fake_query_mod = ModuleType("claude_agent_sdk.query")

    async def orig_query(*, prompt, options=None):
        yield {"type": "result", "subtype": "success", "is_error": False, "num_turns": 1, "session_id": "s1"}

    class FakeClient:
        options = {"model": "claude-haiku-4-5"}

        async def query(self, prompt):
            return f"queued:{prompt}"

        async def receive_response(self):
            yield {"type": "result", "subtype": "success", "is_error": False, "num_turns": 1, "session_id": "s1"}

    fake_sdk.query = orig_query
    fake_query_mod.query = orig_query
    fake_sdk.ClaudeSDKClient = FakeClient

    monkeypatch.setattr(instrumentor, "_originals", {})
    monkeypatch.setitem(sys.modules, "claude_agent_sdk", fake_sdk)
    monkeypatch.setitem(sys.modules, "claude_agent_sdk.query", fake_query_mod)

    exp = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exp))
    monkeypatch.setattr(instrumentor, "_tracer", provider.get_tracer(CLAUDE_AGENTS_SCOPE))

    instrumentor._instrument()
    assert getattr(fake_sdk.query, "__anosys_wrapped__", False) is True
    assert fake_query_mod.query is fake_sdk.query

    client = FakeClient()
    assert asyncio.run(client.query("hello client")) == "queued:hello client"
    assert client._anosys_prompt == "hello client"
    msgs = asyncio.run(_collect(client.receive_response()))
    assert len(msgs) == 1
    assert any(s.name == "invoke_agent claude_agent" for s in exp.get_finished_spans())

    instrumentor.uninstrument()
    assert fake_sdk.query is orig_query
    assert fake_query_mod.query is orig_query


def test_setup_tracing_exporter_errors_and_logger_init(monkeypatch):
    monkeypatch.setattr(instrumentor, "_originals", {})
    monkeypatch.setitem(sys.modules, "claude_agent_sdk", None)  # ImportError path

    # OFF skips resolve_api_key and tracing init
    called = []
    monkeypatch.setattr(instrumentor, "resolve_api_key", lambda: called.append("resolve") or "https://example.invalid/ingest")
    off = instrumentor.AnosysClaudeAgentsLogger(capture_content="off")
    assert off.capture_level == OFF
    assert off.log_api_url == ""
    assert called == []

    # Active init with batch processor and existing TracerProvider
    added = []
    fake_provider = TracerProvider()
    monkeypatch.setattr(fake_provider, "add_span_processor", lambda proc: added.append(proc))
    monkeypatch.setattr(instrumentor.trace, "get_tracer_provider", lambda: fake_provider)
    monkeypatch.setattr(instrumentor, "_tracing_initialized", False)
    monkeypatch.setattr(instrumentor, "setup_api", lambda url: None)

    active = instrumentor.AnosysClaudeAgentsLogger(
        agent_name="custom_agent",
        capture_content=False,
        emit_llm_spans=True,
        use_batch_processor=True,
    )
    assert active.capture_level == METADATA
    # the exporter's processor, then the web-session processor
    assert len(added) == 2
    assert type(added[1]).__name__ == "AnosysSessionSpanProcessor"
    assert instrumentor._run_settings["agent_name"] == "custom_agent"

    # Exporter user context + error resilience + non-owned span skipping
    posted = []
    monkeypatch.setattr(instrumentor, "send_app_record", lambda url, data: posted.append(data))
    monkeypatch.setattr(instrumentor, "_log_api_url", "https://example.invalid/ingest")
    monkeypatch.setitem(instrumentor._run_settings, "level", FULL)

    exporter = instrumentor.AnosysHttpExporter(get_user_context=lambda: {"session_id": "s-2", "token": "tok"})
    good_span = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name=CLAUDE_AGENTS_SCOPE),
        to_json=lambda indent=None: json.dumps({
            "name": "invoke_agent custom_agent",
            "attributes": {"gen_ai.operation.name": "invoke_agent"},
            "status": {"status_code": "OK"},
            "events": [],
            "resource": {"attributes": {}},
        }),
    )
    bad_span = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name=CLAUDE_AGENTS_SCOPE),
        to_json=lambda indent=None: "{not-json",
    )
    other_span = SimpleNamespace(instrumentation_scope=SimpleNamespace(name="other.scope"))

    assert exporter.export([other_span, good_span, bad_span]) == SpanExportResult.SUCCESS
    exporter.shutdown()
    assert len(posted) == 1
    assert "cvs5" in posted[0]
