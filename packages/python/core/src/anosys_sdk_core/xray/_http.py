"""One span per request, named from the route template, and the web session of the request."""

import inspect
import logging
from typing import Any, Dict, Optional, Tuple

from anosys_sdk_core.session import AnosysSessionMiddleware, session_from_headers, session_scope
from anosys_sdk_core.xray import _runtime
from anosys_sdk_core.xray._names import route_id, step_attributes

_MARK = "_anosys_xray"
_ROUTE = "anosys.route"  # WSGI environ keys, set while Flask handles the request
_ERROR = "anosys.error"


_HEADER_MAX = 512  # characters of traceparent and tracestate read; longer values are not valid ones


def _caller(traceparent: Any, tracestate: Any = None) -> Any:
    """
    The caller's span context from a valid W3C ``traceparent`` (and its ``tracestate``), or None:
    for a malformed header, and when a span is open already (the app's own server instrumentation
    has continued the trace). Never raises.
    """
    try:
        if isinstance(traceparent, bytes):
            traceparent = traceparent.decode("latin-1")
        if isinstance(tracestate, bytes):
            tracestate = tracestate.decode("latin-1")
        if not isinstance(traceparent, str) or not traceparent or len(traceparent) > _HEADER_MAX:
            return None
        from opentelemetry import trace
        from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

        if trace.get_current_span().get_span_context().is_valid:
            return None
        carrier = {"traceparent": traceparent}
        if isinstance(tracestate, str) and tracestate and len(tracestate) <= _HEADER_MAX:
            carrier["tracestate"] = tracestate
        found = trace.get_current_span(TraceContextTextMapPropagator().extract(carrier)).get_span_context()
        return found if found.is_valid else None
    except Exception:
        return None


def remote_parent(traceparent: Any, tracestate: Any = None) -> Any:
    """
    The context to start a request span in when the request continues a caller's trace: a valid,
    sampled W3C ``traceparent`` (and its ``tracestate``) makes the request span a child of the
    caller's span, in the same trace. None otherwise.

    Incoming trace context is always continued, as any server does; ANOSYS_PROPAGATE only governs
    the headers added to the app's outgoing calls. A caller that did not sample its trace keeps it
    that way: see ``remote_link``. The session in ``baggage`` is read by the session middleware.
    """
    try:
        from opentelemetry import context, trace

        found = _caller(traceparent, tracestate)
        if found is None or not found.trace_flags.sampled:
            return None
        return trace.set_span_in_context(trace.NonRecordingSpan(found), context.get_current())
    except Exception:
        return None


def remote_link(traceparent: Any, tracestate: Any = None) -> Any:
    """
    The caller's span context when the caller did not sample its trace, else None. xRay still
    records the request, in a trace of its own linked to the caller's span, so the caller's
    decision is never turned into a sampled trace that its other services would then record.
    """
    found = _caller(traceparent, tracestate)
    return found if found is not None and not found.trace_flags.sampled else None


def _open(method: Any, traceparent: Any = None, tracestate: Any = None) -> Optional[_runtime.Scope]:
    attributes = step_attributes("api.request", "endpoint")
    attributes["http.request.method"] = str(method)[:16]
    parent = remote_parent(traceparent, tracestate) if traceparent else None
    link = remote_link(traceparent, tracestate) if traceparent and parent is None else None
    return _runtime.open_scope("api.request", attributes, server=True, parent=parent, links=[link] if link else None)


def _asgi_headers(scope: Dict[str, Any]) -> Tuple[Any, Any]:
    """traceparent (only when there is exactly one) and tracestate (all of them, joined) of an ASGI request."""
    try:
        parents, states = [], []
        for name, value in scope.get("headers") or ():
            name = bytes(name).lower()
            if name == b"traceparent":
                parents.append(value)
            elif name == b"tracestate":
                states.append(bytes(value).decode("latin-1"))
        return (parents[0] if len(parents) == 1 else None), (",".join(states) or None)
    except Exception:
        return None, None


def _close(scope: _runtime.Scope, method: Any, route: Optional[str], status: Optional[int],
           error: Optional[BaseException] = None, error_name: Optional[str] = None) -> None:
    try:
        name = _runtime.shown(route_id(method, route))
        scope.span.update_name(name)
        extra: Dict[str, Any] = {"anosys.node_id": name, "http.route": None if _runtime.is_masked() else route}
        status = status or (500 if isinstance(error, Exception) else None)
        failed = bool(status and status >= 500)
        if failed and error is None:
            extra["error.type"] = error_name or str(status)
        extra["http.response.status_code"] = status
    except Exception:
        extra, failed = {}, False
    scope.end(error, failed, **extra)


# ── FastAPI, Starlette ────────────────────────────────────────────────────────

def _match(routes: Any, scope: Dict[str, Any]) -> Optional[str]:
    """The template of the route that handles ``scope``, through mounted apps."""
    for route in routes or []:
        match, child = route.matches(scope)
        if getattr(match, "name", "") != "FULL":
            continue
        path = getattr(route, "path", None) or ""
        inner = getattr(route, "routes", None)
        if inner:
            return path.rstrip("/") + (_match(inner, {**scope, **child}) or "")
        return path
    return None


def _asgi_route(scope: Dict[str, Any], before: Dict[str, Any]) -> Optional[str]:
    try:
        route = scope.get("route")
        path = getattr(route, "path_format", None) or getattr(route, "path", None)
        if path and scope.get("root_path", "") == before.get("root_path", ""):
            return path
        return _match(before["app"].routes, before)
    except Exception:
        return None


class _RequestASGI:
    def __init__(self, app: Any):
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        request = _open(scope.get("method"), *_asgi_headers(scope)) if scope.get("type") == "http" else None
        if request is None:
            await self.app(scope, receive, send)
            return
        before, status = dict(scope), None

        async def send_and_note(message: Any) -> None:
            nonlocal status
            if status is None and isinstance(message, dict) and message.get("type") == "http.response.start":
                status = message.get("status")
            await send(message)

        request.enter()
        try:
            await self.app(scope, receive, send_and_note)
        except BaseException as error:
            request.leave()
            _close(request, before.get("method"), _asgi_route(scope, before), status, error)
            raise
        request.leave()
        _close(request, before.get("method"), _asgi_route(scope, before), status)


class XrayASGIMiddleware(AnosysSessionMiddleware):
    """The session middleware with a request span inside it."""

    def __init__(self, app: Any, **options: Any) -> None:
        super().__init__(_RequestASGI(app), **options)


# ── Flask ─────────────────────────────────────────────────────────────────────

class _Body:
    """
    A streamed response, passed on piece by piece: the code that produces it stays inside
    the request span, and the span ends with the stream.
    """

    def __init__(self, body: Any, request: _runtime.Scope, done: Any):
        self._body, self._iterator, self._request, self._done = body, iter(body), request, done

    def __iter__(self) -> "_Body":
        return self

    def __next__(self) -> Any:
        self._request.enter()
        try:
            return next(self._iterator)
        except StopIteration:
            self._finish()
            raise
        except BaseException as error:
            self._finish(error)
            raise
        finally:
            self._request.leave()

    def close(self) -> None:
        try:
            if hasattr(self._body, "close"):
                self._request.enter()
                try:
                    self._body.close()
                finally:
                    self._request.leave()
        finally:
            self._finish()

    def _finish(self, error: Optional[BaseException] = None) -> None:
        done, self._done = self._done, None
        if done is not None:
            done(error)


class _RequestWSGI:
    def __init__(self, app: Any):
        self.app = app

    def __call__(self, environ: Any, start_response: Any) -> Any:
        method = environ.get("REQUEST_METHOD")
        request = _open(method, environ.get("HTTP_TRACEPARENT"), environ.get("HTTP_TRACESTATE"))
        if request is None:
            return self.app(environ, start_response)
        status: Optional[int] = None
        complete = False

        def start_and_note(line: Any, headers: Any, *rest: Any, **kwargs: Any) -> Any:
            nonlocal status, complete
            try:
                status = int(str(line).split(" ", 1)[0])
                complete = any(str(name).lower() == "content-length" for name, _ in headers)
            except Exception:
                pass
            return start_response(line, headers, *rest, **kwargs)

        def done(error: Optional[BaseException] = None) -> None:
            _close(request, method, environ.get(_ROUTE), status, error, environ.get(_ERROR))

        request.enter()
        try:
            body = self.app(environ, start_and_note)
        except BaseException as error:
            request.leave()
            done(error)
            raise
        request.leave()
        # Only a plain stream is followed to its end. Anything else (a list, a file, an object of
        # the server's own) goes back to the server exactly as the app made it.
        if not complete and (type(body).__name__ == "ClosingIterator" or inspect.isgenerator(body)):
            return _Body(body, request, done)
        done()
        return body


def _watch_flask(app: Any) -> None:
    """Note the route and the error class: Flask has dropped both when the response comes back."""
    from flask import got_request_exception, request, request_started

    def started(_sender: Any, **_extra: Any) -> None:
        try:
            rule = request.url_rule
            if rule is not None:
                request.environ[_ROUTE] = rule.rule
        except Exception:
            pass

    def failed(_sender: Any, exception: Any = None, **_extra: Any) -> None:
        try:
            request.environ[_ERROR] = type(exception).__name__
        except Exception:
            pass

    request_started.connect(started, app, weak=False)
    got_request_exception.connect(failed, app, weak=False)


# ── Django ────────────────────────────────────────────────────────────────────

class _DjangoRequest:
    """The session and the span of one request, around the call that answers it."""

    def __init__(self, request: Any):
        self._request, self.response = request, None
        try:
            meta = request.META
            sid = session_from_headers(meta.get("HTTP_BAGGAGE"), meta.get("HTTP_X_ANOSYS_SESSION"))
        except Exception:
            sid = None
        self._session = session_scope(sid)

    def __enter__(self) -> "_DjangoRequest":
        self._session.__enter__()
        try:
            meta = self._request.META
            headers = meta.get("HTTP_TRACEPARENT"), meta.get("HTTP_TRACESTATE")
        except Exception:
            headers = None, None
        self._span = _open(getattr(self._request, "method", None), *headers)
        if self._span is not None:
            self._span.enter()
        return self

    def __exit__(self, kind: Any, error: Any, trace: Any) -> None:
        if self._span is not None:
            self._span.leave()
            route = getattr(getattr(self._request, "resolver_match", None), "route", None)
            if route is not None:
                route = "/" + str(route).lstrip("^/").rstrip("$")
            _close(self._span, getattr(self._request, "method", None), route,
                   getattr(self.response, "status_code", None), error)
        self._session.__exit__(None, None, None)


def _is_async(get_response: Any) -> bool:
    try:
        from asgiref.sync import iscoroutinefunction  # knows Django's own marks on every Python version
    except ImportError:
        iscoroutinefunction = inspect.iscoroutinefunction
    return iscoroutinefunction(get_response)


def django_middleware(get_response: Any) -> Any:
    """Django: add ``"anosys_sdk_core.xray.django_middleware"`` to ``MIDDLEWARE``."""
    if _is_async(get_response):
        async def middleware(request: Any) -> Any:
            with _DjangoRequest(request) as call:
                call.response = await get_response(request)
                return call.response
    else:
        def middleware(request: Any) -> Any:
            with _DjangoRequest(request) as call:
                call.response = get_response(request)
                return call.response
    return middleware


django_middleware.sync_capable = True  # type: ignore[attr-defined]
django_middleware.async_capable = True  # type: ignore[attr-defined]


# ── attach ────────────────────────────────────────────────────────────────────

def attach(app: Any) -> None:
    """Add the middleware to ``app`` once. An app that can't take it is left alone."""
    if getattr(app, _MARK, False):
        return
    try:
        if hasattr(app, "wsgi_app"):
            _watch_flask(app)
            app.wsgi_app = AnosysSessionMiddleware(_RequestWSGI(app.wsgi_app))
        elif hasattr(app, "add_middleware"):
            app.add_middleware(XrayASGIMiddleware)
        else:
            _runtime.tell("AnoSys xRay: requests are not traced for this kind of app (Django: add "
                          "'anosys_sdk_core.xray.django_middleware' to MIDDLEWARE)")
            return
        setattr(app, _MARK, True)
    except Exception as e:
        _runtime.tell(f"AnoSys xRay: requests are not traced ({type(e).__name__}); call xray.init(app) "
                      "right after the app is created", logging.WARNING)
