"""
xRay: see how an app works, with a few lines in its code.

    from anosys_sdk_core import xray

    xray.init(app, app_id="...", service="shop")      # once, at startup

    @xray.step("agent.support.planner")               # or: with xray.step("data.orders.load"):
    def plan(question): ...

    xray.decision("fn.refund.check", "approved")

    try: ...
    except TimeoutError as e:
        xray.caught(e)                                # an error the step hid behind a fallback
    xray.handoff(job_id) / xray.pickup(job_id)        # queued work: where it is queued / where it runs

    for page in xray.loop(pages): ...                 # counts turns; or xray.measure(size=len(rows))

``init`` never raises and never changes what the app does. Without an API key, or with
``ANOSYS_ENABLED=false``, everything here does nothing. Only ids, types, statuses and timings
are recorded: never arguments, return values, messages, bodies, headers or query strings.

Command line: ``python -m anosys_sdk_core.xray doctor`` and ``... map [file]``.
"""

from typing import Any

from anosys_sdk_core.xray._http import django_middleware
from anosys_sdk_core.xray._runtime import flush, start as _start, tell as _tell
from anosys_sdk_core.xray._notes import caught, handoff, loop, measure, outcome, pickup, result
from anosys_sdk_core.xray._steps import decision, step


def init(app: Any = None, app_id: Any = None, service: Any = None, env: Any = None,
         sharing: Any = "structure", level: Any = "minimal", propagate: Any = None, **_unknown: Any) -> bool:
    """
    Start xRay. Call it once, when the app starts; calling it again changes nothing.

    Args:
        app: FastAPI, Starlette or Flask app whose requests to trace (Django: see ``django_middleware``)
        app_id: the app's id in AnoSys
        service: name of this service
        env: prod, staging or dev (default: ``ANOSYS_ENV``, then dev)
        sharing: sharing mode chosen in AnoSys
        level: instrumentation level chosen in AnoSys
        propagate: True lets outgoing calls carry trace and session headers, for services that call each
            other (default: ``ANOSYS_PROPAGATE``, then off)

    Returns:
        True when tracing is on.
    """
    try:
        return _start(app, app_id=app_id, service=service, env=env, sharing=sharing, level=level, propagate=propagate)
    except Exception as e:
        _tell(f"AnoSys xRay is off ({type(e).__name__})")
        return False


__all__ = ["init", "step", "decision", "caught", "measure", "loop", "handoff", "pickup", "result", "outcome", "flush", "django_middleware"]
