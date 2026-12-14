"""Start-up, kill switch and spans. Every function here is safe to call from application code."""

import atexit
import logging
import os
import secrets
import threading
from typing import Any, Dict, Optional

from anosys_sdk_core.privacy import app_switch
from anosys_sdk_core.transport import is_dry_run
from anosys_sdk_core.xray._names import mask

logger = logging.getLogger("anosys_sdk_core.xray")

_ENVS = {"production": "prod", "development": "dev", "stage": "staging"}
# Where hosting platforms put the deployed version, after the explicit one
_VERSION_VARS = ("ANOSYS_SERVICE_VERSION", "GIT_SHA", "GIT_COMMIT", "SOURCE_VERSION", "HEROKU_SLUG_COMMIT",
                 "RENDER_GIT_COMMIT", "RAILWAY_GIT_COMMIT_SHA", "VERCEL_GIT_COMMIT_SHA", "K_REVISION")

_lock = threading.RLock()
_tracer: Any = None
_processor: Any = None
_mask_key: Optional[str] = None  # set in masked sharing: real ids are replaced by aliases
_app_id: Optional[str] = None  # the app id given to init (or ANOSYS_APP_ID): the key of handoff and result hashes
_told: "set[str]" = set()


def switched_off() -> bool:
    """ANOSYS_ENABLED=false, ANOSYS_DISABLE=1, or collection level off."""
    try:
        from anosys_sdk_core.capture import current_app_level

        return current_app_level()[0] == "off"
    except Exception:
        return False


def has_key() -> bool:
    return is_dry_run() or any(os.environ.get(name, "").strip() for name in ("ANOSYS_API_KEY", "ANOSYS_API_URL"))


def tell(message: str, level: int = logging.WARNING) -> None:
    """Log one line, once per process."""
    if message not in _told:
        _told.add(message)
        logger.log(level, message)


def service_version() -> Optional[str]:
    for name in _VERSION_VARS:
        value = os.environ.get(name, "").strip()
        if value:
            return value[:64]
    return None


def environment(env: Any = None) -> str:
    value = str(env or os.environ.get("ANOSYS_ENV") or "dev").strip().lower()
    return _ENVS.get(value, value)[:32]


def _resource(app_id: Any, service: Any, env: Any, sharing: Any, level: Any) -> Dict[str, str]:
    values = {
        "service.name": service or os.environ.get("OTEL_SERVICE_NAME"),
        "service.version": service_version(),
        "anosys.env": environment(env),
        "anosys.app_id": app_id or os.environ.get("ANOSYS_APP_ID"),
        "anosys.mode": "live",
        "anosys.instrumentation_level": level,
        "anosys.sharing_mode": sharing,
        "anosys.fault_test": "true" if fault_test() else None,
    }
    return {k: str(v)[:128] for k, v in values.items() if v}


def fault_test() -> bool:
    """ANOSYS_FAULT_TEST=1: failures in this run are forced on purpose; kept out of error rates and latency."""
    return os.environ.get("ANOSYS_FAULT_TEST", "").strip().lower() in ("1", "true", "yes", "on")


def lane() -> Dict[str, Any]:
    """The thread, and the asyncio task when there is one, that runs a step: parallel work in one trace."""
    out: Dict[str, Any] = {"thread.id": threading.get_native_id()}
    try:
        import asyncio

        task = asyncio.current_task()
        if task is not None:
            out["anosys.task"] = str(task.get_name())[:64]
    except RuntimeError:
        pass
    return out


def mask_key(app_id: Any) -> Optional[str]:
    return os.environ.get("ANOSYS_MASK_KEY", "").strip() or (str(app_id) if app_id else None)


def is_masked() -> bool:
    return _mask_key is not None


def shown(real_id: str, workflow: bool = False) -> str:
    """``real_id`` as it is sent: itself, or its alias in masked sharing."""
    return real_id if _mask_key is None else mask(real_id, _mask_key, workflow)


def start(app: Any, propagate: Any = None, **identity: Any) -> bool:
    if switched_off():
        tell("AnoSys xRay is switched off", logging.INFO)
        return False
    if not has_key():
        tell("AnoSys xRay is off: ANOSYS_API_KEY is not set", logging.INFO)
        return False
    with _lock:
        if _tracer is None and not _set_up(_resource(**identity), propagate):
            return False
    if app is not None:
        from anosys_sdk_core.xray._http import attach

        attach(app)
    return True


def _set_up(resource: Dict[str, str], propagate: Any) -> bool:
    global _tracer, _processor, _mask_key, _app_id
    try:
        from opentelemetry import trace
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import TracerProvider

        from anosys_sdk_core.session import install_session_processor, set_propagation
        from anosys_sdk_core.xray import _export
    except ImportError:
        tell("AnoSys xRay is off: run pip install 'anosys-sdk-core[xray]'")
        return False
    if "anosys.app_id" not in resource:
        tell("AnoSys xRay: no app_id given; spans are not tied to an app")
    _app_id = resource.get("anosys.app_id")
    if resource.get("anosys.sharing_mode", "").lower() == "masked":
        # with no key at all, ids change with every start but real ones still never leave
        _mask_key = mask_key(resource.get("anosys.app_id")) or secrets.token_hex(16)
    set_propagation(None if propagate is None else bool(propagate))
    provider = trace.get_tracer_provider()
    own = not hasattr(provider, "add_span_processor")
    ours = hasattr(provider, "_anosys_created")  # by an AnoSys logger
    if own:
        is_free = isinstance(provider, trace.ProxyTracerProvider)
        provider = TracerProvider(resource=Resource.create(resource), shutdown_on_exit=False)
        if is_free:  # another vendor's provider stays in place; ours is then used for steps only
            trace.set_tracer_provider(provider)
            ours = True
    exporter = _export.XrayExporter(resource)
    # the session first: its attribute is on the span before anything reads it
    install_session_processor(provider)
    _processor = _export.XrayProcessor(exporter, resource)
    provider.add_span_processor(_processor)
    _tracer = provider.get_tracer(_export.TRACER_NAME)
    atexit.register(_finish, exporter, provider if own else None)
    _export.enable_instrumentors(provider, ours)
    return True


def _finish(exporter: Any, own_provider: Any) -> None:
    try:
        exporter.closing()
        if own_provider is not None:
            own_provider.shutdown()  # also flushes the processors other AnoSys loggers added
        else:
            _processor.force_flush(3000)
    except Exception:
        pass


def flush(seconds: float = 5) -> bool:
    """Send what is queued now (short-lived scripts, serverless handlers). Never raises."""
    try:
        return _processor is None or bool(_processor.force_flush(int(seconds * 1000)))
    except Exception:
        return False


# ── spans ─────────────────────────────────────────────────────────────────────

class Scope:
    """
    One open span. ``enter`` and ``leave`` put it in and out of the current context, so a
    generator can hand control back to its caller without leaking its span to it.
    """

    __slots__ = ("span", "_context", "_token")

    def __init__(self, name: str, attributes: Dict[str, Any], server: bool = False, parent: Any = None,
                 links: Any = None):
        from opentelemetry import context, trace

        kind = trace.SpanKind.SERVER if server else trace.SpanKind.INTERNAL
        base = context.get_current() if parent is None else parent
        self._token: Any = None
        self.span = _tracer.start_span(name, context=base, attributes=attributes, kind=kind,
                                       links=[trace.Link(c) for c in links or ()],
                                       record_exception=False, set_status_on_exception=False)
        self._context = trace.set_span_in_context(self.span, base)

    def enter(self) -> None:
        try:
            from opentelemetry import context

            self._token = context.attach(self._context)
        except Exception:
            self._token = None

    def leave(self) -> None:
        token, self._token = self._token, None
        if token is None:
            return
        try:
            from opentelemetry import context

            self._context = context.get_current()  # what the code inside left open stays open for its next turn
            if hasattr(token, "var"):
                token.var.reset(token)  # like context.detach, without its log line when the context is gone
            else:
                context.detach(token)
        except Exception:
            pass

    def end(self, error: Optional[BaseException] = None, failed: bool = False, **attributes: Any) -> None:
        """Close the span. Only the class of ``error`` is kept, never its message."""
        try:
            from opentelemetry.trace import Status, StatusCode

            for key, value in attributes.items():
                if value is not None:
                    self.span.set_attribute(key, value)
            if isinstance(error, Exception):  # a cancelled task or a closed generator is not an error
                self.span.set_attribute("error.type", type(error).__name__)
                from anosys_sdk_core.xray._names import error_code

                code = error_code(error)
                if code:
                    self.span.set_attribute("error.code", code)
                failed = True
            elif not failed and (getattr(self.span, "attributes", None) or {}).get("anosys.verdict") == "bad":
                self.span.set_attribute("error.type", "BadOutcome")  # xray.outcome(ok=False)
                self.span.set_attribute("anosys.reported_failure", True)
                failed = True
            self.span.set_status(Status(StatusCode.ERROR if failed else StatusCode.OK))
            self.span.end()
        except Exception:
            pass


def open_scope(name: str, attributes: Dict[str, Any], server: bool = False, parent: Any = None,
               links: Any = None) -> Optional[Scope]:
    """
    A new span (not entered yet), or None when xRay is off or anything goes wrong. ``parent``: the
    context to start it in (the caller's trace, for a request), else the current one. ``links``:
    span contexts it is linked to (a caller that did not sample its trace).
    """
    if _tracer is None or app_switch():
        return None
    try:
        attributes = {**attributes, **lane()}
        if _mask_key is not None:
            name = shown(name)
            attributes = {**attributes, "anosys.node_id": name}
            if "anosys.workflow_id" in attributes:
                attributes["anosys.workflow_id"] = shown(attributes["anosys.workflow_id"], workflow=True)
        return Scope(name, attributes, server, parent, links)
    except Exception:
        return None
