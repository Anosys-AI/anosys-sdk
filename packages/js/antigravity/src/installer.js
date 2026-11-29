/**
 * Safely manage Antigravity hooks in ~/.gemini/config/hooks.json or .agents/hooks.json.
 */

const fs = require('fs');
const path = require('path');
const { validateApiKeyType, checkApiKeyType } = require('anosys-sdk-core');
const {
  GLOBAL_CONFIG_DIR,
  GLOBAL_HOOKS_FILE,
  GLOBAL_ENV_FILE,
  HOOK_NAME,
  HOOK_COMMAND,
  HOOK_TIMEOUT_SECONDS,
  DEFAULT_INGESTION_URL,
  EVENTS,
} = require('./constants');

function getHooksPath(workspace = false, customPath = null) {
  if (customPath) return customPath;
  if (workspace) return path.join(process.cwd(), '.agents', 'hooks.json');
  return GLOBAL_HOOKS_FILE;
}

function getEnvPath(workspace = false, customPath = null) {
  if (customPath) return customPath;
  if (workspace) return path.join(process.cwd(), '.agents', 'anosys-env.json');
  return GLOBAL_ENV_FILE;
}

function loadJson(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch (err) {
    console.error(`ERROR: ${filePath} contains invalid JSON.\n  ${err.message}`);
    process.exit(1);
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.hooks_${Date.now()}_${Math.random().toString(36).slice(2)}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function backup(filePath) {
  if (fs.existsSync(filePath)) {
    const ts = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
    const backupPath = `${filePath}.${ts}.bak`;
    fs.copyFileSync(filePath, backupPath);
    try { fs.chmodSync(backupPath, 0o600); } catch { /* backups can hold the API key */ }
    return backupPath;
  }
  return null;
}

function hasAnosysHook(data) {
  if (!data || typeof data !== 'object') return false;
  const block = data[HOOK_NAME];
  if (!block || typeof block !== 'object') return false;
  return EVENTS.some(ev => Array.isArray(block[ev]));
}

function updateHooksConfig(hooksPath, command = HOOK_COMMAND) {
  const data = loadJson(hooksPath);

  const hookBlock = {};
  for (const ev of EVENTS) {
    let subcmd = ev.toLowerCase();
    if (subcmd === 'preinvocation') subcmd = 'pre_invocation';
    hookBlock[ev] = [
      {
        type: 'command',
        command: `${command} ${subcmd}`,
        timeout: HOOK_TIMEOUT_SECONDS,
      },
    ];
  }

  data[HOOK_NAME] = hookBlock;
  writeJsonAtomic(hooksPath, data);
  return true;
}

function removeHooksConfig(hooksPath) {
  if (!fs.existsSync(hooksPath)) return false;
  const data = loadJson(hooksPath);
  if (data[HOOK_NAME]) {
    delete data[HOOK_NAME];
    if (Object.keys(data).length === 0) {
      try {
        fs.unlinkSync(hooksPath);
      } catch {
        writeJsonAtomic(hooksPath, {});
      }
    } else {
      writeJsonAtomic(hooksPath, data);
    }
    return true;
  }
  return false;
}

function updateEnvConfig(envPath, { apiKey = '', endpointUrl = DEFAULT_INGESTION_URL } = {}) {
  // What is collected is set with `anosys-antigravity privacy`. A custom endpoint is
  // honoured only in the global file (workspace files are limited to the key).
  const config = { ANOSYS_HOOK_APIKEY: apiKey };
  if (endpointUrl && endpointUrl !== DEFAULT_INGESTION_URL) config.ANOSYS_HOOK_ENDPOINT_URL = endpointUrl;
  writeJsonAtomic(envPath, config);
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {}
}

/** The logs key in an existing anosys-env.json, or ''. */
function readEnvConfigKey(envPath) {
  try {
    const data = JSON.parse(fs.readFileSync(envPath, 'utf8'));
    return String((data && (data.ANOSYS_HOOK_APIKEY || data.ANOSYS_HOOK_API_KEY)) || '').trim();
  } catch {
    return '';
  }
}

function removeEnvConfig(envPath) {
  if (fs.existsSync(envPath)) {
    try {
      fs.unlinkSync(envPath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Whether the console resolves the key to an endpoint of this type (warn-only
 * check at install). The key is sent in a POST body, not the URL; see
 * anosys-sdk-core fetchApiKeyInfo (ANOSYS_RESOLVER_URL overrides the console).
 */
/** 'ok' | 'wrong-type' | 'unknown' (see anosys-sdk-core checkApiKeyType). */
function checkApiKey(apiKey, keyType = 'cc') {
  return checkApiKeyType(apiKey, keyType, { userAgent: 'anosys-antigravity-installer' });
}

function validateApiKey(apiKey, keyType = 'cc') {
  return validateApiKeyType(apiKey, keyType, { userAgent: 'anosys-antigravity-installer' });
}


module.exports = {
  checkApiKey,
  readEnvConfigKey,
  getHooksPath,
  getEnvPath,
  loadJson,
  writeJsonAtomic,
  backup,
  hasAnosysHook,
  updateHooksConfig,
  removeHooksConfig,
  updateEnvConfig,
  removeEnvConfig,
  validateApiKey,
};
