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

import hashlib
import hmac
import json
import logging
import os
import re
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
    # xRay 2.4: counts and class names only
    "anosys.swallowed_count",
    "anosys.swallowed_type",
    "anosys.reported_failure",
    "anosys.ended_by",
    "anosys.handoff_out",
    "anosys.handoff_in",
    # xRay 2.5: verdicts on results, labels and keyed hashes only
    "anosys.verdict",
    "anosys.verdict_reason",
    "anosys.result_ref",
    "anosys.feedback_for",
    "anosys.feedback",
    "anosys.feedback_reason",
    # xRay 2.5: an error's own short code (ECONNRESET, revision_conflict), never its message
    "error.code",
    "anosys.size",
    "anosys.iterations",
    "anosys.fault_test",
    "anosys.security_role",
    "anosys.budget_ms",
    "anosys.complexity",
    # the app map and decisions: the map already applies the sharing mode, and these are
    # checked against it again below (signature, match_keys, code_ref)
    "anosys.condition",
    "anosys.signature",
    "anosys.code_ref",
    "anosys.match_keys",
    "anosys.outcome",
    # status and task: a number and short names, never content
    "http.response.status_code",
    "http.status_code",
    "gen_ai.prompt.name",
    "gen_ai.request.parameters.text.format.name",
    "gen_ai.request.parameters.response_format.json_schema.name",
    # xRay 2.4: which thread or task ran a step
    "thread.id",
    "anosys.task",
)
# Also in the structural column, from content_fingerprint: anosys.prompt_hash,
# anosys.system_hash and anosys.input_chars (hashes and a length, never the text).
_STRUCTURAL_MAX = 128
# Map fields the app map cuts to a longer length itself; every other key is cut to 128.
_STRUCTURAL_LONG = {"anosys.condition": 200, "anosys.signature": 300, "anosys.code_ref": 300, "anosys.match_keys": 512}
# Map fields that depend on the sharing mode of the record: sent only when it allows them.
_SHARING_GATED = {
    "anosys.signature": ("full", "structure"),
    "anosys.match_keys": ("full", "structure"),
    "anosys.code_ref": ("full",),
}
# Values that must be a short code-level name (OpenAI requires ^[a-zA-Z0-9_-]{1,64}$ for
# schema names) or an HTTP status; anything else could be data and is left out.
_NAME = re.compile(r"^[A-Za-z0-9_.:-]{1,64}\Z")
_STATUS = re.compile(r"^[0-9]{3}\Z")
_STRUCTURAL_RULES = {
    "gen_ai.prompt.name": lambda v: bool(_NAME.match(v)),
    "gen_ai.request.parameters.text.format.name": lambda v: bool(_NAME.match(v)),
    "gen_ai.request.parameters.response_format.json_schema.name": lambda v: bool(_NAME.match(v)),
    "http.response.status_code": lambda v: bool(_STATUS.match(v)) and 100 <= int(v) <= 599,
    "http.status_code": lambda v: bool(_STATUS.match(v)) and 100 <= int(v) <= 599,
    "error.code": lambda v: bool(re.match(r"^[A-Za-z][A-Za-z0-9_.-]{0,63}\Z", v)),
}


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
    """
    ``key`` as a flat dotted key, or as a nested path (integrations nest dotted keys), where
    any part of the path may also be a flat key or a JSON object kept as a string.
    """
    if key in attrs:
        return attrs[key]
    parts = key.split(".")
    for i in range(len(parts) - 1, 0, -1):
        head = ".".join(parts[:i])
        if head in attrs:
            child = _as_dict(attrs[head])
            found = _lookup(child, ".".join(parts[i:])) if child else None
            if found is not None:
                return found
    return None


def _scalar(value: Any) -> Optional[str]:
    """A string, number or boolean as the text stored in the structural column."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if isinstance(value, (str, int, float)):
        return str(value).strip() or None
    return None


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
    modes = [_lookup(attrs, "anosys.sharing_mode") for attrs in sources]
    sharing = next((mode.lower() for mode in modes if isinstance(mode, str)), None)
    found: Dict[str, str] = {}
    for key in STRUCTURAL_KEYS:
        if key in _SHARING_GATED and sharing not in _SHARING_GATED[key]:
            continue
        for attrs in sources:
            value = _scalar(_lookup(attrs, key))
            if value is not None:
                rule = _STRUCTURAL_RULES.get(key)
                if rule is None or rule(value):
                    found[key] = value[: _STRUCTURAL_LONG.get(key, _STRUCTURAL_MAX)]
                break
    if "anosys.app_session" not in found:
        try:
            from anosys_sdk_core.session import current_session

            sid = current_session()
        except Exception:
            sid = None
        if sid:
            found["anosys.app_session"] = sid
    return _structural_json(found) if found else None


def _structural_json(found: Dict[str, Any]) -> str:
    return json.dumps(found, separators=(",", ":"), sort_keys=True, ensure_ascii=False)


# Content columns (after key mapping) a fingerprint is taken of: the prompt (messages first,
# then the flat text) and the system instructions. Only on model calls (a model column is
# set): elsewhere llm_input holds function arguments, short values whose hash could be guessed.
_MODEL_COLUMNS = ("gen_ai_request_model", "gen_ai_response_model", "llm_model")
_PROMPT_COLUMNS = ("gen_ai_input_messages", "llm_input")
_SYSTEM_COLUMNS = ("gen_ai_system_instructions",)


def _integral(value: Any) -> Any:
    """Whole floats as ints, so a value prints the same in Python and JavaScript (1.0 -> 1)."""
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, dict):
        return {k: _integral(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_integral(v) for v in value]
    return value


def _canonical(value: Any) -> Optional[str]:
    """Content as one canonical string: JSON with sorted keys and no spaces, or the text itself."""
    if isinstance(value, str):
        text = value.strip()
        if text[:1] in ("{", "["):
            try:
                value = json.loads(text)
            except ValueError:
                return text or None
        else:
            return text or None
    if value is None or value == [] or value == {}:
        return None
    return json.dumps(_integral(value), separators=(",", ":"), sort_keys=True, ensure_ascii=False)


_FINGERPRINT_LABEL = b"anosys-fingerprint-v1"


def fingerprint_key() -> Optional[bytes]:
    """
    The key for prompt fingerprints when field encryption is on (ANOSYS_ENCRYPTION_KEY), from the
    same passphrase and workspace salt as the encryption keys; None when it is off. With a key the
    fingerprints are HMAC-SHA256, so only holders of the workspace keys can test a guessed prompt.
    """
    from anosys_sdk_core.encryption import derive_keys, get_encryption_key

    passphrase = get_encryption_key()
    if not passphrase:
        return None
    return hmac.new(derive_keys(passphrase)[0], _FINGERPRINT_LABEL, hashlib.sha256).digest()


def _digest(text: str, key: Optional[bytes] = None) -> str:
    data = text.encode("utf-8", "replace")
    if key:
        return hmac.new(key, data, hashlib.sha256).hexdigest()[:32]
    return hashlib.sha256(data).hexdigest()[:32]


def content_fingerprint(record: Dict[str, Any]) -> Dict[str, Any]:
    """
    One-way fingerprints of a model call's prompt, for every level including ``metadata``:
    ``anosys.prompt_hash`` (SHA-256 of the canonical prompt, first 32 hex; HMAC-SHA256 with the
    workspace keys when field encryption is on, see ``fingerprint_key``), ``anosys.input_chars``
    (its length in characters) and ``anosys.system_hash`` (the same for the system
    instructions). They tell a repeated prompt from a new one and show prompt size; the text
    itself is never sent with them. Same values in every AnoSys SDK.
    """
    out: Dict[str, Any] = {}
    if not any(isinstance(record.get(k), str) and record[k].strip() for k in _MODEL_COLUMNS):
        return out
    key = fingerprint_key()
    prompt = next((c for c in (_canonical(record.get(k)) for k in _PROMPT_COLUMNS) if c), None)
    if prompt:
        out["anosys.prompt_hash"] = _digest(prompt, key)
        out["anosys.input_chars"] = str(len(prompt))
    system = next((c for c in (_canonical(record.get(k)) for k in _SYSTEM_COLUMNS) if c), None)
    if system:
        out["anosys.system_hash"] = _digest(system, key)
    return out


def _with_fingerprint(record: Dict[str, Any]) -> Dict[str, Any]:
    """The record with its prompt fingerprints added to the structural column."""
    try:
        fingerprint = content_fingerprint(record)
    except Exception:  # an odd value must not cost the record
        return record
    if not fingerprint:
        return record
    current = _as_dict(record.get(STRUCTURAL_COLUMN))
    return {**record, STRUCTURAL_COLUMN: _structural_json({**current, **fingerprint})}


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
    record = _with_fingerprint(record)  # before the text is dropped at metadata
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
