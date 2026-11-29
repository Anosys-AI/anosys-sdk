#!/usr/bin/env node
/**
 * CLI entry point for anosys-sdk-claude-code.
 *
 * Commands:
 *   install    Register the AnoSys Stop hook in ~/.claude/settings.json
 *   uninstall  Remove the AnoSys Stop hook from ~/.claude/settings.json
 *   status     Show current hook registration status
 *   privacy    Show or change what is collected (off | metadata | full)
 *   doctor     Show the active hook and local files
 *   purge      Delete local queued records and logs
 *   mcp        Configure AnoSys Public MCP server and SKILL.md
 *   run        Execute the hook (invoked by Claude Code on every Stop event)
 */

'use strict';

const readline = require('readline');
const {
  METADATA,
  applyInstallMcpOptions,
  argValueError,
  missingArgValue,
  cmdPrivacy,
  cmdPurge,
  effectiveLevel,
  isEnvKeySource,
  maskKey,
  resolveInstallApiKey,
  vetEnvApiKey,
  parseMcpCliArgs,
  printDoctor,
  promptHidden,
  runHookSafely,
  runMcpSubcommand,
  writeConsent,
} = require('anosys-sdk-core');
const {
  SETTINGS_PATH,
  loadSettings,
  backup,
  writeAtomic,
  updateEnv,
  removeEnv,
  updateStopHooks,
  removeStopHooks,
  hasAnosysHook,
  getAnosysHookCommand,
  hookCommand,
  validateApiKey,
  checkApiKey,
  existingHookKey,
  OTEL_INGESTION_URL,
  otelEnv,
  loadOtelState,
  saveOtelState,
  otelConflict,
  applyOtelEnv,
  removeOtelEnv,
  hasAnosysOtel,
  claudeCodeVersion,
  otelInheritanceWarning,
} = require('./installer');

const HOOK_COMMAND = hookCommand();
const INGESTION_URL = OTEL_INGESTION_URL;

function prompt(query, defaultVal = '') {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(query, (answer) => {
      rl.close();
      const val = answer.trim();
      resolve(val ? val : defaultVal);
    });
  });
}

async function cmdInstall(args) {
  console.log('\nAnoSys Claude Code Hook Installer');
  console.log('='.repeat(40));

  let apiKey;
  let keySource;
  try {
    ({ key: apiKey, source: keySource } = resolveInstallApiKey({ flag: args.apiKey, file: args.apiKeyFile }));
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exitCode = 1;
    return;
  }
  if (apiKey && keySource !== '--api-key') console.log(`Using the logs API key from ${keySource} (${maskKey(apiKey)}).`);
  // A key from the environment may be another integration's: check it before saving it.
  let keyChecked = false;
  if (apiKey && isEnvKeySource(keySource)) {
    ({ key: apiKey, checked: keyChecked } = await vetEnvApiKey({ key: apiKey, source: keySource, check: (k) => checkApiKey(k, 'claudecode') }));
  }
  if (!apiKey && !args.yes) {
    apiKey = await prompt('AnoSys API key for logs (leave blank to skip): ');
  }
  if (apiKey && !keyChecked) {
    console.log('Validating Logs API key...');
    const isValid = await validateApiKey(apiKey, 'claudecode');
    if (!isValid) {
      console.warn('⚠️  Warning: Logs API key validation failed (invalid key or incompatible type).');
    } else {
      console.log('✅ Logs API key is valid.');
    }
  }

  // OTEL export is opt-in with --otel-key only (it sends Claude Code's own telemetry)
  const otelApiKey = args.otelKey;
  if (otelApiKey) {
    console.log('Validating OTEL API key...');
    const isValid = await validateApiKey(otelApiKey, 'otel');
    if (!isValid) {
      console.warn('⚠️  Warning: OTEL API key validation failed (invalid key or incompatible type).');
    } else {
      console.log('✅ OTEL API key is valid.');
    }
  }
  let enableOtel = Boolean(otelApiKey);
  if (enableOtel && args.noOtel) {
    console.error('Error: --otel-key and --no-otel cannot be used together.');
    process.exitCode = 1;
    return;
  }
  if (enableOtel) {
    const warning = otelInheritanceWarning(claudeCodeVersion());
    if (warning) console.warn(`⚠️  ${warning}`);
  }

  let autoUpdate = args.autoUpdate;
  if (autoUpdate === null) {
    if (args.yes) {
      autoUpdate = true;
    } else {
      const choice = await prompt('Would you like to automatically update ~/.claude/settings.json? (Y/n): ', 'y');
      autoUpdate = choice.toLowerCase() !== 'n';
    }
  }

  const newEnv = {
    ANOSYS_HOOK_DRY_RUN: 'false',
  };
  if (apiKey) {
    newEnv.ANOSYS_HOOK_APIKEY = apiKey;
  }
  if (args.redaction) {
    writeConsent(METADATA, 'install --redaction');
  }

  if (autoUpdate) {
    console.log(`\nUpdating ${SETTINGS_PATH} ...`);
    let settings = loadSettings();
    // No new key (e.g. `install -y --no-otel`): keep the one already installed, never wipe it.
    let keptKey = false;
    if (!apiKey && existingHookKey(settings)) {
      apiKey = existingHookKey(settings);
      newEnv.ANOSYS_HOOK_APIKEY = apiKey;
      keptKey = true;
    }
    const backupPath = backup();
    settings = updateEnv(settings, newEnv);
    settings = updateStopHooks(settings, HOOK_COMMAND);
    let otelState = loadOtelState();
    let otelStateChanged = false;
    let otelRemoved = false;
    if (args.noOtel) {
      otelRemoved = hasAnosysOtel(settings) || Boolean(otelState);
      settings = removeOtelEnv(settings, otelState);
      otelState = null;
      otelStateChanged = true;
    } else if (enableOtel) {
      const conflict = otelConflict(settings, otelState);
      if (conflict) {
        console.warn(`⚠️  ${conflict} is already set to another destination in ${SETTINGS_PATH}; `
          + 'Claude Code OTel export to AnoSys was NOT enabled, to keep your own collector. '
          + 'Remove that setting and run install --otel-key again to switch.');
        enableOtel = false;
      } else {
        ({ settings, state: otelState } = applyOtelEnv(settings, otelApiKey, otelState));
        otelStateChanged = true;
      }
    }
    writeAtomic(SETTINGS_PATH, settings);
    if (otelStateChanged) saveOtelState(otelState);

    if (backupPath) {
      console.log(`  Backed up original settings -> ${backupPath}`);
    }
    console.log(`  Hook command registered: ${HOOK_COMMAND}`);
    console.log(`  Ingestion URL: ${INGESTION_URL}`);
    if (keptKey) {
      console.log(`  Logs API key: kept the existing key (${maskKey(apiKey)})`);
    } else if (apiKey) {
      console.log(`  Logs API key: ${maskKey(apiKey)}`);
    }
    const { level, source } = effectiveLevel();
    console.log(`  Collecting: ${level} (from ${source})`);
    if (enableOtel) {
      console.log(`  Claude Code OTel export: enabled (${INGESTION_URL}); metrics, events and traces (beta)`);
      console.log('    Set in ~/.claude/settings.json env; Claude Code does not pass OTEL_* on to the commands it runs.');
      console.log('    Remove with: anosys-sdk-claude-code install --no-otel (or uninstall)');
    } else if (otelRemoved) {
      console.log('  Claude Code OTel export: removed (earlier values restored)');
    }
    console.log('\nDone. The hook will fire automatically after each Claude Code turn.');
    console.log('By default only metadata is sent (no prompts, answers, tool output or files).');
    console.log('To send full content, accept the data-collection policy: anosys-sdk-claude-code privacy full');
    await applyInstallMcpOptions({
      harness: 'claude-code',
      ...(args.mcpOpts || {}),
      promptFn: promptHidden,
    });
  } else {
    console.log('\n================================================================');
    console.log('Add the following to your ~/.claude/settings.json file options:');
    console.log('');
    
    // Keys are shown as placeholders: never print a whole key.
    const shownEnv = Object.assign({}, newEnv, enableOtel ? otelEnv('<your OTel API key>') : {});
    if (shownEnv.ANOSYS_HOOK_APIKEY) shownEnv.ANOSYS_HOOK_APIKEY = '<your logs API key>';
    const manualConfig = {
      env: shownEnv,
      hooks: {
        Stop: [
          {
            owner: 'anosys',
            hooks: [
              {
                type: 'command',
                command: HOOK_COMMAND,
              }
            ]
          }
        ]
      }
    };
    
    console.log(JSON.stringify(manualConfig, null, 2));
    console.log('');
    console.log('================================================================');
  }
}

function cmdUninstall() {
  console.log(`\nRemoving AnoSys hook from ${SETTINGS_PATH} ...`);
  let settings = loadSettings();
  const otelState = loadOtelState();
  const hadOtel = hasAnosysOtel(settings) || Boolean(otelState);
  if (!hasAnosysHook(settings) && !hadOtel) {
    console.log('  No AnoSys hook found — nothing to remove.');
    return;
  }
  const backupPath = backup();
  settings = removeStopHooks(settings);
  settings = removeEnv(settings, otelState);
  writeAtomic(SETTINGS_PATH, settings);
  saveOtelState(null);
  if (backupPath) {
    console.log(`  Backed up original settings -> ${backupPath}`);
  }
  if (hadOtel) console.log('  Claude Code OTel export removed (earlier values restored).');
  console.log('  AnoSys hook removed successfully.');
}

/** The Claude Code OTel export part of `status`, shown with or without the Stop hook. */
async function printOtelStatus(settings) {
  const env = settings.env || {};
  if (!hasAnosysOtel(settings)) {
    console.log('  Claude Code OTel export to AnoSys: not set');
    return;
  }
  console.log(`  Claude Code OTel export to AnoSys: ENABLED (${env.OTEL_EXPORTER_OTLP_ENDPOINT || INGESTION_URL})`);
  const otelMatch = String(env.OTEL_EXPORTER_OTLP_HEADERS || '').match(/anosys-apikey=([^,]*)/);
  const otelApiKey = otelMatch ? otelMatch[1] : null;
  if (otelApiKey) {
    console.log('Validating OTEL API key...');
    const isValid = await validateApiKey(otelApiKey, 'otel');
    if (!isValid) {
      console.warn('⚠️  Warning: OTEL API key validation failed (invalid key or incompatible type).');
    } else {
      console.log('✅ OTEL API key is valid.');
    }
  } else {
    console.log('  OTEL API key: set (unable to extract key)');
  }
}

async function cmdStatus() {
  const settings = loadSettings();
  if (hasAnosysHook(settings)) {
    const cmd = getAnosysHookCommand(settings);
    console.log('AnoSys hook is INSTALLED');
    console.log(`  Command: ${cmd}`);
    const env = settings.env || {};
    const hasLogsKey = 'ANOSYS_HOOK_APIKEY' in env;
    console.log(`  Ingestion URL: ${INGESTION_URL}`);

    if (hasLogsKey) {
      console.log('Validating Logs API key...');
      const isValid = await validateApiKey(env.ANOSYS_HOOK_APIKEY, 'claudecode');
      if (!isValid) {
        console.warn('⚠️  Warning: Logs API key validation failed (invalid key or incompatible type).');
      } else {
        console.log('✅ Logs API key is valid.');
      }
    } else {
      console.log('  Logs API key: not set');
    }

    await printOtelStatus(settings);

    const { level, source } = effectiveLevel();
    console.log(`  Collecting: ${level} (from ${source})`);
  } else {
    console.log('AnoSys hook is NOT installed.');
    if (hasAnosysOtel(settings)) {
      // uninstall removes an OTel-only install, so status reports it too
      await printOtelStatus(settings);
      console.log("  Remove it with 'npx anosys-sdk-claude-code install --no-otel' or 'uninstall'.");
    } else {
      console.log("  Run 'npx anosys-sdk-claude-code install' to set it up.");
    }
  }
}

async function cmdRun() {
  // The hook must never break Claude Code: any failure is swallowed (logged by type)
  await runHookSafely(async () => {
    const { main } = require('./hookRunner');
    await main();
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];

  if (!command) {
    console.log('Usage: anosys-sdk-claude-code <command> [options]');
    console.log('\nCommands:');
    console.log('  install    Register the AnoSys Stop hook');
    console.log('  uninstall  Remove the AnoSys Stop hook');
    console.log('  status     Show hook registration status');
    console.log('  privacy    Show or change what is collected (off | metadata | full)');
    console.log('  doctor     Show the active hook and local files');
    console.log('  purge      Delete local queued records and logs');
    console.log('  mcp        Configure AnoSys Public MCP server and SKILL.md');
    console.log('  run        Execute the hook (called by Claude Code)');
    console.log('\nInstall options:');
    console.log('  --api-key <key>        Logs API key (visible in shell history and ps; prefer the two below)');
    console.log('  --api-key-file <path>  Read the logs API key from a file (first line)');
    console.log('                         Without either, $ANOSYS_API_KEY is used, then a prompt');
    console.log('  --otel-key <key>       Also enable Claude Code\'s own OTel export to AnoSys');
    console.log('  --no-otel              Remove that OTel export and restore what it replaced');
    console.log('  -y, --yes              Non-interactive');
    console.log('  --auto-update | --no-auto-update');
    process.exit(1);
  }

  const args = {
    apiKey: null,
    apiKeyFile: null,
    redaction: false,
    noRedaction: false,
    otelKey: null,
    noOtel: false,
    autoUpdate: null,
    yes: false,
    mcpOpts: parseMcpCliArgs(argv.slice(1)),
  };

  const missing = command === 'install' ? missingArgValue(argv.slice(1), ['--api-key', '--api-key-file', '--otel-key']) : null;
  if (missing) process.exit(argValueError('anosys-sdk-claude-code install', missing));

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--api-key' && argv[i + 1]) {
      args.apiKey = argv[++i];
    } else if (arg.startsWith('--api-key=')) {
      args.apiKey = arg.slice('--api-key='.length);
    } else if (arg === '--api-key-file' && argv[i + 1]) {
      args.apiKeyFile = argv[++i];
    } else if (arg.startsWith('--api-key-file=')) {
      args.apiKeyFile = arg.slice('--api-key-file='.length);
    } else if (arg === '--redaction') {
      args.redaction = true;
    } else if (arg === '--no-redaction') {
      args.noRedaction = true;
    } else if (arg === '--otel-key' && argv[i + 1]) {
      args.otelKey = argv[++i];
    } else if (arg.startsWith('--otel-key=')) {
      args.otelKey = arg.slice('--otel-key='.length);
    } else if (arg === '--no-otel') {
      args.noOtel = true;
    } else if (arg === '--auto-update') {
      args.autoUpdate = true;
    } else if (arg === '--no-auto-update') {
      args.autoUpdate = false;
    } else if (arg === '-y' || arg === '--yes' || arg === '--non-interactive') {
      args.yes = true;
    }
  }

  try {
    switch (command) {
      case 'install':
        await cmdInstall(args);
        break;
      case 'mcp':
        process.exit(await runMcpSubcommand({ defaultHarness: 'claude-code', argv: argv.slice(1), promptFn: promptHidden, cliName: 'anosys-sdk-claude-code' }));
        break;
      case 'uninstall':
        cmdUninstall();
        break;
      case 'status':
        await cmdStatus();
        break;
      case 'privacy':
        process.exit(await cmdPrivacy('anosys-sdk-claude-code', argv.slice(1)));
        break;
      case 'purge': {
        const h = require('./hookRunner');
        const { UNHANDLED_LOG_PATH } = require('./mapper');
        process.exit(await cmdPurge(
          [h.PENDING_RECORDS_FILE, h.LOG_FILE, `${h.LOG_FILE}.1`, `${h.LOG_FILE}.2`, h.PAUSE_FILE, UNHANDLED_LOG_PATH],
          argv.slice(1)));
        break;
      }
      case 'doctor': {
        const h = require('./hookRunner');
        printDoctor('anosys-sdk-claude-code', ['anosys-sdk-claude-code', 'anosys-claude-code'],
          getAnosysHookCommand(loadSettings()),
          { settings: SETTINGS_PATH, state: h.STATE_FILE, 'pending queue': h.PENDING_RECORDS_FILE, log: h.LOG_FILE });
        break;
      }
      case 'run':
        await cmdRun();
        break;
      default:
        console.error(`Unknown command: ${command}`);
        process.exit(1);
    }
  } catch (error) {
    console.error('Error executing command:', error);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}
