"""Ids, labels and records shared by live tracing and the app map."""

import hashlib
import hmac
import json
import re
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Dict, Optional

from anosys_sdk_core.models import BASE_KEY_MAPPING
from anosys_sdk_core.util.batching import reassign

# Layer of a step (the prefix of its id) and the type a step has when none is given
LAYER_TYPES = {
    "ui": "ui_action", "api": "endpoint", "fn": "function",
    "agent": "agent", "data": "db", "ext": "external_api",
}
NODE_TYPES = frozenset({
    "ui_action", "endpoint", "function", "workflow_cluster", "agent", "llm_call", "tool_call", "decision",
    "parallel_fork", "parallel_join", "retry_wrapper", "external_api", "db", "cache", "queue", "storage", "terminal",
})
EDGE_TYPES = frozenset({
    "invokes", "awaits", "spawns_parallel", "spawns_async", "joins", "reads", "writes", "retries", "falls_back_to", "on_error",
    "conditional", "delegates", "selects_tool", "navigates",
})
# Client libraries whose standard instrumentor is turned on when it is installed
CLIENT_INSTRUMENTORS = frozenset({
    "requests", "httpx", "httpx2", "urllib", "urllib3", "aiohttp-client", "grpc_client", "threading",
    "sqlalchemy", "psycopg", "psycopg2", "asyncpg", "aiopg", "pymysql", "mysql", "mysqlclient",
    "redis", "pymongo", "pymemcache", "cassandra", "elasticsearch", "celery", "kafka", "confluent_kafka",
    "pika", "aio-pika", "boto", "botocore", "boto3",
})

MAX_ID = 128
SOURCE = "xRay_Python_Telemetry"

_LABEL = re.compile(r"^(?:[a-z][a-z0-9_-]{0,31}|[A-Z][A-Z0-9_]{0,31})\Z")


def clean_id(value: Any) -> str:
    """``value`` as a step or workflow id: letters, digits and ``_ . : -`` only."""
    return re.sub(r"[^A-Za-z0-9_.:-]+", "_", str(value)).strip("_")[:MAX_ID] or "fn.unnamed"


def layer_of(node_id: str) -> str:
    prefix = node_id.split(".", 1)[0]
    return prefix if prefix in LAYER_TYPES else "fn"


def mask(real_id: str, key: str, workflow: bool = False) -> str:
    """The alias sent for ``real_id`` in masked sharing: ``agent.1f0c2a9b7d``. Same in every AnoSys SDK."""
    digest = hmac.new(key.encode("utf-8"), real_id.encode("utf-8"), hashlib.sha256).hexdigest()[:10]
    return f"{'wf' if workflow else layer_of(real_id)}.{digest}"


def step_attributes(node_id: str, type: Any = None, edge: Any = None, workflow: Any = None) -> Dict[str, Any]:
    """The attributes that place a step in the app graph. Unknown types fall back to the layer's."""
    layer = layer_of(node_id)
    attributes = {
        "anosys.node_id": node_id,
        "anosys.layer": layer,
        "anosys.node_type": type if isinstance(type, str) and type in NODE_TYPES else LAYER_TYPES[layer],
        "anosys.edge_type": edge if isinstance(edge, str) and edge in EDGE_TYPES else "invokes",
    }
    if workflow:
        attributes["anosys.workflow_id"] = clean_id(workflow)
    return attributes


_TYPE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,99}\Z")


def clean_type(error: Any) -> Optional[str]:
    """
    The class name of an error (or of an error class), or a type name given as text such as
    ``"EmbedTimeout"``, or None; never a message (text that is not a plain name is left out).
    """
    if isinstance(error, str):
        name: Any = error
    else:
        kind = error if isinstance(error, type) else type(error) if isinstance(error, BaseException) else None
        name = getattr(kind, "__name__", None)
    return name if isinstance(name, str) and _TYPE.match(name) else None


def outcome_label(value: Any) -> str:
    """A decision's outcome as a short code-level label; anything that could be data is "other"."""
    if isinstance(value, Enum):
        value = value.value if isinstance(value.value, str) else value.name
    if value is None:
        return "none"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str) and _LABEL.match(value) and sum(c.isdigit() for c in value) <= 3:
        return value
    return "other"


# The client libraries whose instrumentor adds headers to outgoing calls (or attributes to messages)
PROPAGATING = frozenset({
    "requests", "httpx", "httpx2", "urllib", "urllib3", "aiohttp-client", "grpc_client", "celery", "kafka",
    "confluent_kafka", "pika", "aio-pika", "botocore", "boto3",
})


def _segment(part: str) -> str:
    """One part of a route template: ``{order_id:int}``, ``<int:order_id>`` and ``:order_id(\\d+)`` are ``order_id``."""
    part = re.sub(r":(\w+)\([^)]*\)", r"\1", part)
    part = re.sub(r"\{([^}:]+)[^}]*\}", r"\1", part)
    part = re.sub(r"<(?:[^>:]*:)?([^>]+)>", r"\1", part)
    part = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", part)  # orderId is order_id
    return re.sub(r"[^a-z0-9]+", "_", part.lower()).strip("_")


def route_id(method: Any, template: Optional[str]) -> str:
    """
    ``POST /orders/{order_id}/items`` -> ``api.orders.post_order_id_items``. A leading ``api``, ``v1``...
    joins the next part that has a name: ``GET /api/v1/orders/{id}`` -> ``api.api_v1_orders.get_id``.
    """
    verb = _segment(str(method or "get")) or "get"
    if template is None:
        return f"api.unmatched.{verb}"
    found = [(_segment(s), s[0] in ":{<") for s in str(template).split("/") if _segment(s)]
    parts = [part for part, _ in found]
    n = 1
    while n < len(found) and re.match(r"(?:api|v\d+)\Z", parts[n - 1]) and not (found[n - 1][1] or found[n][1]):
        n += 1
    return "_".join([f"api.{'_'.join(parts[:n]) or 'root'}.{verb}", *parts[n:]])[:MAX_ID]


def iso(ns: int) -> str:
    return datetime.fromtimestamp(ns / 1e9, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def build_record(
    name: str, trace_id: int, span_id: int, parent_id: Optional[int], start_ns: int, end_ns: int,
    attributes: Dict[str, Any], resource: Dict[str, Any], status: str = "OK", kind: str = "INTERNAL",
) -> Dict[str, Any]:
    """One span as an AnoSys record (the same columns every AnoSys exporter writes)."""
    data = {
        "otel_record_type": "AnoSys Trace",
        "otel_observed_timestamp": iso(end_ns),
        "name": name[:MAX_ID],
        "trace_id": f"0x{trace_id:032x}",
        "span_id": f"0x{span_id:016x}",
        "parent_id": f"0x{parent_id:016x}" if parent_id else None,
        "start_time": iso(start_ns),
        "end_time": iso(end_ns),
        "cvn1": start_ns // 1_000_000,
        "cvn2": end_ns // 1_000_000,
        "otel_duration_ms": (end_ns - start_ns) / 1e6,
        "kind": kind,
        "status_code": status,
        "server.address": attributes.get("server.address") or attributes.get("net.peer.name"),
        "error.type": attributes.get("error.type"),
        "service.name": resource.get("service.name") or "unknown_service",
        "attributes": json.dumps(attributes, default=str),
        "otel_resource": json.dumps(resource, default=str),
        "from_source": SOURCE,
    }
    data = {k: v for k, v in data.items() if v is not None}
    mapping = {k: BASE_KEY_MAPPING[k] for k in data if k in BASE_KEY_MAPPING}
    data["custom_mapping"] = "{}"  # replaced by the mapping itself in reassign
    mapping["custom_mapping"] = BASE_KEY_MAPPING["custom_mapping"]
    return reassign(data, mapping)


_FAILED_STATUS = frozenset({"fail", "failed", "failure", "error", "errored"})
_CLASS = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,63}$")


def reported_failure(value: Any) -> Optional[Dict[str, Any]]:
    """
    A result that says it failed without raising: a plain dict with ``ok: False``,
    ``success: False`` or a ``status`` of fail/failed/failure/error. Returns the attributes to
    add (a class name only, from ``error.code``/``error.class``/``error.name`` or ``code``), or None.
    """
    try:
        if type(value) is not dict:
            return None
        status = value.get("status")
        status = status.lower() if isinstance(status, str) else ""
        if value.get("ok") is not False and value.get("success") is not False and status not in _FAILED_STATUS:
            return None
        error = value.get("error") if isinstance(value.get("error"), dict) else {}
        named = next((v for v in (error.get("code"), error.get("class"), error.get("name"), value.get("code"))
                      if isinstance(v, str) and _CLASS.match(v)), None)
        code = next((v for v in (error.get("code"), value.get("code")) if isinstance(v, str) and _CLASS.match(v)), None)
        return {"error.type": named or "ReportedFailure", "error.code": code, "anosys.reported_failure": True}
    except Exception:
        return None


def error_code(error: Any) -> Optional[str]:
    """The error's own short code (``error.code``, e.g. ECONNRESET, revision_conflict), or None; never a message."""
    try:
        code = getattr(error, "code", None)
        return code if isinstance(code, str) and _CLASS.match(code) else None
    except Exception:
        return None
