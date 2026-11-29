#!/usr/bin/env node
/**
 * CLI entry point for anosys-antigravity (JavaScript).
 */

const readline = require('readline');
const {
  METADATA,
  applyInstallMcpOptions,
  cmdPrivacy,
  argValueError,
  cmdPurge,
  missingArgValue,
  effectiveLevel,
  isEnvKeySource,
  maskKey,
  parseMcpCliArgs,
  resolveInstallApiKey,
  vetEnvApiKey,
  printDoctor,
  promptHidden,
  runMcpSubcommand,
  writeConsent,
} = require('anosys-sdk-core');
const {
  HOOK_NAME,
  HOOK_COMMAND,
  DEFAULT_INGESTION_URL,
} = require('./constants');
const {
  getHooksPath,
  getEnvPath,
  loadJson,
  backup,
  hasAnosysHook,
  updateHooksConfig,
  readEnvConfigKey,
  removeHooksConfig,
  updateEnvConfig,
  removeEnvConfig,
  validateApiKey,
  checkApiKey,
} = require('./installer');

function promptUser(query) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise(resolve => rl.question(query, ans => {
    rl.close();
    resolve(ans.trim());
  }));
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-y' || a === '--yes') {
      args.yes = true;
    } else if (a === '--redaction') {
      args.redaction = true;
    } else if (a === '--no-redaction') {
      args.noRedaction = true;
    } else if (a === '--workspace') {
      args.workspace = true;
    } else if (a === '--api-key') {
      args.apiKey = argv[++i];
    } else if (a === '--api-key-file') {
      args.apiKeyFile = argv[++i];
    } else if (a.startsWith('--api-key-file=')) {
      args.apiKeyFile = a.slice('--api-key-file='.length);
    } else if (a === '--endpoint-url') {
      args.endpointUrl = argv[++i];
    } else if (a === '--with-mcp' || a === '--with-skill' || a === '--skill-only' || a === '--no-skill') {
      // parsed via mcpOpts below
    } else if (a === '--mcp-key' || a === '--mcp-url') {
      i++;
    } else if (a.startsWith('--mcp-key=') || a.startsWith('--mcp-url=')) {
      // parsed via mcpOpts below
    } else if (a.startsWith('--api-key=')) {
      args.apiKey = a.slice('--api-key='.length);
    } else if (a.startsWith('--endpoint-url=')) {
      args.endpointUrl = a.split('=')[1];
    } else if (a === '-h' || a === '--help' || a === 'help') {
      args.help = true;
    } else if (!a.startsWith('-')) {
      args._.push(a);
    }
  }
  args.mcpOpts = parseMcpCliArgs(argv);
  args.rawArgv = argv;
  return args;
}

async function cmdInstall(args) {
  const missing = missingArgValue(args.rawArgv || [], ['--api-key', '--api-key-file']);
  if (missing) {
    process.exitCode = argValueError('anosys-antigravity install', missing);
    return;
  }
  console.log('\nAnoSys Google Antigravity Hook Installer (JavaScript)');
  console.log('='.repeat(48));

  const yes = Boolean(args.yes);
  const workspace = Boolean(args.workspace);
  const hooksPath = getHooksPath(workspace);
  const envPath = getEnvPath(workspace);

  let apiKey;
  let keySource;
  try {
    ({ key: apiKey, source: keySource } = resolveInstallApiKey({
      flag: args.apiKey || (args._[1] && !args._[1].startsWith('-') ? args._[1] : null),
      file: args.apiKeyFile,
    }));
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exitCode = 1;
    return;
  }
  if (apiKey && keySource !== '--api-key') console.log(`Using the logs API key from ${keySource} (${maskKey(apiKey)}).`);
  // A key from the environment may be another integration's: check it before saving it.
  let keyChecked = false;
  if (apiKey && isEnvKeySource(keySource)) {
    ({ key: apiKey, checked: keyChecked } = await vetEnvApiKey({ key: apiKey, source: keySource, check: (k) => checkApiKey(k, 'cc') }));
  }
  if (!apiKey && !yes) {
    apiKey = await promptUser('AnoSys API key for logs (leave blank to skip): ');
  }

  if (apiKey && !keyChecked) {
    console.log('Validating Logs API key...');
    const isValid = await validateApiKey(apiKey, 'cc');
    if (!isValid) {
      console.log('⚠️  Warning: Logs API key validation failed: key does not belong to a CC (Claude Code / Codex / Antigravity) pixel or is invalid.');
    } else {
      console.log('✅ Logs API key is valid (CC pixel).');
    }
  }

  const endpointUrl = args.endpointUrl || process.env.ANOSYS_HOOK_ENDPOINT_URL || DEFAULT_INGESTION_URL;

  let autoUpdate = true;
  if (!yes) {
    const choice = (await promptUser(`Update ${hooksPath}? (Y/n): `)).toLowerCase();
    autoUpdate = choice !== 'n';
  }

  if (args.redaction) {
    writeConsent(METADATA, 'install --redaction');
  }

  if (autoUpdate) {
    console.log(`\nUpdating ${hooksPath} ...`);
    const backupPath = backup(hooksPath);
    updateHooksConfig(hooksPath, HOOK_COMMAND);
    // No new key: keep the one already installed, never wipe it.
    let keptKey = false;
    if (!apiKey && readEnvConfigKey(envPath)) {
      apiKey = readEnvConfigKey(envPath);
      keptKey = true;
    }
    updateEnvConfig(envPath, { apiKey, endpointUrl });

    if (backupPath) {
      console.log(`  Backed up original settings -> ${backupPath}`);
    }
    console.log(`  Hook '${HOOK_NAME}' registered for events: PreInvocation, Stop`);
    console.log(`  Ingestion URL: ${endpointUrl}`);
    if (keptKey) {
      console.log(`  Logs API key: kept the existing key (${maskKey(apiKey)})`);
    } else if (apiKey) {
      const masked = maskKey(apiKey);
      console.log(`  Logs API key: ${masked}`);
    }
    const { level, source } = effectiveLevel();
    console.log(`  Collecting: ${level} (from ${source})`);
    console.log('\n✅ Antigravity hook installed successfully.');
    console.log('\nBy default only metadata is sent (no prompts, answers, commands or files).');
    console.log('To send full content, accept the data-collection policy: anosys-antigravity privacy full\n');
    await applyInstallMcpOptions({
      harness: 'antigravity',
      ...(args.mcpOpts || {}),
      workspace,
      promptFn: promptHidden,
    });
  } else {
    console.log('\n================================================================');
    console.log(`Add the following to your ${hooksPath} file:`);
    const sample = {
      [HOOK_NAME]: {
        PreInvocation: [{ type: 'command', command: `${HOOK_COMMAND} pre_invocation`, timeout: 30 }],
        Stop: [{ type: 'command', command: `${HOOK_COMMAND} stop`, timeout: 30 }],
      },
    };
    console.log(JSON.stringify(sample, null, 2));
    console.log(`\nAnd create ${envPath} with:`);
    const envSample = {
      ANOSYS_HOOK_APIKEY: apiKey ? '<your logs API key>' : '',
      ANOSYS_HOOK_ENDPOINT_URL: endpointUrl,
    };
    console.log(JSON.stringify(envSample, null, 2));
    console.log('================================================================\n');
  }
}

function cmdUninstall(args) {
  console.log('\nAnoSys Google Antigravity Hook Uninstaller (JavaScript)');
  console.log('='.repeat(48));

  const workspace = Boolean(args.workspace);
  const hooksPath = getHooksPath(workspace);
  const envPath = getEnvPath(workspace);

  const backupPath = backup(hooksPath);
  const removedHook = removeHooksConfig(hooksPath);
  const removedEnv = removeEnvConfig(envPath);

  if (backupPath) {
    console.log(`  Backed up settings -> ${backupPath}`);
  }
  if (removedHook) {
    console.log(`  Removed '${HOOK_NAME}' from ${hooksPath}`);
  } else {
    console.log(`  No '${HOOK_NAME}' entry found in ${hooksPath}`);
  }

  if (removedEnv) {
    console.log(`  Removed ${envPath}`);
  }

  console.log('\n✅ AnoSys Antigravity hook uninstalled successfully.\n');
}

function cmdStatus(args) {
  const workspace = Boolean(args.workspace);
  const hooksPath = getHooksPath(workspace);
  const envPath = getEnvPath(workspace);

  console.log('\nAnoSys Antigravity Hook Status (JavaScript)');
  console.log('='.repeat(48));
  console.log(`Hooks File: ${hooksPath}`);
  console.log(`Env File:   ${envPath}`);

  const data = loadJson(hooksPath);
  if (hasAnosysHook(data)) {
    console.log('\nStatus: ✅ Installed and active in hooks.json');
    const { level, source } = effectiveLevel();
    console.log(`Collecting: ${level} (from ${source})`);
    const block = data[HOOK_NAME] || {};
    console.log(`Events configured: ${Object.keys(block).join(', ')}`);
  } else {
    console.log('\nStatus: ❌ Not registered in hooks.json');
  }

  const envData = loadJson(envPath);
  if (envData.ANOSYS_HOOK_APIKEY !== undefined) {
    console.log('Env file exists: ✅ Yes');
    const key = envData.ANOSYS_HOOK_APIKEY || '';
    if (key) {
      const masked = key.length > 4 ? '*'.repeat(key.length - 4) + key.slice(-4) : '****';
      console.log(`Configured API Key: ${masked}`);
    }
  } else {
    console.log('Env file exists: ❌ No');
  }
  console.log();
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const command = args._[0] || (args.help ? 'help' : 'help');

  if (args.help) {
    if (command === 'install') {
      console.log(`
Usage: anosys-antigravity install [api_key] [options]

Arguments:
  api_key               AnoSys logs API key (optional positional argument)

Options:
  --api-key <key>       AnoSys logs API key (flag; visible in shell history and ps)
  --api-key-file <path> Read the logs API key from a file (first line)
                        Without a key argument or file, $ANOSYS_API_KEY is used, then a prompt
  -y, --yes             Automatic yes to prompts (non-interactive mode)
  --workspace           Target workspace .agents/hooks.json
  --endpoint-url <url>  Custom ingestion endpoint URL
  --with-mcp            Register AnoSys Public MCP server & SKILL.md
  --with-skill          Install portable SKILL.md without requiring MCP key
  --mcp-key <key>       Scoped AnoSys MCP API key (ak_mcp_...)
  --mcp-url <url>       Custom MCP endpoint URL
  -h, --help            Show this help message

Examples:
  npx anosys-sdk-antigravity install --api-key "YOUR_KEY" -y
  npx anosys-sdk-antigravity install "YOUR_KEY" -y
`);
      process.exit(0);
    }
    if (command === 'uninstall') {
      console.log(`
Usage: anosys-antigravity uninstall [options]

Options:
  --workspace           Target workspace .agents/hooks.json
  -h, --help            Show this help message
`);
      process.exit(0);
    }
    if (command === 'status') {
      console.log(`
Usage: anosys-antigravity status [options]

Options:
  --workspace           Check workspace .agents/hooks.json
  -h, --help            Show this help message
`);
      process.exit(0);
    }
  }

  switch (command) {
    case 'install':
      await cmdInstall(args);
      break;
    case 'uninstall':
      cmdUninstall(args);
      break;
    case 'status':
      cmdStatus(args);
      break;
    case 'privacy':
      process.exit(await cmdPrivacy('anosys-antigravity', argv.slice(1)));
      break;
    case 'purge': {
      const h = require('./hookRunner');
      process.exit(await cmdPurge([h.PENDING_FILE, h.LOG_FILE, `${h.LOG_FILE}.1`, `${h.LOG_FILE}.2`, h.PAUSE_FILE], argv.slice(1)));
      break;
    }
    case 'doctor': {
      const h = require('./hookRunner');
      const hooksPath = getHooksPath(Boolean(args.workspace));
      const data = loadJson(hooksPath);
      printDoctor('anosys-antigravity', ['anosys-antigravity'],
        hasAnosysHook(data) ? JSON.stringify(data[HOOK_NAME]) : null,
        { hooks: hooksPath, 'env file': getEnvPath(Boolean(args.workspace)), state: h.STATE_DIR,
          'pending queue': h.PENDING_FILE, log: h.LOG_FILE });
      break;
    }
    case 'run': {
      const { run } = require('./hookRunner');
      await run();
      break;
    }
    case 'mcp': {
      process.exit(await runMcpSubcommand({ defaultHarness: 'antigravity', argv: argv.slice(1), promptFn: promptHidden, cliName: 'anosys-antigravity' }));
      break;
    }
    default:
      console.log(`
Usage: anosys-antigravity <command> [options]

Commands:
  install [api_key]    Install AnoSys hook into hooks.json
  uninstall            Remove AnoSys hook from hooks.json
  status               Check hook installation status
  privacy [level]      Show or change what is collected (off | metadata | full)
  doctor               Show the active hook and local files
  purge                Delete local queued records and logs
  mcp                  Configure AnoSys Public MCP server and SKILL.md
  run [event]          Execute hook handler

Options:
  --api-key <key>       AnoSys API key (or pass as positional argument)
  -y, --yes             Automatic yes to prompts
  --workspace           Target workspace .agents/hooks.json
  --endpoint-url <url>  Custom ingestion endpoint URL
  --with-mcp            Register AnoSys Public MCP server & SKILL.md
  --with-skill          Install portable SKILL.md without requiring MCP key
  --mcp-key <key>       Scoped AnoSys MCP API key (ak_mcp_...)
  --mcp-url <url>       Custom MCP endpoint URL
  -h, --help            Show this help message
`);
      process.exit(args.help ? 0 : 1);
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Fatal CLI error:', err);
    process.exit(1);
  });
}

module.exports = {
  main,
  parseArgs,
};
