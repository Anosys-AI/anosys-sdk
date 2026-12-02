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
(`anosys.app_id`, `anosys.app_session`, `anosys.node_id`, ...) are also sent in `cvs197`, so they
are kept at the `metadata` collection level.

