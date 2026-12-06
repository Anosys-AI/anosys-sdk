"""
Unified capture control for the application SDKs (OpenAI, OpenAI Agents,
Anthropic, Claude Agent SDK, decorators).

One level, resolved in one place, decides what every application integration
sends; the SDK-specific flags (``capture_content``, ``capture_inputs`` ...)
remain as explicit overrides.

Levels are the same as the hooks' (``off`` / ``metadata`` / ``full``) but the
default and the source of consent differ:

- The coding-agent hooks observe a person's whole machine, so they default to
  ``metadata`` and need the person's acceptance of the policy for ``full``
  (see ``privacy.effective_level``). Their records say ``full;<policy version>``.
- An application SDK is code a developer adds to their own application, so the
  developer chooses. It defaults to ``full`` and does not read the per-user
  consent file (which does not exist in servers and containers). Its records
  say ``<level>;app`` so they never claim a policy acceptance.

Precedence for application SDKs (strongest first):

    1. ANOSYS_DISABLE=1, ANOSYS_ENABLED=false -> off, also while the app runs
    2. project ``.anosys`` file             -> ceiling: can only lower the result
    3. explicit argument (constructor flag)
    4. ANOSYS_COLLECTION_LEVEL
    5. default                              -> full

At ``metadata`` only numbers, booleans and an allowlist of descriptive string
columns are sent (ids, names, models, status). Every other string, list or
object (prompts, completions, messages, tool arguments and results, raw spans,
attribute blobs, dynamically mapped attributes) is dropped. Allowlist, never
a denylist: a new attribute stays out until it is listed here.
"""

import json
import logging
import os
import threading
from collections import OrderedDict
from typing import Any, Dict, Iterable, Optional, Tuple, Union

from anosys_sdk_core.privacy import (
    CONSENT_COLUMN, FULL, LEVELS, METADATA, OFF, _project_level, _rank_lower, app_switch,
)

logger = logging.getLogger(__name__)

APP_SOURCE = "app"

# Column names (after key mapping) that may carry a string at ``metadata``.
APP_METADATA_STRING_COLUMNS = frozenset({
    # identity, timing and structure
    "timestamp", "otel_observed_timestamp", "otel_record_type", "otel_schema_url",
    "otel_name", "otel_trace_id", "otel_span_id", "otel_trace_flags",
    "otel_parent_span_id", "otel_start_time", "otel_end_time", "otel_kind",
    "otel_status_code",
    # provider, model and operation
    "gen_ai_system", "gen_ai_provider_name", "gen_ai_operation_name",
    "gen_ai_request_model", "gen_ai_response_model", "gen_ai_response_id",
    "gen_ai_response_finish_reasons", "gen_ai_output_type",
    "gen_ai_agent_id", "gen_ai_agent_name", "gen_ai_conversation_id",
    "gen_ai_data_source_id", "llm_model", "llm_token_count",
    "cvs10",   # error.type / error_type (a class name, not the message)
    "cvs14",   # server.address
    "cvs16",   # llm_model_name
    "cvs17",   # service.name
    "cvs19",   # gen_ai.span.kind
    # source and privacy tags
    CONSENT_COLUMN, "cvs200",
    # structural ids (anosys.app_id, anosys.app_session, ...): see structural_value
    "cvs197",
})

# Structural attributes: ids and labels that place a span in the customer's app (which app,
# which web session, which node of the App Graph). Never content, so they are kept at every
# level in their own column; the attribute blob (cvs18) and otel_resource are content and
# are dropped at ``metadata``.
STRUCTURAL_COLUMN = "cvs197"
STRUCTURAL_KEYS = (
    "anosys.app_id",
    "anosys.app_session",
    "anosys.node_id",
    "anosys.workflow_id",
    "anosys.layer",
    "anosys.node_type",
    "anosys.edge_type",
    "anosys.parallel_group",
    "anosys.discovery_run_id",
    "anosys.discovery_seq",
    "anosys.mode",
    "anosys.env",
    "service.version",
    "service.instance.id",
)
_STRUCTURAL_MAX = 128


def _as_dict(value: Any) -> Dict[str, Any]:
    if isinstance(value, dict):
        return value
    if isinstance(value, str) and value[:1] == "{":
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, dict) else {}
        except ValueError:
            return {}
    return {}


def _lookup(attrs: Dict[str, Any], key: str) -> Any:
    """``key`` as a flat dotted key, or as a nested path (integrations nest dotted keys)."""
    if key in attrs:
        return attrs[key]
    node: Any = attrs
    for part in key.split("."):
        if not isinstance(node, dict) or part not in node:
            return None
        node = node[part]
    return node


def structural_value(record: Dict[str, Any]) -> Optional[str]:
    """
    The compact JSON of the structural attributes found on a record (span attributes in
    cvs18 / ``attributes``, then the resource), plus the request's web session when the
    span itself lacks it. None when there are none.
    """
    sources = [
        _as_dict(record.get("cvs18") if "cvs18" in record else record.get("attributes")),
        _as_dict(record.get("otel_resource")),
    ]
    found: Dict[str, str] = {}
    for key in STRUCTURAL_KEYS:
        for attrs in sources:
            value = _lookup(attrs, key)
            if isinstance(value, (str, int, float)) and not isinstance(value, bool) and str(value).strip():
                found[key] = str(value).strip()[:_STRUCTURAL_MAX]
                break
    if "anosys.app_session" not in found:
        try:
            from anosys_sdk_core.session import current_session

            sid = current_session()
        except Exception:
            sid = None
        if sid:
            found["anosys.app_session"] = sid
    return json.dumps(found, separators=(",", ":"), sort_keys=True) if found else None

_EXPLICIT = Union[None, bool, str]


def _normalize(level: _EXPLICIT) -> Optional[str]:
    if level is None:
        return None
    if isinstance(level, bool):
        return FULL if level else METADATA
    value = str(level).strip().lower()
    return value if value in LEVELS else None


def resolve_app_level(explicit: _EXPLICIT = None, cwd: Optional[str] = None) -> Tuple[str, str]:
    """
    The level an application SDK collects at, and where it came from.

    ``explicit`` is a level name, or a boolean content flag (True = full,
    False = metadata), or None to inherit.
    """
    switch = app_switch()
    if switch:
        return OFF, switch

    level, source = None, None
    for candidate, name in (
        (_normalize(explicit), "argument"),
        (_normalize(os.environ.get("ANOSYS_COLLECTION_LEVEL")), "ANOSYS_COLLECTION_LEVEL"),
    ):
        if candidate:
            level, source = candidate, name
            break
    if level is None:
        level, source = FULL, "default"

    project = _project_level(cwd)
    if project and _rank_lower(project, level):
        level, source = project, ".anosys"
    return level, source


def app_consent_value(level: str) -> str:
    """The value written to cvs198 by application SDKs, e.g. ``metadata;app``."""
    return f"{level};{APP_SOURCE}"


def strip_content(record: Dict[str, Any], allowed: Iterable[str] = APP_METADATA_STRING_COLUMNS) -> Dict[str, Any]:
    """Keep numbers, booleans and allow-listed string columns; drop everything else."""
    allowed = allowed if isinstance(allowed, (set, frozenset)) else set(allowed)
    result: Dict[str, Any] = {}
    for key, value in record.items():
        if value is None:
            continue
        if isinstance(value, bool) or isinstance(value, (int, float)):
            result[key] = value
        elif key in allowed and isinstance(value, (str, list)):
            result[key] = value
    return result


# Spans nobody sends (another tool's span around our work) -> their parent. A record whose
# parent is one of them joins the nearest span that is sent, so traces keep their shape.
_PARENT_COLUMN = "otel_parent_span_id"
_unsent: "OrderedDict[str, Optional[str]]" = OrderedDict()
_unsent_lock = threading.Lock()


def skip_span(span_id: int, parent_id: Optional[int]) -> None:
    """Note a span that is not sent; its children will join ``parent_id``."""
    with _unsent_lock:
        _unsent[f"0x{span_id:016x}"] = f"0x{parent_id:016x}" if parent_id else None
        while len(_unsent) > _CLAIM_LIMIT:
            _unsent.popitem(last=False)


def is_skipped(span_id: int) -> bool:
    return f"0x{span_id:016x}" in _unsent


def _join_sent_parent(record: Dict[str, Any]) -> Dict[str, Any]:
    parent = record.get(_PARENT_COLUMN)
    if not _unsent or parent not in _unsent:
        return record
    with _unsent_lock:
        for _ in range(100):
            if parent not in _unsent:
                break
            parent = _unsent[parent]
    record = {k: v for k, v in record.items() if k != _PARENT_COLUMN}
    if parent:
        record[_PARENT_COLUMN] = parent
    return record


def finalize_app_record(record: Dict[str, Any], level: str, extra_allowed: Iterable[str] = ()) -> Optional[Dict[str, Any]]:
    """
    Apply ``level`` to one outgoing application record (before encryption).

    Returns None at ``off`` (send nothing), a content-free copy at
    ``metadata``, the record itself at ``full``; cvs198 always says which.
    ``extra_allowed`` adds an integration's own descriptive string columns.
    """
    if level == OFF or app_switch():  # the caller's level may date from when the app started
        return None
    record = _join_sent_parent(record)
    structural = None if record.get(STRUCTURAL_COLUMN) else structural_value(record)
    if structural:
        record = {**record, STRUCTURAL_COLUMN: structural}
    if level == METADATA:
        allowed = APP_METADATA_STRING_COLUMNS | frozenset(extra_allowed)
        result = strip_content(record, allowed)
    else:
        result = dict(record)
    result.pop("consent", None)
    result[CONSENT_COLUMN] = app_consent_value(level)
    return result


_LEVEL_CACHE: Dict[Tuple[Optional[str], str, str], Tuple[str, str]] = {}


def current_app_level(cwd: Optional[str] = None) -> Tuple[str, str]:
    """``resolve_app_level()`` for code without an explicit setting, cached per environment and folder."""
    folder = cwd or os.getcwd()
    key = (app_switch(), os.environ.get("ANOSYS_COLLECTION_LEVEL", ""), folder)
    if key not in _LEVEL_CACHE:
        _LEVEL_CACHE[key] = resolve_app_level(cwd=folder)
    return _LEVEL_CACHE[key]


def prepare_app_record(record: Dict[str, Any], level: str, extra_allowed: Iterable[str] = ()) -> Optional[Dict[str, Any]]:
    """``finalize_app_record`` then secret scrubbing and encryption: the last step before posting an app record."""
    from anosys_sdk_core.encryption import encrypt_payload
    from anosys_sdk_core.redaction import scrub_secrets

    result = finalize_app_record(record, level, extra_allowed)
    if result is None:
        return None
    keep = APP_METADATA_STRING_COLUMNS | frozenset(extra_allowed)
    if level == FULL:
        result = {k: (v if k in keep else scrub_secrets(v)) for k, v in result.items()}
    # content = every column outside the metadata allowlist (descriptive, cvs*, dynamic)
    return encrypt_payload(result, keep)


USER_CONTEXT_COLUMN = "cvs5"


def user_context_value(ctx: Any) -> Optional[str]:
    """
    The cvs5 value for a developer-supplied user context ({session_id, token}),
    shared by every application exporter. cvs5 is content: dropped at
    ``metadata`` and encrypted at ``full`` when a key is set.
    """
    if not ctx:
        return None
    get = (lambda k, d=None: ctx.get(k, d)) if isinstance(ctx, dict) else (lambda k, d=None: getattr(ctx, k, d))
    return json.dumps({"session_id": get("session_id", "unknown_session"), "token": get("token")})


def accepts_span(span: Any, scope_prefixes: Iterable[str], systems: Iterable[str]) -> bool:
    """
    Whether an exporter owns ``span``: it comes from one of the integration's
    instrumentation scopes, or it is a GenAI span the application made for that
    provider (``gen_ai.system`` / ``llm.system``). Every other span on a shared
    tracer provider (HTTP, database, other vendors) is left alone.
    """
    scope = getattr(span, "instrumentation_scope", None) or getattr(span, "instrumentation_info", None)
    name = (getattr(scope, "name", "") or "") if scope else ""
    if any(name.startswith(p) for p in scope_prefixes):
        return True
    attrs = getattr(span, "attributes", None) or {}
    system = str(attrs.get("gen_ai.system") or attrs.get("llm.system") or attrs.get("gen_ai.provider.name") or "").lower()
    return system in set(systems)


# The attribute that marks a span the app's developer created for Anosys (an App Graph
# checkpoint). Only the app sets it; ``anosys.app_session`` is stamped on every span of a
# request and must never select a span.
CHECKPOINT_KEY = "anosys.node_id"
_CLAIM_LIMIT = 10_000
_claims: "OrderedDict[Tuple[int, int], int]" = OrderedDict()
_claims_lock = threading.Lock()


def is_checkpoint(span: Any) -> bool:
    """A developer's App Graph checkpoint that no provider's integration owns."""
    attrs = getattr(span, "attributes", None) or {}
    if not attrs.get(CHECKPOINT_KEY):
        return False
    return not (attrs.get("gen_ai.system") or attrs.get("llm.system") or attrs.get("gen_ai.provider.name"))


def owns_span(span: Any, native: bool, owner: Any) -> bool:
    """
    Whether exporter ``owner`` sends ``span``. ``native`` is the integration's own rule.

    Checkpoints belong to the app, not to a provider, so any exporter may send them; with
    several AnoSys loggers on one tracer provider the first to see a checkpoint claims it,
    so it is sent exactly once.
    """
    try:
        if not is_checkpoint(span):
            return native
        context = span.get_span_context()
        key = (context.trace_id, context.span_id)
    except Exception:
        return native  # a malformed span must not stop the rest of the batch
    with _claims_lock:
        holder = _claims.setdefault(key, id(owner))
        while len(_claims) > _CLAIM_LIMIT:
            _claims.popitem(last=False)
    return holder == id(owner)
