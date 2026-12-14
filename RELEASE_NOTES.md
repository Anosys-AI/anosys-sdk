<p align="center">
  <a href="https://anosys.ai">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/anosys-new-white-darkmode.svg">
      <img src="assets/anosys-new-black-lightmode.svg" alt="Anosys.ai" width="240">
    </picture>
  </a>
</p>

# Release notes

## Anosys.ai SDK 2.6.0 — December 2026

xRay (`anosys-sdk-core`, Python and JavaScript):

- **Requests continue the caller's trace.** A request that arrives with a valid W3C `traceparent` header (and `tracestate`) is now recorded in the caller's trace, as a child of the caller's span, so a call from one of your services to another shows as one trace. This works with FastAPI, Starlette, Flask and Django in Python, and with `xray.middleware()` for Express in JavaScript. It happens whether or not propagation is on: `ANOSYS_PROPAGATE` (or `propagate` in `init`) still only decides whether your outgoing calls carry headers. A caller's decision not to sample its trace is respected: the request is still recorded, in a trace of its own that links to the caller's span, and nothing downstream is told to sample the caller's trace. A missing or malformed header starts a new trace, as before.
- **Handoff and result hashes match in every setup.** `xray.handoff`, `xray.pickup`, `xray.result` and `xray.outcome(of=...)` now always key their hash with your app id (the one given to `xray.init`, or `ANOSYS_APP_ID`), whether xRay made the OpenTelemetry setup or your app has its own. Before, the default setup used an empty key, so the two ends of a handoff could fail to match across setups. Python and JavaScript make the same hash for the same app id and id. When `ANOSYS_MASK_KEY` is set, it is the key instead of the app id, so a short or guessable id (a job number, an order number) can't be read back from its hash; services that hand work to each other need the same key. Hashes made by 2.5.0 will not match hashes made by this release, so during a rolling upgrade a handoff between an old and a new instance is not matched.
- **Maps of several services.** A link in `anosys-map.json` may now point to a step that is in another service's map (a call or handoff to that service) when it names that service: `"service": "billing"`. `map` prints a `NOTE` for it. A link to a step that is in neither map is still an error, so a mistyped step id is caught, and a link whose starting step is not in the map still has to be fixed.
- **Where a service runs.** Records now keep the cloud, Kubernetes and serverless resource fields (`cloud.*`, `k8s.*`, `faas.*`) and `host.name`, `host.id`, `host.arch` and `host.type`. Other host fields, such as addresses, are still left out. With masked sharing only the cloud provider, platform and region and the host architecture and type are kept: no host, pod, namespace, account, resource or function names.
- **`xray.caught("EmbedTimeout")`.** `caught` also accepts an error type name as text. It is kept when it is a plain name, like a class name; anything else is left out, as before. Pass only a type name, never a value such as an id.

## Anosys.ai SDK 2.5.0 — December 2026

xRay (`anosys-sdk-core`, Python and JavaScript):

- **Work that was wrong though nothing failed.** `xray.outcome(ok=False, reason="wrong_answer")` (JavaScript: `xray.outcome({ ok: false, reason: 'wrong_answer' })`) in a step that finds its own result wrong, out of date or rejected ends the step as failed, so it counts with the other failures. `ok=True` records a good result.
- **Verdicts that arrive later.** `xray.result(id)` in the step that produced a result, and `xray.outcome(ok=False, reason="corrected", of=id)` where a user, a check or an evaluation later judges it, even in another request. The verdict is counted against the step that produced the result. Only a keyed hash of the id and short labels are kept.
- **Why a step failed.** A failed step now also keeps the error's own short code (`error.code`, such as `ECONNRESET` or `revision_conflict`) when the error has one, so a refused request can be told apart from an outage. Never the message.

## Anosys.ai SDK 2.4.1 — December 2026

- **Nothing written to disk by default** (JavaScript `anosys-sdk-core`). Keeping records that a `process.exit()` cut off, for the app's next start, is now opt-in: set `ANOSYS_SPOOL=1` to turn it on (`ANOSYS_SPOOL_DIR` moves it). In 2.4.0 it was on by default.
- Python `anosys-sdk-core` 2.4.1 has no changes; its version matches JavaScript.

## Anosys.ai SDK 2.4.0 — December 2026

xRay (`anosys-sdk-core`, Python and JavaScript):

- **Errors a step hides.** `xray.caught(error)` in an `except`/`catch` block counts an error the step recovered from (a fallback, a default value), with its class name only. The step still ends as OK.
- **How much work a step did.** `xray.loop(items)` counts loop turns as one number, and `xray.measure(size=..., iterations=...)` records sizes; counts only.
- **Forced-failure runs.** `ANOSYS_FAULT_TEST=1` labels every step of a run whose failures are on purpose (the `anosys.fault_test` field, kept since 2.3.1, is now set for you).
- **Which thread or task ran a step** (`thread.id`, and the asyncio task in Python), for work that runs in parallel.
- These values are kept at every collection level.
- **Steps that report failure in their result.** A step that returns a plain object or dict with `ok: false`, `success: false` or `status` `fail`/`failed`/`error` now ends as failed, with only the error's class or code kept.
- **Queued work.** `xray.handoff(id)` where work is queued (a job, a message, a scheduled task) and `xray.pickup(id)` in the step that runs it show work that never started and how long work waits. Only a keyed hash of the id is kept.
- **Background work on purpose.** Links in `anosys-map.json` can use the `spawns_async` type, so work a step starts and does not wait for is not reported as left running.
- **Model calls over plain HTTP** (JavaScript). Calls to known model providers made with `fetch`, or through your own gateway, are recorded as AI calls with provider, model and token counts. Embeddings and reranks report only the token counts the provider gives.
- **Bun and Deno** (JavaScript). Outgoing calls are traced, and `doctor` names the runtime instead of the Node.js version it emulates.
- **No lost records** (JavaScript). Records are no longer dropped while ingestion is slow, and `flush` waits for the send. Steps still open at `process.exit()` end there, and records not sent yet are kept in a private file under `~/.anosys/xray-spool` that the next start sends (`ANOSYS_SPOOL=0` turns this off, `ANOSYS_SPOOL_DIR` moves it; off by default from 2.4.1).
- An AI call's provider, model and token counts are kept at the `metadata` collection level.

Upgrade `anosys-sdk-core` to 2.4.0. The OpenAI, OpenAI Agents, Anthropic and Claude Agents integrations already accept it.

## Anosys.ai SDK 2.3.2 — December 2026

- **Prompt fingerprints use your encryption keys** (`anosys-sdk-core`, Python and JavaScript). With `ANOSYS_ENCRYPTION_KEY` set, the one-way fingerprints of the prompt and system instructions are keyed with the same passphrase and workspace salt as field encryption, so only your team can match a prompt against them. Repeated prompts are still found. Without a key they stay plain SHA-256.

Upgrade `anosys-sdk-core` to 2.3.2; the OpenAI, OpenAI Agents and Anthropic integrations 1.3.1 and 1.2.1 already accept it.

## Anosys.ai SDK 2.3.1 — December 2026

Fixes so xRay works fully at the `metadata` collection level, where no prompt or answer text is recorded.
Publish `anosys-sdk-core` 2.3.1 first: the packages below need it.

- **xRay keeps its structure fields at every collection level** (`anosys-sdk-core`). Fault tests, outcomes, conditions, map roles, budgets, sizes and loop counts, HTTP status codes, and prompt and schema names are kept as short values, so xRay checks no longer go quiet at `metadata`.
- **Prompt fingerprints without prompt text** (`anosys-sdk-core`). Model calls carry a one-way hash of the prompt and of the system prompt, plus the input length, so repeated and oversized prompts are found without recording what they say.
- **The app map takes `role`, `budget_ms`, `complexity`, `parallel_group` and `match_keys`** (`anosys-sdk-core`).
- **Provider response ids are no longer reported as error messages** (OpenAI, OpenAI Agents, Anthropic). They are kept as the response id.
- **Cached input tokens from OpenAI are recorded** (`anosys-sdk-openai`).

| Package | Python | JavaScript |
| --- | --- | --- |
| Core | `anosys-sdk-core` 2.3.1 | `anosys-sdk-core` 2.3.1 |
| OpenAI | `anosys-sdk-openai` 1.3.1 | `anosys-sdk-openai` 1.3.1 |
| OpenAI Agents | `anosys-sdk-openai-agents` 1.3.1 | `anosys-sdk-openai-agents` 1.3.1 |
| Anthropic | `anosys-sdk-anthropic` 1.2.1 | `anosys-sdk-anthropic` 1.2.1 |

## Anosys.ai SDK 2.3.0 — December 2026

Publish `anosys-sdk-core` 2.3.0 first: the packages below need its new functions.

- **xRay: see how your app works with a few lines of code** (`anosys-sdk-core`, Python and JavaScript). `xray.init` traces requests, `xray.step` and `xray.decision` mark the steps that matter, and a command checks the setup and sends the app map. See the [Python](packages/python/core/README.md) and [JavaScript](packages/js/core/README.md) guides.
- **`ANOSYS_DRY_RUN=true`** lets test suites run with every integration on while nothing is sent.
- **`ANOSYS_ENABLED=false`** switches xRay and the AI integrations off, also while the app runs.
- **Uploads to Anosys are no longer traced** by the app's own HTTP instrumentation.
- **xRay tells processes apart.** Every record carries `service.instance.id`, a random id per process (new after a fork), so traffic from several workers or hosts can be counted separately.

| Package | Python | JavaScript |
| --- | --- | --- |
| Core | `anosys-sdk-core` 2.3.0 | `anosys-sdk-core` 2.3.0 |
| OpenAI | `anosys-sdk-openai` 1.3.0 | `anosys-sdk-openai` 1.3.0 |
| OpenAI Agents | `anosys-sdk-openai-agents` 1.3.0 | `anosys-sdk-openai-agents` 1.3.0 |
| Anthropic | `anosys-sdk-anthropic` 1.2.0 | `anosys-sdk-anthropic` 1.2.0 |
| Claude Agent SDK | `anosys-sdk-claude-agents` 1.2.0 | `anosys-sdk-claude-agents` 1.2.0 |

## OpenAI integrations 1.2.0 — November 2026

`anosys-sdk-openai` and `anosys-sdk-openai-agents` 1.2.0, Python and JavaScript:

- **OpenAI-compatible endpoints are labelled correctly.** When the OpenAI client talks to another provider (a gateway, a cloud deployment, a self-hosted server), records now carry that provider, the model family and a matching source tag instead of OpenAI. See [docs/MAPPINGS.md](docs/MAPPINGS.md) for the values. Calls to OpenAI itself keep their existing source tag.
- **Token counts are no longer overwritten.** Cache and reasoning sub-counts could replace the input or output token count; the total is now derived from input and output when a span has none.
- **Duration and token-usage metrics are recorded (JavaScript).** The instrumentation now registers the meter provider, so its histograms are created.
- **Broader test coverage** across all packages, including a shared provider/model table run by both languages.

| Package | Python | JavaScript |
| --- | --- | --- |
| OpenAI | `anosys-sdk-openai` 1.2.0 | `anosys-sdk-openai` 1.2.0 |
| OpenAI Agents | `anosys-sdk-openai-agents` 1.2.0 | `anosys-sdk-openai-agents` 1.2.0 |

## Anosys.ai SDK 2.2.0 — November 2026

Fixes and hardening for the coding-assistant hooks. Publish `anosys-sdk-core` 2.2.0 first: the hook packages below need its new functions.

- **Correct costs for current Claude models.** Opus 4.x/5.x, Sonnet 4.x/5.x, Haiku 4.5/5.5 and Fable/Mythos 5.x are priced from Anthropic's list prices, dated and Bedrock/Vertex ids included; 5-minute and 1-hour cache writes are priced separately. An unknown model gets no cost instead of Sonnet 3.5 rates, and a record with no new tokens no longer repeats the message cost.
- **The API key stays out of URLs.** Keys are resolved with a POST (JSON body); consoles without it get the old GET once.
- **Install without the key on the command line.** `--api-key-file <path>` or `$ANOSYS_API_KEY`; the full key is never printed. A key from the environment that belongs to another integration is not saved. Reinstalling without a key keeps the installed one.
- **Claude Code OTel export (`--otel-key`).** Adds the traces flag, leaves your own collector alone, and `install --no-otel` / `uninstall` restore exactly what it replaced. `status` shows an OTel-only install.
- **The npx fallback hook command is pinned** to the version that installed it.
- **Antigravity** no longer sends token and cost fields as 0 when they are unknown.

| Package | Python | JavaScript |
| --- | --- | --- |
| Core | `anosys-sdk-core` 2.2.0 | `anosys-sdk-core` 2.2.0 |
| Claude Code | `anosys-claude-code` 0.5.0 | `anosys-sdk-claude-code` 0.5.0 |
| Codex | `anosys-codex` 0.4.0 | `anosys-sdk-codex` 0.4.0 |
| Antigravity | `anosys-antigravity` 0.4.0 | `anosys-sdk-antigravity` 0.4.0 |

## Codex 0.3.2 — November 2026

`anosys-codex` 0.3.2 (Python) and `anosys-sdk-codex` 0.3.2 (JavaScript):

- **No double notifications.** The Codex app's Computer Use notifier can wrap `notify` again after Anosys has chained it, so the same notifier sat both before and after the Anosys hook and ran twice per turn. The hook now skips a chained notifier that already called it, and `install` flattens such a chain to a single copy.

## Anosys.ai SDK 2.1.1 — November 2026

A fix for the coding-assistant hooks. Upgrade if you use Claude Code, Codex or Antigravity tracking.

- **Large backlogs are no longer dropped.** Ingestion accepts at most 1,000 records per request, but the hooks only limited requests by size. A first run on a long session, or any run with more than 1,000 new records, was rejected with 413 and the records were dropped. Requests now hold at most 1,000 records (`ANOSYS_MAX_BATCH_RECORDS` changes it), and a request rejected with 413 is split in half and retried instead of dropped.

- **Codex's own telemetry.** `anosys-codex install --otel-key KEY` now sets up Codex's OpenTelemetry export (logs, traces and metrics) the way `anosys-claude-code --otel-key` does for Claude Code, with prompt logging off. The `[otel]` section is checked before it is written, an existing `[otel]` of your own is never changed, and `uninstall` removes it.

| Package | Python | JavaScript |
| --- | --- | --- |
| Core | `anosys-sdk-core` 2.1.1 | `anosys-sdk-core` 2.1.1 |
| Claude Code | `anosys-claude-code` 0.4.1 | `anosys-sdk-claude-code` 0.4.1 |
| Codex | `anosys-codex` 0.3.1 | `anosys-sdk-codex` 0.3.1 |
| Antigravity | `anosys-antigravity` 0.3.1 | `anosys-sdk-antigravity` 0.3.1 |

## Anosys.ai SDK 2.1 — November 2026

This release lets coding agents read your Anosys.ai workspace. Nothing changes for applications that use the SDKs; only the coding-assistant packages gain new commands.

### Anosys.ai MCP server and skill

- **New package, `anosys-sdk-mcp` (npm).** `npx -y anosys-sdk-mcp install --target all` registers the read-only Anosys.ai MCP server (`https://console.anosys.ai/mcp`) and installs the `anosys-platform-intelligence` skill for Claude Code, Codex, Antigravity and Cursor. `status` and `uninstall` undo or check it. See the [guide](packages/js/mcp/README.md).
- **New `mcp` command in the hook CLIs.** `anosys-claude-code`, `anosys-codex` and `anosys-antigravity` (Python and JavaScript) gain `mcp install|status|uninstall`, and `install` accepts `--with-mcp` to set it up together with the hook.
- **Separate key.** The MCP server takes an MCP key (`ak_mcp_...`) created in the Console under **My Profile → MCP Keys**. Ingestion keys are rejected. The key comes from `--mcp-key`, `ANOSYS_MCP_API_KEY` or a prompt that does not echo it.
- **No keys in project files.** With `--workspace`, the project config refers to `ANOSYS_MCP_API_KEY` instead of holding the key, so it is safe to commit. Antigravity cannot read the key from the environment, so its server always goes in the user config. User configs are written readable only by you, with a backup of the previous file.

### Other changes

- **Non-interactive Claude Code install.** `anosys-claude-code install` (Python and JavaScript) accepts `-y` / `--yes`, like the Codex and Antigravity installers: it skips the prompts and updates `~/.claude/settings.json`.

### Versions

| Package | Python | JavaScript |
| --- | --- | --- |
| Core | `anosys-sdk-core` 2.1.0 | `anosys-sdk-core` 2.1.0 |
| Claude Code | `anosys-claude-code` 0.4.0 | `anosys-sdk-claude-code` 0.4.0 |
| Codex | `anosys-codex` 0.3.0 | `anosys-sdk-codex` 0.3.0 |
| Antigravity | `anosys-antigravity` 0.3.0 | `anosys-sdk-antigravity` 0.3.0 |
| MCP installer | — | `anosys-sdk-mcp` 0.1.0 (new) |

The coding-assistant packages need core 2.1.0. The OpenAI, OpenAI Agents, Anthropic and Claude Agent SDK packages are unchanged.

## Anosys.ai SDK 2.0 — November 2026

This release changes what the SDKs collect by default and gives users and developers more control over it. The coding-tool hooks now send metadata only until the user opts in. Every package shares one collection-level setting, and encryption covers all content fields. Read the upgrade notes before rolling it out.

### Upgrade notes

- **The coding-tool hooks send metadata only by default.** This applies to Claude Code, Codex and Antigravity. After upgrading, records keep ids, timing, models, tokens and cost, but no prompts, answers, tool input or output, commands or file contents. To keep collecting content, each user runs `<tool> privacy full` and accepts the [data collection policy](PRIVACY.md). Dashboards built on hook content will be empty until they do.
- **Every package needs `anosys-sdk-core` 2.0.0.** Upgrade it together with the other packages; on npm it is a new package that every JavaScript package now depends on.
- **Run `install` again for each coding tool after upgrading.** The hook command now uses absolute paths. The old command forms are still recognised, so uninstall keeps working.
- **`ANOSYS_API_URL` now overrides the key.** When it is set, records go to that URL and the key is not resolved. Leave it unset unless you run your own ingestion endpoint.
- **Encryption covers more columns.** With `ANOSYS_ENCRYPTION_KEY` set, every column outside the metadata allowlist is encrypted, not just a fixed list. Queries that read content columns need the passphrase to decrypt them. `ANOSYS_ENCRYPTED_COLUMNS` still replaces the selection.
- **Claude Code columns changed.** `cvs90` now holds the commands run and `cvs91` the files written, as in Codex and Antigravity.
- **Python reads less from `.env`.** Only `ANOSYS_API_KEY`, `ANOSYS_API_URL` and `ANOSYS_RESOLVER_URL` are read, and they never overwrite variables already set.
- **Old redaction settings now mean `metadata`.** `REDACTION=true` and the installers' `--redaction` flag still work.

### Collection levels

There are three levels: `off`, `metadata` and `full`. Every record says which one applied, in `cvs198`:

| Record | `cvs198` |
| --- | --- |
| Hook record at `full`, policy accepted | `full;2026-11-09` (the policy version) |
| Hook record at `metadata` | `metadata;none` |
| Application SDK record | `full;app` or `metadata;app` |

- **Coding-tool hooks.** Set the level per user with `<tool> privacy off|metadata|full`, for example `anosys-claude-code privacy full`. `full` requires accepting the policy.
- **Application SDKs** (OpenAI, OpenAI Agents, Anthropic, Claude Agent SDK and the decorators). These default to `full`, because the developer chooses what their own application sends. Lower it with `capture_content=False` / `captureContent: false` or `ANOSYS_COLLECTION_LEVEL=metadata`.
- **What can lower the level.** `ANOSYS_DISABLE=1` turns everything off. A project `.anosys` file with `level=off` or `level=metadata` applies to that folder and its subfolders. `ANOSYS_COLLECTION_LEVEL` and `REDACTION=true` can also lower it. None of these can raise the level.
- **Antigravity workspace files** (`.agents/anosys-env.json`). These can lower the level too. They cannot change the endpoint, and they cannot replace the user's own API key.
- **What `metadata` sends.** Only numbers, booleans and an allowlist of descriptive columns. A new field stays out until someone adds it to the list.
- **Secret scrubbing at `full`.** Strings that look like credentials are replaced with `[SECRET]`, for example API keys, GitHub and GitLab tokens, private keys, JWTs and passwords in URLs.
- **User context.** The context passed with `get_user_context` is stored only in `cvs5`. It is dropped at `metadata` and encrypted at `full` when a key is set.
- **Turning collection back on.** Claude Code never sends turns written while collection was off.

### Encryption

- **Format.** `enc2:` values use PBKDF2-HMAC-SHA256 (600,000 iterations) and deterministic AES-256-GCM. The same value always encrypts the same way within a workspace, so `GROUP BY` and joins still work.
- **JSON columns.** Encrypted values are stored as a JSON string, so the column stays valid JSON.
- **Failures.** If encryption fails, the column is dropped rather than sent in clear.

Details and a test vector are in [DATA_CONTROLS.md](docs/DATA_CONTROLS.md).

### Reliability

**Application SDKs**
- **Non-blocking sends.** Records go out in the background, so an instrumented call never waits on AnoSys. When the queue is full, records are dropped with a single warning.
- **No key, no traffic.** Without an API key nothing is sent. There is no fallback endpoint.

**Coding-tool hooks**
- **Retries.** Hooks retry only timeouts, connection errors, 408, 429 and 5xx. Retries come from a local queue capped at 24 hours, 5 attempts and 50 MB. A 401 or 403 pauses collection for 6 hours.
- **Bounded run time.** A hook run spends at most `ANOSYS_HOOK_TIME_BUDGET` seconds sending (default 20).
- **Level changes apply to the queue.** Queued records are filtered again to the level in force when they are retried.
- **The coding tool never fails.** Errors are logged by type only and the hook exits normally.

**Both**
- **Request size.** Requests stay under 10 MB (`ANOSYS_MAX_BATCH_BYTES`). Oversized records have their largest content fields cut, with a marker showing the original size.

### Integrations

- **OpenAI (JavaScript).**
  - Prompts and answers are now captured at `full`, including in apps that load `openai` with ESM `import`.
  - AnoSys no longer registers a process-wide OpenTelemetry logger, so the app's own logging is unaffected, and prompts are never copied into the app's logs.
  - `patchOpenAI(client)` covers clients created before the logger.
- **Exporters.** Each exporter now handles only its own spans. Other spans on a shared tracer provider are left alone.
- **Codex installer.** A `notify` setting written over several lines is now handled. An existing notifier is kept and called after AnoSys.
- **Installers.** Hooks now use absolute paths. When the installer runs from the npx cache, the hook falls back to the installed command or `npx -y <package>`. Backups and state files are readable only by the user.
- **Claude Code on Windows.** The JavaScript hook now reads its input correctly on Windows.
- **Decorators (Python).** `@anosys_logger` now supports generator functions as well as sync, async and async-generator functions.

### Examples

New notebooks:
- [Core decorators](examples/anosys_core_decorators_poc.ipynb)
- [LangChain with OpenAI tools](examples/anosys_langchain_agentic_poc.ipynb)
- [OpenRouter through LangChain](examples/anosys_openrouter_agentic_poc.ipynb)

The OpenAI, Anthropic and Claude Agent SDK notebooks were updated for this release.

### Versions

| Package | Python | JavaScript | Previous (Py / JS) |
| --- | --- | --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logos/anosys-dark.svg"><img src="assets/logos/anosys-light.svg" width="16" height="16" alt=""></picture> Core | `anosys-sdk-core` 2.0.0 | `anosys-sdk-core` 2.0.0 (new on npm) | 1.1.0 / — |
| <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logos/openai-dark.svg"><img src="assets/logos/openai-light.svg" width="16" height="16" alt=""></picture> OpenAI | `anosys-sdk-openai` 1.1.0 | `anosys-sdk-openai` 1.1.0 | 1.0.14 / 1.0.12 |
| <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logos/openai-dark.svg"><img src="assets/logos/openai-light.svg" width="16" height="16" alt=""></picture> OpenAI Agents | `anosys-sdk-openai-agents` 1.1.0 | `anosys-sdk-openai-agents` 1.1.0 | 1.0.13 / 1.0.12 |
| <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logos/anthropic-dark.svg"><img src="assets/logos/anthropic-light.svg" width="16" height="16" alt=""></picture> Anthropic | `anosys-sdk-anthropic` 1.1.0 | `anosys-sdk-anthropic` 1.1.0 | 1.0.0 / 1.0.0 |
| <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logos/claude-dark.svg"><img src="assets/logos/claude-light.svg" width="16" height="16" alt=""></picture> Claude Agent SDK | `anosys-sdk-claude-agents` 1.1.0 | `anosys-sdk-claude-agents` 1.1.0 | 1.0.0 / 1.0.0 |
| <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logos/claude-dark.svg"><img src="assets/logos/claude-light.svg" width="16" height="16" alt=""></picture> Claude Code | `anosys-claude-code` 0.3.0 | `anosys-sdk-claude-code` 0.3.0 | 0.2.9 / 0.2.6 |
| <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logos/openai-dark.svg"><img src="assets/logos/openai-light.svg" width="16" height="16" alt=""></picture> Codex | `anosys-codex` 0.2.0 | `anosys-sdk-codex` 0.2.0 | 0.1.1 / 0.1.0 |
| <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logos/google-dark.svg"><img src="assets/logos/google-light.svg" width="16" height="16" alt=""></picture> Antigravity | `anosys-antigravity` 0.2.0 | `anosys-sdk-antigravity` 0.2.0 | 0.1.0 / 0.1.0 |
