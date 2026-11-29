/**
 * Safely patch ~/.claude/settings.json with AnoSys-managed values.
 * Handles idempotent install/uninstall of the AnoSys Stop hook using
 * the {"owner": "anosys"} marker for safe roundtrip updates.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { hookCliCommandString, validateApiKeyType, checkApiKeyType } = require('anosys-sdk-core');

// Hook keys: always ours, removed on uninstall.
const ANOSYS_ENV_KEYS = new Set([
  'ANOSYS_HOOK_ENDPOINT_URL',
  'ANOSYS_HOOK_API_KEY',
  'ANOSYS_HOOK_APIKEY',
  'ANOSYS_CLAUDE_PIXEL',
  'ANOSYS_HOOK_DRY_RUN',
  'OTEL_EXPORTER_OTLP_ANOSYS_APIKEY', // legacy — kept for clean uninstall
  'REDACTION', // legacy — collection is set with `anosys-sdk-claude-code privacy`
]);

// ── Claude Code's own OTel export (--otel-key) ────────────────────────────────
// These are generic names a user may also set for their own collector, so they
// are written only with --otel-key, the values they replaced are recorded in
// OTEL_STATE_PATH, and uninstall / --no-otel puts back exactly what was there.
// Claude Code (v2.1.128 and later) does not pass OTEL_* variables to the
// processes it starts (Bash tool, hooks, MCP servers), so these reach Claude
// Code's exporter only. See README "Claude Code OTel export".

const OTEL_INGESTION_URL = 'https://api.anosys.ai/ingestion';
const OTEL_MIN_CLAUDE_VERSION = '2.1.128';
const OTEL_STATE_PATH = path.join(os.homedir(), '.claude', 'state', 'anosys_otel_env.json');

/** The env block --otel-key writes. Traces need the beta flag as well (Claude Code docs, monitoring-usage). */
function otelEnv(otelApiKey) {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
    OTEL_SERVICE_NAME: 'claude-code',
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_EXPORTER_OTLP_ENDPOINT: OTEL_INGESTION_URL,
    OTEL_EXPORTER_OTLP_HEADERS: `anosys-apikey=${otelApiKey}`,
    OTEL_METRICS_INCLUDE_ACCOUNT_UUID: 'false',
  };
}

// Values older versions wrote without a state file: removed only when the export points at AnoSys.
const LEGACY_OTEL_VALUES = {
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  OTEL_SERVICE_NAME: 'claude-code',
  OTEL_TRACES_EXPORTER: 'otlp',
  OTEL_METRICS_EXPORTER: 'otlp',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
  OTEL_EXPORTER_OTLP_ENDPOINT: OTEL_INGESTION_URL,
  OTEL_METRICS_INCLUDE_ACCOUNT_UUID: 'false',
};

const isAnosysOtelHeaders = (v) => typeof v === 'string' && v.startsWith('anosys-apikey=');

function loadOtelState(filePath = OTEL_STATE_PATH) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (data && typeof data.added === 'object' && typeof data.previous === 'object') return data;
  } catch { /* none */ }
  return null;
}

function saveOtelState(state, filePath = OTEL_STATE_PATH) {
  if (!state) {
    try { fs.unlinkSync(filePath); } catch { /* none */ }
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
}

/**
 * The env key that holds someone else's OTLP destination (a collector the user
 * set up themselves), or null. --otel-key does not take it over.
 */
function otelConflict(settings, state) {
  const env = (settings && settings.env) || {};
  const ours = (state && state.added) || {};
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (endpoint != null && endpoint !== ours.OTEL_EXPORTER_OTLP_ENDPOINT && endpoint !== OTEL_INGESTION_URL) {
    return 'OTEL_EXPORTER_OTLP_ENDPOINT';
  }
  const headers = env.OTEL_EXPORTER_OTLP_HEADERS;
  if (headers != null && headers !== ours.OTEL_EXPORTER_OTLP_HEADERS && !isAnosysOtelHeaders(headers)) {
    return 'OTEL_EXPORTER_OTLP_HEADERS';
  }
  return null;
}

/** Write the --otel-key env; returns { settings, state } with the replaced values recorded. */
function applyOtelEnv(settings, otelApiKey, state = null) {
  const values = otelEnv(otelApiKey);
  const env = Object.assign({}, settings.env || {});
  const previous = Object.assign({}, (state && state.previous) || {});
  const added = (state && state.added) || {};
  for (const [key, value] of Object.entries(values)) {
    // A key we already wrote keeps the value from before our first install.
    if (!(key in added) || env[key] !== added[key]) {
      previous[key] = key in env ? env[key] : null;
    }
    env[key] = value;
  }
  settings.env = env;
  return { settings, state: { version: 1, added: values, previous } };
}

/**
 * Undo --otel-key: each key we wrote and that still holds our value goes back
 * to what it was (or is removed). A key changed since is left alone. Without
 * a state file (older installs) the keys are removed only when they hold the
 * values older versions wrote and the export points at AnoSys.
 */
function removeOtelEnv(settings, state = null) {
  const env = Object.assign({}, settings.env || {});
  if (state) {
    for (const [key, value] of Object.entries(state.added)) {
      if (env[key] !== value) continue;
      const prev = state.previous[key];
      if (prev == null) delete env[key];
      else env[key] = prev;
    }
  } else if (env.OTEL_EXPORTER_OTLP_ENDPOINT === OTEL_INGESTION_URL || isAnosysOtelHeaders(env.OTEL_EXPORTER_OTLP_HEADERS)) {
    for (const [key, value] of Object.entries(LEGACY_OTEL_VALUES)) {
      if (env[key] === value) delete env[key];
    }
    if (isAnosysOtelHeaders(env.OTEL_EXPORTER_OTLP_HEADERS)) delete env.OTEL_EXPORTER_OTLP_HEADERS;
  }
  settings.env = env;
  return settings;
}

/** True when Claude Code's OTel export currently points at AnoSys. */
function hasAnosysOtel(settings) {
  const env = (settings && settings.env) || {};
  return env.OTEL_EXPORTER_OTLP_ENDPOINT === OTEL_INGESTION_URL || isAnosysOtelHeaders(env.OTEL_EXPORTER_OTLP_HEADERS);
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The installed Claude Code version (`claude --version`), or null. */
function claudeCodeVersion(run = null) {
  try {
    const out = run ? run() : require('child_process').execFileSync('claude', ['--version'], {
      encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = String(out).match(/(\d+\.\d+\.\d+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** A warning for --otel-key when Claude Code may pass OTEL_* on to the processes it starts, else null. */
function otelInheritanceWarning(version) {
  if (version && compareVersions(version, OTEL_MIN_CLAUDE_VERSION) >= 0) return null;
  const which = version ? `Claude Code ${version} is older than ${OTEL_MIN_CLAUDE_VERSION}` : `Could not read the Claude Code version (need ${OTEL_MIN_CLAUDE_VERSION} or later)`;
  return `${which}: older versions pass OTEL_* variables on to the commands, tests and servers they start, `
    + 'so OpenTelemetry-instrumented programs run from Claude Code would also export to AnoSys. '
    + 'Update Claude Code (claude update) to keep this export to Claude Code itself.';
}

// Markers of every Stop-hook form this package has ever written
const HOOK_MARKERS = ['anosys-sdk-claude-code', 'anosys_sdk_claude_code'];

/** The Stop-hook command: this Node and this CLI by absolute path (installed bin when run through npx). */
function hookCommand() {
  return hookCliCommandString({ cliPath: path.join(__dirname, 'cli.js'), binName: 'anosys-sdk-claude-code', packageName: 'anosys-sdk-claude-code' });
}

const SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json');
const BACKUP_PATH = SETTINGS_PATH + '.bak';

function loadSettings(filePath = SETTINGS_PATH) {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, 'utf8').trim();
  if (!content) return {};
  try {
    return JSON.parse(content);
  } catch (err) {
    console.error(`ERROR: ${filePath} contains invalid JSON and cannot be parsed safely.\n  ${err.message}\nPlease fix the file manually and re-run the installer.`);
    process.exit(1);
  }
}

function backup(filePath = SETTINGS_PATH) {
  if (fs.existsSync(filePath)) {
    const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
    const backupPath = `${filePath}.${timestamp}.bak`;
    fs.copyFileSync(filePath, backupPath);
    try { fs.chmodSync(backupPath, 0o600); } catch { /* backups can hold the API key */ }
    return backupPath;
  }
  return null;
}

function writeAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = filePath + '.tmp.' + process.pid;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) { }
    throw err;
  }
}

function updateEnv(settings, newEnv) {
  const env = Object.assign({}, settings.env || {});
  for (const key of ANOSYS_ENV_KEYS) {
    delete env[key];
  }
  Object.assign(env, newEnv);
  settings.env = env;
  return settings;
}

/** The hook's logs key already in settings.json (or the legacy name), or ''. */
function existingHookKey(settings) {
  const env = (settings && settings.env) || {};
  return String(env.ANOSYS_HOOK_APIKEY || env.ANOSYS_HOOK_API_KEY || '').trim();
}

/** Remove the hook's keys and, for installs without an OTel state file, AnoSys OTel values. */
function removeEnv(settings, otelState = null) {
  const env = Object.assign({}, settings.env || {});
  for (const key of ANOSYS_ENV_KEYS) {
    delete env[key];
  }
  settings.env = env;
  return removeOtelEnv(settings, otelState);
}

function isAnosysHookEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (String(entry.owner || '').toLowerCase() === 'anosys') return true;
  const command = String(entry.command || '');
  return HOOK_MARKERS.some(m => command.includes(m)) || command.includes(path.join(__dirname, 'cli.js'));
}

function stripAnosysFromGroup(group) {
  if (!group || typeof group !== 'object') return group;
  const inner = group.hooks;
  if (!Array.isArray(inner)) return group;
  const cleaned = inner.filter(h => !isAnosysHookEntry(h));
  if (cleaned.length === 0) return null;
  return Object.assign({}, group, { hooks: cleaned });
}

function updateStopHooks(settings, hookCommand) {
  if (!settings.hooks || typeof settings.hooks !== 'object') {
    settings.hooks = {};
  }
  let stopGroups = settings.hooks.Stop;
  if (!Array.isArray(stopGroups)) stopGroups = [];
  const cleanedGroups = stopGroups
    .map(stripAnosysFromGroup)
    .filter(g => g !== null);
  cleanedGroups.push({
    hooks: [
      {
        owner: 'anosys',
        type: 'command',
        command: hookCommand,
      },
    ],
  });
  settings.hooks.Stop = cleanedGroups;
  return settings;
}

function removeStopHooks(settings) {
  if (!settings.hooks || typeof settings.hooks !== 'object') return settings;
  let stopGroups = settings.hooks.Stop;
  if (!Array.isArray(stopGroups)) return settings;
  const cleanedGroups = stopGroups
    .map(stripAnosysFromGroup)
    .filter(g => g !== null);
  settings.hooks.Stop = cleanedGroups;
  return settings;
}

function hasAnosysHook(settings) {
  const hooksSection = settings.hooks || {};
  const stopGroups = hooksSection.Stop || [];
  if (!Array.isArray(stopGroups)) return false;
  for (const group of stopGroups) {
    if (!group || typeof group !== 'object') continue;
    const inner = group.hooks || [];
    for (const h of inner) {
      if (isAnosysHookEntry(h)) return true;
    }
  }
  return false;
}

function getAnosysHookCommand(settings) {
  const hooksSection = settings.hooks || {};
  const stopGroups = hooksSection.Stop || [];
  if (!Array.isArray(stopGroups)) return null;
  for (const group of stopGroups) {
    if (!group || typeof group !== 'object') continue;
    const inner = group.hooks || [];
    for (const h of inner) {
      if (isAnosysHookEntry(h)) return h.command;
    }
  }
  return null;
}

/**
 * Whether the console resolves the key to an endpoint of this type (warn-only
 * check at install). The key is sent in a POST body, not the URL; see
 * anosys-sdk-core fetchApiKeyInfo (ANOSYS_RESOLVER_URL overrides the console).
 */
/** 'ok' | 'wrong-type' | 'unknown' (see anosys-sdk-core checkApiKeyType). */
function checkApiKey(apiKey, keyType = 'cc') {
  return checkApiKeyType(apiKey, keyType, { userAgent: 'anosys-claude-code-installer' });
}

function validateApiKey(apiKey, keyType = 'cc') {
  return validateApiKeyType(apiKey, keyType, { userAgent: 'anosys-claude-code-installer' });
}

module.exports = {
  checkApiKey,
  ANOSYS_ENV_KEYS,
  existingHookKey,
  OTEL_INGESTION_URL,
  OTEL_MIN_CLAUDE_VERSION,
  OTEL_STATE_PATH,
  otelEnv,
  loadOtelState,
  saveOtelState,
  otelConflict,
  applyOtelEnv,
  removeOtelEnv,
  hasAnosysOtel,
  claudeCodeVersion,
  otelInheritanceWarning,
  HOOK_MARKERS,
  hookCommand,
  isAnosysHookEntry,
  SETTINGS_PATH,
  BACKUP_PATH,
  loadSettings,
  backup,
  writeAtomic,
  updateEnv,
  removeEnv,
  updateStopHooks,
  removeStopHooks,
  hasAnosysHook,
  getAnosysHookCommand,
  validateApiKey,
};
