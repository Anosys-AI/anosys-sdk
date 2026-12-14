<p align="center">
  <a href="https://anosys.ai">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/anosys-ai/anosys-sdk/main/assets/anosys-new-white-darkmode.svg">
      <img src="https://raw.githubusercontent.com/anosys-ai/anosys-sdk/main/assets/anosys-new-black-lightmode.svg" alt="Anosys.ai" width="240">
    </picture>
  </a>
</p>

# anosys-sdk-core (Node.js)

Shared building blocks for every AnoSys Node.js package. You normally don't install it directly; the integration packages depend on it.

- **Collection levels and consent** (`effectiveLevel`, `filterFields`, `writeConsent`): coding-agent hooks collect `metadata` by default. `full` content needs acceptance of the current AnoSys data-collection policy.
- **Size-limited delivery** (`chunkRecords`, `sendRecords`, `deliver`, `PendingQueue`): every request body stays under `ANOSYS_MAX_BATCH_BYTES`, which defaults to 10,000,000 bytes. Permanent errors are dropped, and transient ones are retried from a bounded queue. A 401 or 403 pauses collection.
- **Client-side encryption** (`encryptPayload`, format `enc2`): set `ANOSYS_ENCRYPTION_KEY` and `ANOSYS_ENCRYPTION_SALT`. Encryption is deterministic, so grouping and joins keep working, and only your browser can decrypt. See [DATA_CONTROLS.md](../../../docs/DATA_CONTROLS.md).
- **Secret scrubbing** (`scrubSecrets`): a best-effort removal of API keys and tokens.

Python equivalent: `anosys-sdk-core` on PyPI (`anosys_sdk_core.privacy`, `.transport`, `.encryption`). Both produce identical output.

## Link web sessions to agent traces

The Anosys web pixel (1.0.5 or later) sends its session id on your app's own requests as
`baggage: anosys.app_session=<id>`. Every Anosys logger registers `AnosysSessionSpanProcessor`,
which puts that id on each span the request produces.

If your server doesn't run OpenTelemetry HTTP instrumentation, add the middleware:

```js
const { anosysSessionMiddleware, withSession, sessionFromHeaders } = require('anosys-sdk-core');

app.use(anosysSessionMiddleware());   // Express / Connect
// any other server: withSession(sessionFromHeaders(req.headers.baggage), () => handle(req))
```

The id is random, rotates with the web session and is not personal data. Structural ids
(`anosys.app_id`, `anosys.app_session`, `anosys.node_id`, ..., the app map's fields, the HTTP status
and short prompt or schema names) are also sent in `cvs197`, so they are kept at the `metadata`
collection level. AI calls add `anosys.prompt_hash`, `anosys.system_hash` (SHA-256, first 32 hex;
keyed with your encryption key and salt when `ANOSYS_ENCRYPTION_KEY` is set)
and `anosys.input_chars` there: repeated prompts can be told apart without sending their text.

## See how your app works (xRay)

```bash
npm install anosys-sdk-core @opentelemetry/api@1.9 @opentelemetry/sdk-trace-node@2 \
  @opentelemetry/instrumentation-http@0.223 @opentelemetry/instrumentation-undici@0.33
```

```js
// xray.mjs — import it first, before your other imports
import { xray } from 'anosys-sdk-core';
xray.init({ appId: '...', service: 'shop' });
```

```js
import './xray.mjs';
import { xray } from 'anosys-sdk-core';
import express from 'express';

const app = express();
app.use(xray.middleware());                       // before the routes

const plan = xray.step('agent.support.planner', async (question) => { /* ... */ });
xray.decision('fn.refund.check', 'approved');
```

Every request becomes one trace, named after its route, with your steps, AI calls and HTTP calls
inside it. To add a database client, install its OpenTelemetry instrumentation; it is found on its
own, as long as `xray.mjs` runs before the client is imported. If your app sets up OpenTelemetry
itself, call `init` after that. Call `await xray.flush()` before `process.exit()` or at the end of
a serverless handler (records left unsent at `process.exit()` are kept for the next start).

Optional, inside a step:

```js
let rates;
try { rates = await loadRates(); } catch (e) {
  xray.caught(e);                    // the step hid an error behind a fallback: counted, still OK
  rates = DEFAULT_RATES;
}
for (const page of xray.loop(pages)) { /* ... */ }  // how many turns, as one number (and the array's length as the size)
xray.measure({ size: rows.length }); // or set the size and iterations yourself
xray.handoff(job.id);                // work queued to run later; call xray.pickup(job.id) in the step that runs it
xray.outcome({ ok: false, reason: 'wrong_answer' }); // the work was wrong though nothing threw: the step ends as failed
xray.result(answer.id);              // a result judged later; then xray.outcome({ ok: false, reason: 'corrected', of: answer.id })
```

A step that returns a plain object saying it failed (`ok: false`, `success: false`, or `status`
`fail`/`failed`/`error`) ends as failed, with only the error's class or code kept. If the process
ends with `process.exit()` while steps are still open, they end there (marked as cut off by the exit)
and with `ANOSYS_SPOOL=1` what was not sent yet is kept in a private file under `~/.anosys/xray-spool`
that the app's next start sends (off by default; `ANOSYS_SPOOL_DIR` moves it).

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
npx --no-install anosys-xray doctor                 # what works and what to fix; --send-test also sends one record
npx --no-install anosys-xray map --dry-run          # check the file
npx --no-install anosys-xray map                    # check it and send it
```

Good to know:

- `init` never raises. With no `ANOSYS_API_KEY`, or with `ANOSYS_ENABLED=false`, nothing is traced and your app runs as before.
- Set `ANOSYS_DRY_RUN=true` in test suites: everything starts as usual, with or without a key, and nothing is sent.
- Only ids, types, statuses and timings are recorded. Arguments, return values, error messages, bodies, headers and query strings are not; `caught`, `measure` and `loop` add counts and error class names (or a type name given as text) only, and a failed step keeps its error's class and short code (`error.code`), never the message; `handoff`, `pickup`, `result` and `outcome(of)` keep a keyed hash of the id. A decision's outcome and an outcome's reason must be a short label such as `approved`; a decision's other values are sent as `other`, and an outcome's are left out.
- AI calls are recorded by the integration for your AI library, at its own collection level. The HTTP request behind one is shown only when it failed, such as a rate limit.
- Outgoing calls get no extra headers. If your own services call each other and should share a trace, pass `propagate: true` to `init` or set `ANOSYS_PROPAGATE=true`. A request that arrives with a W3C `traceparent` header always continues the caller's trace; if the caller did not sample its trace, the request is recorded in a trace of its own, linked to the caller's span, so the caller's trace stays unsampled. If your app already propagates with OpenTelemetry, that stays as it is, and HTTP calls are traced only where your own setup does it.
- Requests are named after their route: `GET /orders/{id}` is `api.orders.get_id`, and `GET /api/v1/orders/{id}` is `api.api_v1_orders.get_id`.
- With masked sharing, step and route names are replaced by codes before anything is sent. Set `ANOSYS_MASK_KEY` to a secret of your own, the same for the app and the `map` command; without it the app id is the key. In masked sharing, where the service runs is sent only as cloud provider, platform and region and host architecture and type, never host, pod, namespace, account or function names.
- `ANOSYS_MASK_KEY`, when set, is also the key of the `handoff`, `pickup`, `result` and `outcome(of=...)` hashes (in any sharing mode), so short or guessable ids can't be read back from them. Services that hand work to each other need the same key.
