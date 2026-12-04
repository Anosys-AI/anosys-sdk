<p align="center">
  <a href="https://anosys.ai">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/anosys-ai/anosys-sdk/main/assets/anosys-new-white-darkmode.svg">
      <img src="https://raw.githubusercontent.com/anosys-ai/anosys-sdk/main/assets/anosys-new-black-lightmode.svg" alt="Anosys.ai" width="240">
    </picture>
  </a>
</p>

# anosys-sdk-claude-agents

AnoSys SDK for the Claude Agent SDK (Node.js): trace agent runs, tools, subagents, tokens and cost, and send them to [AnoSys](https://anosys.ai).

## Installation

```bash
npm install anosys-sdk-claude-agents @anthropic-ai/claude-agent-sdk
```

## Quick Start

```javascript
import { query } from '@anthropic-ai/claude-agent-sdk';
import { AnosysClaudeAgentsLogger, wrapQuery } from 'anosys-sdk-claude-agents';

new AnosysClaudeAgentsLogger();
const tracedQuery = wrapQuery(query);

for await (const message of tracedQuery({
  prompt: 'List the files in this folder',
  options: { allowedTools: ['Bash', 'Read'] },
})) {
  console.log(message);
}
```

ES module exports cannot be patched, so wrap `query` once with `wrapQuery`. The returned Query keeps all its methods (`interrupt()`, `setPermissionMode()`, ...). For other message streams, use `traceMessages(stream, { prompt, options })`.

- **With [xRay](../core/README.md#see-how-your-app-works-xray):** call `xray.init(...)` first, then create the logger. AI calls then appear inside the request that made them.
- **Off switch:** `ANOSYS_ENABLED=false` turns the logger and xRay off. Your app can change it in `process.env` while it runs; if it was off at start, call `xray.init` and create the logger again after turning it on.

## Options

```javascript
new AnosysClaudeAgentsLogger({
  getUserContext: () => ({ session_id: 'abc', token: 'user-token' }),
  agentName: 'support_agent', // gen_ai.agent.name (default "claude_agent")
  captureContent: true,       // prompts, results, tool input/output (default)
  emitLlmSpans: false,        // one chat span per assistant response
  useBatchProcessor: false,
});
```

## What Data is Captured?

Same spans and attributes as the [Python package](../../python/claude_agents/README.md):

- `invoke_agent <agent_name>`: session id, model, prompt, result, total tokens (including cache), cost (`cvn7`)
- `execute_tool <tool>`: tool input, output and errors; subagent calls nest under their `Task` tool span
- `chat <model>` (opt-in): per-response usage

Records are tagged `cvs200 = "ClaudeAgentsTelemetry"`. This package builds on `anosys-sdk-anthropic` for the shared schema, exporter and tracer provider.

## License

Apache-2.0

## Content controls

See the [content-controls reference](../../../docs/DATA_CONTROLS.md) for encryption coverage, default columns, size limits, and limitations. Encryption is opt-in and applies to selected string fields; it does not encrypt the complete record.

Collection follows one level for every AnoSys SDK: `ANOSYS_COLLECTION_LEVEL=full` (default), `metadata` (no prompts, completions or tool data) or `off`, a project `.anosys` file can only lower it, and `ANOSYS_DISABLE=1` stops all sending. Without an API key nothing is sent. Telemetry is sent in the background and never delays your calls. See the [data-collection policy](../../../PRIVACY.md).
