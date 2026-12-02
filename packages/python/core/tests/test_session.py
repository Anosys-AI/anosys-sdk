"""Session propagation: the web pixel's session id reaches every span of a request."""

import asyncio
import json

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from anosys_sdk_core.capture import STRUCTURAL_COLUMN, finalize_app_record, structural_value
from anosys_sdk_core.context import get_user_context, set_user_context
from anosys_sdk_core.session import (
    SESSION_KEY,
    AnosysSessionMiddleware,
    current_session,
    install_session_processor,
    parse_baggage,
    session_from_headers,
    session_scope,
)
from anosys_sdk_core.util.batching import RESERVED_SLOTS

SID = "093a21d9-f8cc-4ad9-a7c2-36671127136d"


def test_parse_baggage_reads_our_entry_and_validates_it():
    assert parse_baggage(f"anosys.app_session={SID}") == SID
    assert parse_baggage(f"tenant=acme, anosys.app_session={SID};prop=1") == SID
    assert parse_baggage("tenant=acme") is None
    assert parse_baggage("anosys.app_session=<script>") is None
    assert parse_baggage("anosys.app_session=short") is None
    assert session_from_headers(None, SID) == SID  # legacy X-Anosys-Session


def test_session_scope_sets_and_restores_context_and_user_context():
    set_user_context(None)
    assert current_session() is None
    with session_scope(SID) as sid:
        assert sid == SID
        assert current_session() == SID
        assert get_user_context() == {"session_id": SID}
    assert current_session() is None
    assert get_user_context() is None
    # an app's own session id in the user context is kept
    set_user_context({"session_id": "app-own-1"})
    with session_scope(SID):
        assert get_user_context() == {"session_id": "app-own-1"}
    set_user_context(None)
    with session_scope("not valid!"):
        assert current_session() is None


def _provider():
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    assert install_session_processor(provider) is True
    assert install_session_processor(provider) is False  # once per provider
    return provider, exporter


def test_span_processor_stamps_spans_started_in_a_session():
    provider, exporter = _provider()
    tracer = provider.get_tracer("test")
    with session_scope(SID):
        with tracer.start_as_current_span("job"):
            with tracer.start_as_current_span("llm"):
                pass
    with tracer.start_as_current_span("scheduled"):
        pass
    spans = {s.name: dict(s.attributes or {}) for s in exporter.get_finished_spans()}
    assert spans["job"][SESSION_KEY] == SID
    assert spans["llm"][SESSION_KEY] == SID
    assert SESSION_KEY not in spans["scheduled"]


def test_asgi_middleware_reads_the_baggage_header():
    provider, exporter = _provider()
    tracer = provider.get_tracer("test")
    seen = {}

    async def app(scope, receive, send):
        seen["session"] = current_session()
        with tracer.start_as_current_span("endpoint"):
            pass

    mw = AnosysSessionMiddleware(app)
    scope = {"type": "http", "headers": [(b"baggage", f"tenant=acme,anosys.app_session={SID}".encode())]}
    asyncio.run(mw(scope, None, None))
    assert seen["session"] == SID
    assert dict(exporter.get_finished_spans()[0].attributes)[SESSION_KEY] == SID
    # lifespan and requests without the header pass through untouched
    asyncio.run(mw({"type": "lifespan"}, None, None))
    asyncio.run(mw({"type": "http", "headers": []}, None, None))
    assert seen["session"] is None


def test_asgi_session_reaches_tasks_started_by_the_request():
    seen = {}

    async def background():
        seen["task"] = current_session()

    async def app(scope, receive, send):
        await asyncio.create_task(background())

    asyncio.run(AnosysSessionMiddleware(app)({"type": "http", "headers": [(b"baggage", f"anosys.app_session={SID}".encode())]}, None, None))
    assert seen["task"] == SID


def test_wsgi_and_django_middleware():
    seen = []

    def wsgi_app(environ, start_response):
        seen.append(current_session())
        return [b"ok"]

    assert AnosysSessionMiddleware(wsgi_app)({"HTTP_BAGGAGE": f"anosys.app_session={SID}"}, lambda *a: None) == [b"ok"]

    class Request:
        META = {"HTTP_X_ANOSYS_SESSION": SID}

    AnosysSessionMiddleware(lambda request: seen.append(current_session()) or "resp")(Request())
    assert seen == [SID, SID]
    assert current_session() is None


def test_structural_column_survives_metadata_level():
    record = {
        "cvs18": {"anosys": {"app_id": "app_1", "node_id": "api.orders.create"}, "input": {"value": "secret prompt"}},
        "otel_resource": json.dumps({"service.version": "1.4.0", "service.name": "shop"}),
        "otel_name": "create",
    }
    with session_scope(SID):
        meta = finalize_app_record(record, "metadata")
    assert "cvs18" not in meta and "otel_resource" not in meta  # content dropped
    assert json.loads(meta[STRUCTURAL_COLUMN]) == {
        "anosys.app_id": "app_1",
        "anosys.app_session": SID,
        "anosys.node_id": "api.orders.create",
        "service.version": "1.4.0",
    }
    full = finalize_app_record(record, "full")
    assert json.loads(full[STRUCTURAL_COLUMN])["anosys.app_id"] == "app_1"
    assert "anosys.app_session" not in json.loads(full[STRUCTURAL_COLUMN])  # no session outside the scope
    # flat dotted keys (OTLP style) work too; no structural attributes, no column
    assert json.loads(structural_value({"attributes": {"anosys.app_session": SID}})) == {"anosys.app_session": SID}
    assert structural_value({"cvs18": {"gen_ai": {"system": "openai"}}}) is None


def test_structural_column_is_never_a_dynamic_slot():
    assert STRUCTURAL_COLUMN in RESERVED_SLOTS


@pytest.fixture(autouse=True)
def _clean_user_context():
    set_user_context(None)
    yield
    set_user_context(None)
