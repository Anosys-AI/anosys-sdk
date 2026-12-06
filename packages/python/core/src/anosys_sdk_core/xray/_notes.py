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
