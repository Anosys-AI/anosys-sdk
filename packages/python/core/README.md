<p align="center">
  <a href="https://anosys.ai">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/anosys-ai/anosys-sdk/main/assets/anosys-new-white-darkmode.svg">
      <img src="https://raw.githubusercontent.com/anosys-ai/anosys-sdk/main/assets/anosys-new-black-lightmode.svg" alt="Anosys.ai" width="240">
    </picture>
  </a>
</p>

# AnoSys SDK Core

Core utilities for the AnoSys SDK - shared functionality for all AnoSys integrations.

## Installation

Requires Python 3.10 or later.

```bash
pip install anosys-sdk-core
```

## Usage

### Function Decorators

```python
from anosys_sdk_core import anosys_logger, anosys_raw_logger, setup_api
import os

os.environ["ANOSYS_API_KEY"] = "your-api-key"
setup_api()

# Decorator for automatic logging
@anosys_logger(source="my_app")
def my_function(data):
    return process(data)

# Async functions work too
@anosys_logger(source="my_app.async")
async def my_async_function(data):
    return await async_process(data)

# Raw logging
anosys_raw_logger({
    "event": "custom_event",
    "data": {"key": "value"}
})
```

## Shared telemetry mapping

Core 1.1.0 adds `extract_genai_span_info` and `CLAUDE_KEY_MAPPING` for Anthropic and Claude Agent SDK spans. It also provides client-side field encryption shared by the Python integrations.

## Link web sessions to agent traces

The Anosys web pixel (1.0.5 or later) sends its session id on your app's own requests as
`baggage: anosys.app_session=<id>`. Every Anosys logger registers `AnosysSessionSpanProcessor`,
which puts that id on each span the request produces, so Anosys shows each web session next to
the agent work it triggered.

If your server doesn't run OpenTelemetry HTTP instrumentation, add the middleware (one line):

```python
from anosys_sdk_core import AnosysSessionMiddleware

app.add_middleware(AnosysSessionMiddleware)          # FastAPI / Starlette
app.wsgi_app = AnosysSessionMiddleware(app.wsgi_app)  # Flask
# Django: add "anosys_sdk_core.session.AnosysSessionMiddleware" to MIDDLEWARE
```

Work started from a request keeps the session: asyncio tasks always, threads and thread pools once
`xray.init` has run with the `[xray]` extra installed (without it, use `contextvars.copy_context().run`). The id is random, rotates with the web session and is
not personal data. Values that aren't `[A-Za-z0-9-]{8,64}` are ignored.

Structural ids (`anosys.app_id`, `anosys.app_session`, `anosys.node_id`, `anosys.workflow_id`,
`anosys.mode`, `anosys.env`, `service.version`, the App Graph labels and the app map's fields, the HTTP
status and short prompt or schema names) are also sent in `cvs197` as compact JSON, so they
are kept at the `metadata` collection level, where attribute blobs are dropped. AI calls add
`anosys.prompt_hash`, `anosys.system_hash` (SHA-256, first 32 hex; keyed with your encryption key and salt when
`ANOSYS_ENCRYPTION_KEY` is set) and `anosys.input_chars` there:
repeated prompts can be told apart without sending their text.

## See how your app works (xRay)

```bash
pip install 'anosys-sdk-core[xray]'
```

```python
from anosys_sdk_core import xray

xray.init(app, app_id="...", service="shop")   # FastAPI, Starlette or Flask, after the app is created
# Django: xray.init(app_id="...", service="shop") in settings.py, and
#         "anosys_sdk_core.xray.django_middleware" first in MIDDLEWARE

@xray.step("agent.support.planner")            # any function; or: with xray.step("data.orders.load"):
def plan(question): ...

xray.decision("fn.refund.check", "approved")
```

Every request becomes one trace, named after its route, with your steps, AI calls, HTTP calls and
queries inside it. If your app sets up OpenTelemetry itself, call `init` after that. Short scripts
can call `xray.flush()` to send what is waiting.

Optional, inside a step:

```python
try:
    rates = load_rates()
except TimeoutError as e:
    xray.caught(e)                  # the step hid an error behind a fallback: counted, still OK
    rates = DEFAULT_RATES

for page in xray.loop(pages): ...   # how many turns, as one number (and len(pages) as the size)
xray.measure(size=len(rows))        # or set the size and iterations yourself
xray.handoff(job.id)                # work queued to run later; call xray.pickup(job.id) in the step that runs it
xray.outcome(ok=False, reason="wrong_answer")  # the work was wrong though nothing raised: the step ends as failed
xray.result(answer.id)              # a result judged later; then xray.outcome(ok=False, reason="corrected", of=answer.id)
```

A step that returns a plain dict saying it failed (`ok: False`, `success: False`, or `status`
`fail`/`failed`/`error`) ends as failed, with only the error's class or code kept.

Steps in `anosys-map.json` can also say what they are for: `"role"` (`source` where outside input
enters, `guard` where it is checked, `sink` where it must not arrive unchecked), `"budget_ms"` (how
long the step should take) and `"complexity"`. Steps that run side by side share a `"parallel_group"`
(an id, on the step or on the link into it), and a ui step's `"match_keys"` (`id`, `section`,
`routes`, `pages`) tie web clicks and page views to it; neither is sent in masked sharing.

Each service can keep its own map: a link may point to a step of another service's map (a call or a
handoff to it) when it names that service, as in `{"from": "api.checkout.post_pay", "to":
"api.billing.post_charge", "service": "billing"}`. `map` notes it; a link to a step that is in
neither map is an error, so a mistyped step id is caught.

Set `ANOSYS_FAULT_TEST=1` for runs that force failures on purpose: they show which error
paths work and stay out of error rates and latency.

Check the setup, then send the app map once (`anosys-map.json` in your repository lists the app's steps and how they connect; your app never reads it):

```bash
python -m anosys_sdk_core.xray doctor                 # what works and what to fix; --send-test also sends one record
python -m anosys_sdk_core.xray map --dry-run          # check the file
python -m anosys_sdk_core.xray map                    # check it and send it
```

Good to know:

- `init` never raises. With no `ANOSYS_API_KEY`, or with `ANOSYS_ENABLED=false`, nothing is traced and your app runs as before.
- Set `ANOSYS_DRY_RUN=true` in test suites: everything starts as usual, with or without a key, and nothing is sent.
- Only ids, types, statuses and timings are recorded. Arguments, return values, error messages, bodies, headers and query strings are not; `caught`, `measure` and `loop` add counts and error class names (or a type name given as text) only, and a failed step keeps its error's class and short code (`error.code`), never the message; `handoff`, `pickup`, `result` and `outcome(of=...)` keep a keyed hash of the id. A decision's outcome and an outcome's reason must be a short label such as `approved`; a decision's other values are sent as `other`, and an outcome's are left out.
- AI calls are recorded by the integration for your AI library, at its own collection level. The HTTP request behind one is shown only when it failed, such as a rate limit.
- Outgoing calls get no extra headers. If your own services call each other and should share a trace, pass `propagate=True` to `init` or set `ANOSYS_PROPAGATE=true`. A request that arrives with a W3C `traceparent` header always continues the caller's trace; if the caller did not sample its trace, the request is recorded in a trace of its own, linked to the caller's span, so the caller's trace stays unsampled. If your app already propagates with OpenTelemetry, that stays as it is, and HTTP calls are traced only where your own setup does it.
- Requests are named after their route: `GET /orders/{id}` is `api.orders.get_id`, and `GET /api/v1/orders/{id}` is `api.api_v1_orders.get_id`.
- With masked sharing, step and route names are replaced by codes before anything is sent. Set `ANOSYS_MASK_KEY` to a secret of your own, the same for the app and the `map` command; without it the app id is the key. In masked sharing, where the service runs is sent only as cloud provider, platform and region and host architecture and type, never host, pod, namespace, account or function names.
- `ANOSYS_MASK_KEY`, when set, is also the key of the `handoff`, `pickup`, `result` and `outcome(of=...)` hashes (in any sharing mode), so short or guessable ids can't be read back from them. Services that hand work to each other need the same key.

## API Reference

- `anosys_logger(source=None)` - Decorator to log function calls
- `anosys_raw_logger(data)` - Log arbitrary data directly
- `setup_api(path=None)` - Configure API endpoint

## License

Apache 2.0

## Content controls

See the [content-controls reference](../../../docs/DATA_CONTROLS.md) for encryption coverage, default columns, size limits, and limitations. Encryption is opt-in and applies to selected string fields; it does not encrypt the complete record.

Collection follows one level for every AnoSys SDK: `ANOSYS_COLLECTION_LEVEL=full` (default), `metadata` (no prompts, completions or tool data) or `off`, a project `.anosys` file can only lower it, and `ANOSYS_DISABLE=1` stops all sending. Without an API key nothing is sent. Telemetry is sent in the background and never delays your calls. See the [data-collection policy](../../../PRIVACY.md).
