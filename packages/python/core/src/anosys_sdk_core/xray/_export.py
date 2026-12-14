"""What xRay sends, and how: the span processor, the exporter and the client instrumentors."""

import contextvars
import logging
import os
import re
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

from opentelemetry import propagate, trace
from opentelemetry.propagators.textmap import TextMapPropagator, default_getter, default_setter
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SpanExporter, SpanExportResult
from opentelemetry.trace import SpanKind, StatusCode

from anosys_sdk_core.capture import (
    CHECKPOINT_KEY, STRUCTURAL_COLUMN, current_app_level, is_skipped, owns_span, prepare_app_record, skip_span,
    structural_value,
)
from anosys_sdk_core.config import resolve_api_key
from anosys_sdk_core.privacy import app_switch
from anosys_sdk_core.session import propagates
from anosys_sdk_core.transport import send_records
from anosys_sdk_core.util.suppress import suppressed
from anosys_sdk_core.xray._names import CLIENT_INSTRUMENTORS, PROPAGATING, build_record

logger = logging.getLogger("anosys_sdk_core.xray")

TRACER_NAME = "anosys.xray"
CONTRIB = "opentelemetry.instrumentation."
QUEUE_SIZE = 2048
BATCH_SIZE = 512
TIMEOUT = 4  # seconds for one request to AnoSys (always on the background thread)
EXIT_SECONDS = 3  # at most this long to send what is queued when the process ends

_CLIENT_SCOPES = frozenset(name.replace("-", "_") for name in CLIENT_INSTRUMENTORS) | {"grpc", "boto3sqs"}

# The only attributes of other libraries' spans that are sent: never URLs, queries, SQL, keys or headers
SAFE_ATTRIBUTES = frozenset({
    "http.method", "http.request.method", "http.status_code", "http.response.status_code", "http.route",
    "server.address", "server.port", "net.peer.name", "net.peer.port", "network.protocol.version",
    "db.system", "db.system.name", "db.name", "db.namespace", "db.operation", "db.operation.name",
    "db.sql.table", "db.collection.name", "db.mongodb.collection", "messaging.system", "messaging.operation",
    "messaging.destination.name", "rpc.system", "rpc.service", "rpc.method", "rpc.grpc.status_code", "error.type",
})
# Of those, the ones that name things of the app: left out in masked sharing
NAMING_ATTRIBUTES = frozenset({
    "http.route", "db.name", "db.namespace", "db.sql.table", "db.collection.name", "db.mongodb.collection",
    "messaging.destination.name", "rpc.service", "rpc.method",
})
# The resource keys that are sent: what the service is and where it runs, never addresses
SAFE_RESOURCE = ("service.", "telemetry.sdk.", "deployment.environment", "cloud.", "k8s.", "faas.")
SAFE_HOST = frozenset({"host.name", "host.id", "host.arch", "host.type"})  # not host.ip or host.mac
# In masked sharing, where the service runs is kept only as coarse facts: no host, pod, namespace,
# account, resource or function names
INFRASTRUCTURE = ("cloud.", "k8s.", "faas.", "host.")
MASKED_INFRASTRUCTURE = frozenset({"cloud.provider", "cloud.platform", "cloud.region", "host.arch", "host.type"})


def is_safe_resource(key: str, masked: bool = False) -> bool:
    if not (key.startswith(SAFE_RESOURCE) or key in SAFE_HOST):
        return False
    return not masked or not key.startswith(INFRASTRUCTURE) or key in MASKED_INFRASTRUCTURE

_instance: Tuple[int, str] = (0, "")


def instance_id() -> str:
    """A random id for this process, new after a fork, so a pre-forking server's workers count apart."""
    global _instance
    pid = os.getpid()
    if _instance[0] != pid:
        _instance = (pid, uuid.uuid4().hex)
    return _instance[1]

_SERVER_SCOPE = re.compile(
    re.escape(CONTRIB) + r"(asgi|wsgi|fastapi|starlette|flask|django|falcon|pyramid|tornado|aiohttp_server)\b")

# Spans of AI libraries: the provider loggers send them
_AI_SCOPE = re.compile(r"openai|anthropic|claude|traceai|openinference|gen_?ai|langchain|llama", re.IGNORECASE)
_AI_KEYS = ("gen_ai.system", "gen_ai.provider.name", "gen_ai.operation.name", "llm.system", "fi.span.kind",
            "openinference.span.kind")


_KIND_KEYS = ("gen_ai.span.kind", "fi.span.kind", "openinference.span.kind")
_HTTP_SCOPE = re.compile(re.escape(CONTRIB) + r"(requests|httpx2?|urllib3?|aiohttp_client)\b")


def scope_of(span: Any) -> str:
    scope = getattr(span, "instrumentation_scope", None)
    return getattr(scope, "name", "") or ""


def is_ai(span: Any) -> bool:
    attributes = getattr(span, "attributes", None) or {}
    return bool(_AI_SCOPE.search(scope_of(span))) or any(attributes.get(k) for k in _AI_KEYS)


def is_ai_call(span: Any) -> bool:
    """One call to a model, as opposed to an agent or a tool."""
    attributes = getattr(span, "attributes", None) or {}
    kind = next((attributes[k] for k in _KIND_KEYS if attributes.get(k)), None)
    if kind:
        return str(kind).upper() in ("LLM", "EMBEDDING")
    return attributes.get("gen_ai.operation.name") in ("chat", "text_completion", "generate_content", "embeddings")


def failed(span: Any) -> bool:
    attributes = span.attributes or {}
    status = attributes.get("http.response.status_code") or attributes.get("http.status_code") or 0
    return span.status.status_code == StatusCode.ERROR or bool(attributes.get("error.type")) or int(status) >= 400


def is_sent(span: Any) -> bool:
    """Whether xRay (or a provider logger) sends this span: its children may name it as their parent."""
    scope = scope_of(span)
    if scope == TRACER_NAME or (span.attributes or {}).get(CHECKPOINT_KEY) or is_ai(span):
        return True
    library = scope[len(CONTRIB):].split(".", 1)[0] if scope.startswith(CONTRIB) else ""
    if library not in _CLIENT_SCOPES and not (_SERVER_SCOPE.match(scope) and span.kind == SpanKind.SERVER):
        return False  # the app's own spans for another tool, and noise such as one span per response chunk
    # a client call outside any request or step is background polling, not work to show
    return span.parent is not None or span.kind in (SpanKind.SERVER, SpanKind.CONSUMER)


class XrayExporter(SpanExporter):
    """Sends steps, requests and client calls in batches. Runs on the batch processor's thread."""

    def __init__(self, resource: Dict[str, Any]):
        self._resource = resource
        self._waiting: List[Dict[str, Any]] = []
        self._url = ""
        self._retry_at = 0.0
        self._wait = 30.0
        self._deadline: Optional[float] = None

    def export(self, spans: Any) -> SpanExportResult:
        try:  # an empty context: nothing of the request that woke this thread leaks into records
            contextvars.Context().run(self._export, spans)
        except Exception as e:
            logger.debug("xRay export failed (%s)", type(e).__name__)
        return SpanExportResult.SUCCESS

    def _export(self, spans: Any) -> None:
        level = current_app_level()[0]
        for span in spans:
            try:
                record = self._record(span, level)
            except Exception as e:  # one odd span must not lose the batch
                logger.debug("xRay skipped a span (%s)", type(e).__name__)
                continue
            if record:
                self._waiting.append(record)
        del self._waiting[:-QUEUE_SIZE]
        self._send()

    def _send(self) -> None:
        if app_switch():
            self._waiting.clear()
        now = time.monotonic()
        if not self._waiting or now < self._retry_at or (self._deadline and now >= self._deadline):
            return
        timeout = min(TIMEOUT, max(0.5, self._deadline - now)) if self._deadline else TIMEOUT
        with suppressed():
            if not self._url:
                self._url = resolve_api_key(timeout=timeout)
            records, self._waiting = self._waiting, []
            retry, pause = records, None
            if self._url:
                _, retry, pause = send_records(self._url, records, timeout=timeout, deadline=self._deadline)
        self._waiting = retry
        if retry or pause:  # ingestion is down, or refuses the key: ask less and less often
            self._retry_at = time.monotonic() + self._wait
            self._wait = min(self._wait * 2, 3600)
        else:
            self._wait = 30.0

    def _record(self, span: Any, level: str) -> Optional[Dict[str, Any]]:
        scope, attributes = scope_of(span), dict(span.attributes or {})
        own, masked = scope == TRACER_NAME, self._resource.get("anosys.sharing_mode", "").lower() == "masked"
        if not own and not attributes.get(CHECKPOINT_KEY):
            if is_ai(span) or not is_sent(span) or is_skipped(span.context.span_id):
                return None
            url = attributes.get("url.full") or attributes.get("http.url")
            attributes = {k: v for k, v in attributes.items() if k in SAFE_ATTRIBUTES or k.startswith("anosys.")}
            if url and span.kind == SpanKind.CLIENT and not attributes.get("server.address"):
                attributes["server.address"] = urlsplit(str(url)).hostname or ""  # the host, never the rest
            if masked:
                attributes = {k: v for k, v in attributes.items() if k not in NAMING_ATTRIBUTES}
            name = self._library_name(span, attributes, masked)
        elif owns_span(span, own, self):
            name = span.name or ""
        else:
            return None
        resource = {k: v for k, v in dict(span.resource.attributes).items() if is_safe_resource(k, masked)}
        resource.update(self._resource)
        # ours even when the provider has one: a provider made before a fork gives every worker the same id
        resource["service.instance.id"] = instance_id()
        record = build_record(
            name, span.context.trace_id, span.context.span_id, span.parent.span_id if span.parent else None,
            span.start_time, span.end_time, attributes, resource, span.status.status_code.name, span.kind.name,
        )
        structural = structural_value({"attributes": attributes, "otel_resource": resource})
        if structural:
            record[STRUCTURAL_COLUMN] = structural
        return prepare_app_record(record, level)

    @staticmethod
    def _library_name(span: Any, attributes: Dict[str, Any], masked: bool) -> str:
        if span.kind == SpanKind.SERVER:  # the span's own name can hold a real path
            verb = attributes.get("http.request.method") or attributes.get("http.method") or "request"
            return f"{verb} {attributes.get('http.route') or ''}".strip()
        name = (span.name or "").split("?", 1)[0]
        if masked:  # "SELECT shop" -> "SELECT"
            name = (re.match(r"[A-Za-z]+", name) or ["call"])[0]
        return name

    def closing(self) -> None:
        """The process is ending: one last, short attempt."""
        self._deadline = time.monotonic() + EXIT_SECONDS

    def shutdown(self) -> None:
        pass

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return True


class XrayProcessor(BatchSpanProcessor):
    """Batches spans in a bounded queue and adds the app's identity to spans that lack it."""

    def __init__(self, exporter: XrayExporter, identity: Dict[str, Any]):
        super().__init__(exporter, max_queue_size=QUEUE_SIZE, schedule_delay_millis=2000,
                         max_export_batch_size=BATCH_SIZE)
        self._xray = exporter
        self._identity = identity
        self._model_requests: Dict[int, Optional[int]] = {}  # open HTTP spans inside an AI call -> their parent

    def on_start(self, span: Any, parent_context: Any = None) -> None:
        try:
            self._start(span, parent_context)
        except Exception:
            pass
        super().on_start(span, parent_context)

    def _start(self, span: Any, parent_context: Any) -> None:
        scope, parent_id = scope_of(span), span.parent.span_id if span.parent else None
        outer = trace.get_current_span(parent_context)
        if _SERVER_SCOPE.match(scope) and scope_of(outer) == TRACER_NAME:
            skip_span(span.context.span_id, parent_id)  # the app's server instrumentation, inside our request span
            return
        if app_switch() or not is_sent(span):
            skip_span(span.context.span_id, parent_id)
            return
        if _HTTP_SCOPE.match(scope) and (is_ai_call(outer) or parent_id in self._model_requests):
            self._model_requests[span.context.span_id] = parent_id
        if scope == TRACER_NAME:
            owns_span(span, True, self._xray)  # claimed now, so no provider logger sends it as an AI call
            if span.kind == SpanKind.SERVER and getattr(outer, "kind", None) == SpanKind.SERVER:
                # the app's server instrumentation, around our request span: ours stands for both
                skip_span(outer.context.span_id, outer.parent.span_id if outer.parent else None)
        if scope == TRACER_NAME or is_ai(span) or (span.attributes or {}).get(CHECKPOINT_KEY):
            known = span.resource.attributes
            for key, value in self._identity.items():
                if not known.get(key) or str(known[key]).startswith("unknown_service"):
                    if not (span.attributes or {}).get(key):
                        span.set_attribute(key, value)

    def on_end(self, span: Any) -> None:
        try:
            span_id = span.context.span_id
            if span_id in self._model_requests:
                parent_id = self._model_requests.pop(span_id)
                if not failed(span):  # the AI call itself is recorded; a failure may be a retry it hides
                    skip_span(span_id, parent_id)
                    return
            super().on_end(span)
        except Exception:
            pass


class QuietPropagator(TextMapPropagator):
    """The app's propagator, except that calls made inside a span get no headers: they look as they did without xRay."""

    def __init__(self, inner: TextMapPropagator):
        self._inner = inner

    def inject(self, carrier: Any, context: Any = None, setter: Any = default_setter) -> None:
        span = trace.get_current_span(context).get_span_context()
        if span.is_remote or not span.is_valid:  # the app passes a context on by itself
            self._inner.inject(carrier, context, setter)

    def extract(self, carrier: Any, context: Any = None, getter: Any = default_getter) -> Any:
        return self._inner.extract(carrier, context, getter)

    @property
    def fields(self) -> Any:
        return self._inner.fields


def _keep_quiet(already_on: bool) -> bool:
    """Keep headers off outgoing calls. False when the app chose its own propagation, which stays as it is."""
    current = propagate.get_global_textmap()
    if already_on or os.environ.get("OTEL_PROPAGATORS") or set(current.fields) != {"traceparent", "tracestate", "baggage"}:
        return False
    propagate.set_global_textmap(QuietPropagator(current))
    return True


def enable_instrumentors(provider: Any, ours: bool) -> List[str]:
    """
    Turn on the standard client instrumentors that are installed and not on yet. ``ours``: AnoSys
    created the provider. Otherwise those that add headers stay off, unless propagation was asked for.
    """
    try:
        from importlib.metadata import entry_points

        from opentelemetry.instrumentation.dependencies import get_dependency_conflicts
    except ImportError:
        return []
    found = []
    for entry in entry_points(group="opentelemetry_instrumentor"):
        if entry.name not in CLIENT_INSTRUMENTORS:
            continue
        try:
            found.append((entry.name, entry.load()()))
        except Exception as e:
            logger.debug("xRay left the %s instrumentor off (%s)", entry.name, type(e).__name__)
    on_already = any(i.is_instrumented_by_opentelemetry for name, i in found if name in PROPAGATING)
    headers = propagates()
    # an AnoSys logger's provider was there before: the app's own instrumentors already send headers
    quiet = not headers and ours and _keep_quiet(on_already and hasattr(provider, "_anosys_created"))
    on = []
    for name, instrumentor in found:
        try:
            if instrumentor.is_instrumented_by_opentelemetry:
                continue
            if name in PROPAGATING and not (headers or quiet):
                logger.info("xRay left %s to the app's own OpenTelemetry setup", name)
                continue
            if get_dependency_conflicts(instrumentor.instrumentation_dependencies()):
                continue  # the library itself is not installed
            options = {"propagator": propagate.get_global_textmap()} if quiet and name == "botocore" else {}
            instrumentor.instrument(tracer_provider=provider, **options)
            on.append(name)
        except Exception as e:
            logger.debug("xRay left the %s instrumentor off (%s)", name, type(e).__name__)
    return on
