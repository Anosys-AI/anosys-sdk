"""
Session propagation: link a web session to the backend work it triggers.

The Anosys web pixel (1.0.5+) adds ``baggage: anosys.app_session=<sid>`` to the app's own
requests. This module carries that session id from the request to every span the request
produces, so web sessions join agent traces exactly:

- ``AnosysSessionMiddleware`` reads the header on each request (ASGI: FastAPI, Starlette;
  WSGI: Flask; Django) and puts the session in the request context. Apps that already run
  OpenTelemetry HTTP instrumentation get the baggage extracted by OTel itself; the middleware
  is still safe to add.
- ``AnosysSessionSpanProcessor`` sets the ``anosys.app_session`` attribute on every span
  started while a session is in context. Every Anosys logger registers it.
- Work started from a request inherits the session (asyncio tasks copy context; threads do
  once xRay is on with its extra, else use ``contextvars.copy_context().run``). Scheduled jobs have none, which is correct.

The session id is the pixel's random, rotating id: an identifier, never content. Values that
are not ``[A-Za-z0-9-]{8,64}`` are ignored.
"""

from __future__ import annotations

import contextlib
import contextvars
import os
import re
from typing import Any, Iterator, Optional

from anosys_sdk_core.context import get_user_context, set_user_context

SESSION_KEY = "anosys.app_session"
BAGGAGE_HEADER = "baggage"
LEGACY_HEADER = "x-anosys-session"
SESSION_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")

_session: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar("anosys_app_session", default=None)


def valid_session(value: Any) -> Optional[str]:
    """``value`` when it is a well-formed session id, else None."""
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value if SESSION_RE.match(value) else None


def parse_baggage(header: Optional[str]) -> Optional[str]:
    """The ``anosys.app_session`` entry of a W3C Baggage header, validated, or None."""
    if not header:
        return None
    for member in str(header).split(","):
        key, sep, rest = member.partition("=")
        if sep and key.strip() == SESSION_KEY:
            # drop baggage properties (";prop=...") and percent-encoding never used by the pixel
            return valid_session(rest.split(";", 1)[0])
    return None


def session_from_headers(baggage: Optional[str] = None, legacy: Optional[str] = None) -> Optional[str]:
    """The session carried by a request: the baggage entry first, then ``X-Anosys-Session``."""
    return parse_baggage(baggage) or valid_session(legacy)


_propagate: Optional[bool] = None


def set_propagation(on: Optional[bool]) -> None:
    """Whether outgoing calls may carry the session and trace ids. None: as ``ANOSYS_PROPAGATE`` says."""
    global _propagate
    _propagate = on


def propagates() -> bool:
    """Off unless asked for: outgoing calls look exactly as they do without AnoSys."""
    if _propagate is not None:
        return _propagate
    return os.environ.get("ANOSYS_PROPAGATE", "").strip().lower() in ("1", "true", "yes", "on")


def _session_context(sid: str) -> Any:
    """The current OTel context with the session in it, as baggage (sent to other services) only when asked for."""
    from opentelemetry import baggage, context

    current = context.set_value(SESSION_KEY, sid)
    if propagates():
        return baggage.set_baggage(SESSION_KEY, sid, current)
    return baggage.remove_baggage(SESSION_KEY, current)  # put there by OTel HTTP instrumentation


def _otel_baggage_session(context: Any = None) -> Optional[str]:
    try:
        from opentelemetry import baggage, context as otel_context  # optional dependency
    except ImportError:
        return None
    try:
        return valid_session(otel_context.get_value(SESSION_KEY, context)) or valid_session(baggage.get_baggage(SESSION_KEY, context))
    except Exception:
        return None


def current_session(context: Any = None) -> Optional[str]:
    """The session in the current request context (ours, or OTel baggage), or None."""
    return _session.get() or _otel_baggage_session(context)


@contextlib.contextmanager
def session_scope(session_id: Optional[str]) -> Iterator[Optional[str]]:
    """
    Run the enclosed code with ``session_id`` in context: spans started inside carry it, and
    the user context gets it as ``session_id`` unless the app already set one.
    """
    sid = valid_session(session_id)
    if not sid:
        yield None
        return
    token = _session.set(sid)
    otel_token = None
    try:
        from opentelemetry import context as otel_context

        otel_token = otel_context.attach(_session_context(sid))
    except Exception:
        otel_token = None
    previous_user = get_user_context()
    if not (isinstance(previous_user, dict) and previous_user.get("session_id")):
        merged = dict(previous_user) if isinstance(previous_user, dict) else {}
        merged["session_id"] = sid
        set_user_context(merged)
    try:
        yield sid
    finally:
        set_user_context(previous_user)
        if otel_token is not None:
            try:
                from opentelemetry import context as otel_context

                otel_context.detach(otel_token)
            except Exception:
                pass
        _session.reset(token)


class AnosysSessionMiddleware:
    """
    Puts the web session of each request in context. One line per framework:

    - FastAPI / Starlette: ``app.add_middleware(AnosysSessionMiddleware)``
    - Flask: ``app.wsgi_app = AnosysSessionMiddleware(app.wsgi_app)``
    - Django: add ``"anosys_sdk_core.session.AnosysSessionMiddleware"`` to ``MIDDLEWARE``
    """

    def __init__(self, app: Any, **_options: Any) -> None:
        self.app = app

    def __call__(self, *args: Any) -> Any:
        if len(args) == 3:  # ASGI: (scope, receive, send)
            return self._asgi(*args)
        if len(args) == 2:  # WSGI: (environ, start_response)
            return self._wsgi(*args)
        if len(args) == 1 and hasattr(args[0], "META"):  # Django: (request)
            return self._django(args[0])
        return self.app(*args)

    async def _asgi(self, scope: Any, receive: Any, send: Any) -> None:
        if not isinstance(scope, dict) or scope.get("type") not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        baggage = legacy = None
        try:
            for name, value in scope.get("headers") or []:
                key = name.decode("latin-1").lower() if isinstance(name, bytes) else str(name).lower()
                text = value.decode("latin-1") if isinstance(value, bytes) else str(value)
                if key == BAGGAGE_HEADER:
                    baggage = f"{baggage},{text}" if baggage else text
                elif key == LEGACY_HEADER:
                    legacy = text
        except Exception:
            baggage = legacy = None
        with session_scope(session_from_headers(baggage, legacy)):
            await self.app(scope, receive, send)

    def _wsgi(self, environ: Any, start_response: Any) -> Any:
        sid = None
        try:
            sid = session_from_headers(environ.get("HTTP_BAGGAGE"), environ.get("HTTP_X_ANOSYS_SESSION"))
        except Exception:
            sid = None
        with session_scope(sid):
            return self.app(environ, start_response)

    def _django(self, request: Any) -> Any:
        sid = None
        try:
            meta = request.META
            sid = session_from_headers(meta.get("HTTP_BAGGAGE"), meta.get("HTTP_X_ANOSYS_SESSION"))
        except Exception:
            sid = None
        with session_scope(sid):
            return self.app(request)


try:  # a real SpanProcessor when the OTel SDK is installed, a plain class otherwise
    from opentelemetry.sdk.trace import SpanProcessor as _SpanProcessorBase
except ImportError:  # pragma: no cover - core has no OTel dependency
    _SpanProcessorBase = object


class AnosysSessionSpanProcessor(_SpanProcessorBase):  # type: ignore[misc, valid-type]
    """Sets ``anosys.app_session`` on every span started while a session is in context."""

    def on_start(self, span: Any, parent_context: Any = None) -> None:
        try:
            attributes = getattr(span, "attributes", None) or {}
            if attributes.get(SESSION_KEY):
                return
            sid = current_session(parent_context)
            if sid:
                span.set_attribute(SESSION_KEY, sid)
        except Exception:
            pass

    def on_end(self, span: Any) -> None:
        pass

    def shutdown(self) -> None:
        pass

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return True


_installed: "set[int]" = set()


def install_session_processor(provider: Any) -> bool:
    """Register the session processor on an OTel TracerProvider once. True when added now."""
    if provider is None or not hasattr(provider, "add_span_processor"):
        return False
    key = id(provider)
    if key in _installed:
        return False
    try:
        provider.add_span_processor(AnosysSessionSpanProcessor())
    except Exception:
        return False
    _installed.add(key)
    return True


__all__ = [
    "SESSION_KEY",
    "AnosysSessionMiddleware",
    "AnosysSessionSpanProcessor",
    "current_session",
    "install_session_processor",
    "parse_baggage",
    "session_from_headers",
    "session_scope",
    "valid_session",
]
