"""``caught``, ``measure`` and ``loop``: facts about the step running now, as counts and class names only."""
from typing import Any, Iterable, Iterator, Optional

from anosys_sdk_core.xray import _runtime
from anosys_sdk_core.xray._names import clean_type, outcome_label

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
    error. Only the error's class name is kept, never its message. A type name given as text,
    ``xray.caught("EmbedTimeout")``, is kept the same way when it is a plain name: pass only a type
    name, never a value such as a user or order id, which would be kept as the type.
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


def hash_key(span: Any = None) -> str:
    """
    The key of handoff and result hashes: ``ANOSYS_MASK_KEY`` when set (a secret, so the hash of a
    short or guessable id can't be reversed by whoever sees the app id), else the app id given to
    ``xray.init`` (or ANOSYS_APP_ID), else the app id on the app's own OpenTelemetry resource. The
    same whichever tracer provider is in use, so both ends of a handoff, and both languages, make
    the same hash; services that hand work to each other need the same ``ANOSYS_MASK_KEY``.
    """
    import os

    secret = os.environ.get("ANOSYS_MASK_KEY", "").strip()
    found = secret or _runtime._app_id or (getattr(getattr(span, "resource", None), "attributes", None) or {}).get("anosys.app_id")
    return str(found or os.environ.get("ANOSYS_APP_ID") or "")


def keyed_token(key: str, id: Any) -> Optional[str]:
    """HMAC-SHA256 of the id, keyed with ``key``, as its first 16 hex digits; None for an id that can't be one."""
    import hashlib
    import hmac

    if isinstance(id, bool) or not isinstance(id, (str, int)):
        return None
    text = str(id)
    if not text or len(text) > 512:
        return None
    return hmac.new(str(key).encode(), text.encode(), hashlib.sha256).hexdigest()[:16]


def handoff_token(id: Any, span: Any = None) -> Optional[str]:
    """A job, message or task id as a short keyed hash: the two ends match, the id itself never leaves."""
    return keyed_token(hash_key(span), id)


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


def _reason(reason: Any) -> Optional[str]:
    """A short reason label such as ``"wrong_answer"``, or None; anything that could be data is left out."""
    if reason is None:
        return None
    label = outcome_label(reason)
    return None if label in ("other", "none") else label


def result(id: Any) -> None:
    """
    The step produced a result (an answer, a saved record, a generated file) that may be judged later:
    ``xray.result(answer_id)``. Pair it with ``xray.outcome(ok=False, of=answer_id)`` where the verdict
    arrives. The id is kept only as a keyed hash.
    """
    try:
        span = _current()
        token = handoff_token(id, span) if span is not None else None
        if token:
            span.set_attribute("anosys.result_ref", token)
    except Exception:
        pass


_UNSET = object()


def outcome(ok: bool = False, reason: Any = None, of: Any = _UNSET) -> None:
    """
    Whether the work was right, which a step can know without anything raising: a check found the
    answer wrong or out of date, a user corrected it, an evaluation rejected it.

        xray.outcome(ok=False, reason="wrong_answer")         # about the step running now: it ends as failed
        xray.outcome(ok=False, reason="corrected", of=id)     # about an earlier xray.result(id), maybe in another request

    ``reason`` is a short code-level label. Only labels and keyed hashes are kept.
    """
    try:
        span = _current()
        if span is None:
            return
        verdict = "good" if ok is True else "bad"
        label = _reason(reason)
        if of is not _UNSET:
            token = handoff_token(of, span)
            if not token:
                return
            span.set_attribute("anosys.feedback_for", token)
            span.set_attribute("anosys.feedback", verdict)
            if label:
                span.set_attribute("anosys.feedback_reason", label)
            return
        if (getattr(span, "attributes", None) or {}).get("anosys.verdict") == "bad" and verdict == "good":
            return  # a bad verdict stays
        span.set_attribute("anosys.verdict", verdict)
        if label:
            span.set_attribute("anosys.verdict_reason", label)
    except Exception:
        pass
