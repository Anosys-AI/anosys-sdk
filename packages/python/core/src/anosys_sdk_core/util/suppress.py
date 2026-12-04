"""
Run the SDK's own network calls with OpenTelemetry instrumentation off.

An application that instruments its HTTP client would otherwise record every upload to
AnoSys as a span, and then upload that span too.
"""

import contextlib
import sys
from typing import Iterator


@contextlib.contextmanager
def suppressed() -> Iterator[None]:
    """No OpenTelemetry instrumentor records a span for what runs inside. Never raises."""
    token = context = None
    if "opentelemetry" in sys.modules:  # nothing can be instrumented without it
        try:
            from opentelemetry import context

            current = context.get_current()
            keys = {"suppress_instrumentation"}  # older instrumentors read the plain name
            for name in ("_SUPPRESS_INSTRUMENTATION_KEY", "_SUPPRESS_HTTP_INSTRUMENTATION_KEY"):
                keys.add(getattr(context, name, "suppress_instrumentation"))
            for key in keys:
                current = context.set_value(key, True, current)
            token = context.attach(current)
        except Exception:
            token = None
    try:
        yield
    finally:
        if token is not None:
            try:
                context.detach(token)
            except Exception:
                pass
