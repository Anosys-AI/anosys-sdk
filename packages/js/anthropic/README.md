<p align="center">
  <a href="https://anosys.ai">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/anosys-ai/anosys-sdk/main/assets/anosys-new-white-darkmode.svg">
      <img src="https://raw.githubusercontent.com/anosys-ai/anosys-sdk/main/assets/anosys-new-black-lightmode.svg" alt="Anosys.ai" width="240">
    </picture>
  </a>
</p>

# anosys-sdk-anthropic

AnoSys SDK for Anthropic (Node.js): automatically capture Anthropic (Claude) API calls and send them to [AnoSys](https://anosys.ai).

It exports the OpenTelemetry spans that `@anthropic-ai/sdk` emits natively, so no third-party instrumentor is involved. Records use the same columns as the Python package and the OpenAI integrations.

## Installation

```bash
npm install anosys-sdk-anthropic @anthropic-ai/sdk
```

Requires `@anthropic-ai/sdk>=1.0.0` and Node 18+.

## Quick Start

```javascript
import Anthropic from '@anthropic-ai/sdk';
import { AnosysAnthropicLogger } from 'anosys-sdk-anthropic';

// Once at startup, before creating clients
new AnosysAnthropicLogger();

const client = new Anthropic();
const message = await client.messages.create({
  model: 'claude-sonnet-5-5',
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'Hello!' }],
});
```

- **With [xRay](../core/README.md#see-how-your-app-works-xray):** call `xray.init(...)` first, then create the logger. AI calls then appear inside the request that made them. Pass `openTelemetry: getAnthropicOpenTelemetryOptions()` to the client too, so its calls reach Anosys.
- **Off switch:** `ANOSYS_ENABLED=false` turns the logger and xRay off. Your app can change it in `process.env` while it runs; if it was off at start, call `xray.init` and create the logger again after turning it on.

## Options

```javascript
new AnosysAnthropicLogger({
  getUserContext: () => ({ session_id: 'abc', token: 'user-token' }),
  captureContent: true,     // record prompts and completions (default)
  useBatchProcessor: false,
});
```

`captureContent` sets `ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE=content` when it is not already set; the SDK reads it when a client is constructed. A client given its own `openTelemetry` option uses that instead.

The logger registers a global tracer provider. If your application already registered one, pass ours to the client: `new Anthropic({ openTelemetry: getAnthropicOpenTelemetryOptions() })`. Always use this helper rather than a hand-written `openTelemetry` option: the SDK treats any given option as complete, so `{ tracerProvider }` alone silently switches the client to metadata-only. The helper keeps your `captureContent` choice. Make sure a single `@opentelemetry/api` version is installed (`npm dedupe`), otherwise the SDK cannot see the registered provider.

## What Data is Captured?

Same as the [Python package](../../python/anthropic/README.md): model and request parameters, response id and stop reason, usage (input tokens include cached tokens), prompt-cache tokens (`cvn4`, `cvn5`), extended thinking (`cvb3`), system instructions and messages. Records are tagged `cvs200 = "AnthropicTelemetry"`.

## License

Apache-2.0

## Content controls

See the [content-controls reference](../../../docs/DATA_CONTROLS.md) for encryption coverage, default columns, size limits, and limitations. Encryption is opt-in and applies to selected string fields; it does not encrypt the complete record.

Collection follows one level for every AnoSys SDK: `ANOSYS_COLLECTION_LEVEL=full` (default), `metadata` (no prompts, completions or tool data) or `off`, a project `.anosys` file can only lower it, and `ANOSYS_DISABLE=1` stops all sending. Without an API key nothing is sent. Telemetry is sent in the background and never delays your calls. See the [data-collection policy](../../../PRIVACY.md).
