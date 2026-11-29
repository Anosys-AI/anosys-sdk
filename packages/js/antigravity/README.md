<p align="center">
  <a href="https://anosys.ai">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/anosys-ai/anosys-sdk/main/assets/anosys-new-white-darkmode.svg">
      <img src="https://raw.githubusercontent.com/anosys-ai/anosys-sdk/main/assets/anosys-new-black-lightmode.svg" alt="Anosys.ai" width="240">
    </picture>
  </a>
</p>

# anosys-sdk-antigravity

JavaScript observability integration for Google Antigravity. Collect agent turns, tool activity, commands, changed paths, available model and IDE context, and duration.

The package declares Node.js 18 or later and uses built-in Node.js modules.

## Install

```bash
npm install -g anosys-sdk-antigravity
anosys-antigravity install
anosys-antigravity status
```

The package name is anosys-sdk-antigravity; the executable is anosys-antigravity. A persistent installation keeps the command available when Antigravity invokes it later.

For a non-interactive setup:

```bash
anosys-antigravity install --api-key "your-cc-endpoint-key" --yes
```

A key passed with `--api-key` ends up in your shell history and is visible to other users in `ps`. To keep it off the command line, read it from a file (first line) or from `ANOSYS_API_KEY`:

```bash
anosys-antigravity install --api-key-file ~/.config/anosys/key --yes
# or
read -rs ANOSYS_API_KEY && export ANOSYS_API_KEY && anosys-antigravity install --yes
```

The installer uses `--api-key`, then `--api-key-file`, then `$ANOSYS_API_KEY` (then the older `$ANOSYS_HOOK_APIKEY`), and prints only the last four characters of the key. A key taken from the environment (or, for the Python installers, a `.env` file) that the console resolves to another integration, such as an app-SDK key, is not saved; if the console cannot be reached it is saved with a warning.

Use an AnoSys Claude Code & Codex CLI (CC) endpoint key. Add --workspace for a project-specific configuration.

## Coverage

The runner reads Antigravity PreInvocation and Stop events and the local transcript. Antigravity hooks carry no token counters, so token and cost fields are left out of each record (not sent as 0). This version does not estimate token spend or cost.

## Privacy

By default the hook sends metadata only: ids, timestamps, models, token and cost numbers, durations, tool names, and the project, branch and OS username. Prompts, answers, tool output, commands and file contents are sent only after you accept the [data-collection policy](../../../PRIVACY.md):

```bash
anosys-antigravity privacy          # show the current level and where it comes from
anosys-antigravity privacy full     # read and accept the policy, then send full content
anosys-antigravity privacy off      # keep the hook installed but send nothing
anosys-antigravity doctor           # installed copies, the active hook and local files
anosys-antigravity purge            # delete the local queue and logs
```

The hook reads only the session that just ended, never earlier history, and its log holds ids and sizes only. The old `--redaction` flag and `REDACTION=true` still work and mean `metadata`. See [content controls](../../../docs/DATA_CONTROLS.md) for the 10 MB request limit, retries and encryption.

See the [complete setup guide](../../../docs/ANTIGRAVITY.md), [variables reference](../../../docs/ANTIGRAVITY_VARIABLES.md), and [content controls](../../../docs/DATA_CONTROLS.md) for configuration paths, environment precedence, diagnostics, and limitations.

## Anosys.ai MCP server and skill

Let Antigravity read your Anosys.ai workspace (architecture, problems, evals, traces and read-only SQL) through the Anosys.ai MCP server, and install the `anosys-platform-intelligence` skill. Create an MCP key (`ak_mcp_...`) in the [Console](https://console.anosys.ai) under **My Profile → MCP Keys**; your ingestion key does not work here.

```bash
export ANOSYS_MCP_API_KEY=ak_mcp_...

# Add it when you install the hook
anosys-antigravity install --api-key YOUR_INGESTION_KEY --with-mcp -y

# Or on its own
anosys-antigravity mcp install -y
anosys-antigravity mcp status
anosys-antigravity mcp uninstall
```

Antigravity cannot read the key from the environment, so the server always goes in your user config (`~/.gemini/config/mcp_config.json`); `--workspace` only puts the skill in the project. Use `--skill-only` to install just the skill. All options and other tools: [anosys-sdk-mcp](https://github.com/Anosys-AI/anosys-sdk/blob/main/packages/js/mcp/README.md).

## License

[Apache License 2.0](LICENSE).
