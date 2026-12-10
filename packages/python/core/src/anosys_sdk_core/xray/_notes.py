"""``caught``, ``measure`` and ``loop``: facts about the step running now, as counts and class names only."""
from typing import Any, Iterable, Iterator, Optional

from anosys_sdk_core.xray import _runtime
from anosys_sdk_core.xray._names import clean_type

_MAX = 2**53  # the largest count that survives JSON intact


def _current() -> Any:
    """The open span to add to, or None when xRay is off or no span is open."""
    if _runtime._tracer is None:
        return None
    try:
        from opentelemetry import trace

        span = trace.get_current_span()
        return span if span.is_recording() else None
    except Exception:
        return None


def _count(value: Any) -> Optional[int]:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value or value < 0:
        return None
    return int(min(value, _MAX))


def _add(span: Any, key: str, amount: int) -> None:
    before = (getattr(span, "attributes", None) or {}).get(key) or 0
    span.set_attribute(key, int(min(before + amount, _MAX)))


def caught(error: Any = None) -> None:
    """
    The step caught an error and carried on (a fallback, a default value, an empty answer).

    Call it in the ``except`` block. The step still ends as OK, but is counted as having hidden an
    error. Only the error's class name is kept, never its message.
    """
    try:
        span = _current()
        if span is None:
            return
        _add(span, "anosys.swallowed_count", 1)
        name = clean_type(error)
        if name:
            span.set_attribute("anosys.swallowed_type", name)
    except Exception:
        pass


def measure(size: Any = None, iterations: Any = None) -> None:
    """
    How much the step worked on: ``size`` (items, rows, characters) and ``iterations`` (loop turns,
    retries). Counts only; repeated ``iterations`` add up, the last ``size`` wins.
    """
    try:
        span = _current()
        if span is None:
            return
        if _count(size) is not None:
            span.set_attribute("anosys.size", _count(size))
        if _count(iterations) is not None:
            _add(span, "anosys.iterations", _count(iterations))
    except Exception:
        pass


def loop(items: Iterable[Any]) -> Iterator[Any]:
    """
    ``for item in xray.loop(items):`` counts the turns on the step running now, as one number, and
    records ``len(items)`` as its size when it has one. Yields the items unchanged.
    """
    span = _current()
    if span is None:
        yield from items
        return
    try:
        size = len(items) if hasattr(items, "__len__") else None  # type: ignore[arg-type]
    except Exception:
        size = None
    turns = 0
    try:
        for item in items:
            turns += 1
            yield item
    finally:
        try:
            if size is not None:
                span.set_attribute("anosys.size", _count(size))
            _add(span, "anosys.iterations", turns)
        except Exception:
            pass


def handoff_token(id: Any, span: Any = None) -> Optional[str]:
    """A job, message or task id as a short keyed hash: the two ends match, the id itself never leaves."""
    import hashlib
    import hmac
    import os

    if isinstance(id, bool) or not isinstance(id, (str, int)):
        return None
    text = str(id)
    if not text or len(text) > 512:
        return None
    app_id = str((getattr(span, "attributes", None) or {}).get("anosys.app_id") or os.environ.get("ANOSYS_APP_ID") or "")
    return hmac.new(app_id.encode(), text.encode(), hashlib.sha256).hexdigest()[:16]


def handoff(id: Any) -> None:
    """
    The step hands work to something that runs it later (a job queue, a message, a scheduled task).

    Call ``xray.handoff(job_id)`` where the work is queued and ``xray.pickup(job_id)`` in the step that
    runs it: xRay then shows work that was queued and never started, and how long it waited. The id
    is kept only as a keyed hash.
    """
    try:
        span = _current()
        token = handoff_token(id, span) if span is not None else None
        if token:
            span.set_attribute("anosys.handoff_out", token)
    except Exception:
        pass


def pickup(id: Any) -> None:
    """The step runs work that ``xray.handoff(id)`` queued earlier (see handoff)."""
    try:
        span = _current()
        token = handoff_token(id, span) if span is not None else None
        if token:
            span.set_attribute("anosys.handoff_in", token)
    except Exception:
        pass
