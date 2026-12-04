'use strict';

/**
 * API-key resolution and logging shared by the JS application SDKs — the JS side
 * of Python `anosys_sdk_core/config.py`.
 *
 * resolveApiKey returns the ingestion URL for the key, or null when there is no
 * key or it cannot be resolved: nothing is sent then (telemetry is never posted to
 * a default site), and the key never appears in logs.
 */

const { suppressed } = require('./suppress.js');

// Stands in for the ingestion URL in a dry run, so everything starts as usual without a key
const DRY_RUN_URL = 'https://dry-run.invalid/';

/** ANOSYS_DRY_RUN=true: spans and records are made as usual and every upload is dropped (for test suites). */
const isDryRun = () => ['1', 'true', 'yes', 'on'].includes(String(process.env.ANOSYS_DRY_RUN || '').trim().toLowerCase());

const RESOLVER_URL = () => process.env.ANOSYS_RESOLVER_URL || 'https://console.anosys.ai/api/resolveapikeys';
const LEVELS = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };

/** A namespaced logger that respects ANOSYS_LOG_LEVEL (debug|info|warn|error|silent). */
function createLogger(name) {
  const level = () => LEVELS[String(process.env.ANOSYS_LOG_LEVEL || '').toLowerCase()] ?? LEVELS.warn;
  const tag = `[anosys:${name}]`;
  return {
    debug: (...a) => level() <= 0 && console.debug(tag, ...a),
    info: (...a) => level() <= 1 && console.info(tag, ...a),
    warn: (...a) => level() <= 2 && console.warn(tag, ...a),
    error: (...a) => level() <= 3 && console.error(tag, ...a),
  };
}

const log = createLogger('core');

/**
 * Ask the console what a key is: `POST <resolver>` with the key in a JSON body
 * (`{"apikey": ..., "type": "anosys"}`), so it stays out of URLs and access
 * logs. A console that predates the POST answers 404/405; then the older
 * `GET <resolver>?apikey=...` is tried once. Resolves to the JSON response
 * (`{ apiUrl, ... }`); rejects with `HTTP <status>` or a network error, never
 * with the key in the message.
 */
async function fetchApiKeyInfo(apiKey, { timeout = 10000, userAgent = null } = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (userAgent) headers['User-Agent'] = userAgent;
  const resolver = RESOLVER_URL();
  let res = await suppressed(() => fetch(resolver, {
    method: 'POST',
    headers,
    body: JSON.stringify({ apikey: apiKey, type: 'anosys' }),
    signal: AbortSignal.timeout(timeout),
  }));
  if (res.status === 404 || res.status === 405) {
    const url = new URL(resolver);
    url.searchParams.set('apikey', apiKey);
    const getHeaders = { Accept: 'application/json' };
    if (userAgent) getHeaders['User-Agent'] = userAgent;
    res = await suppressed(() => fetch(url, { headers: getHeaders, signal: AbortSignal.timeout(timeout) }));
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const CC_TYPES = ['cc', 'claudecode', 'codex', 'antigravity'];
const OTEL_TYPES = ['t', 'otel'];

/**
 * True when the console resolves `apiKey` to an endpoint of `type`: a CC
 * (Claude Code / Codex / Antigravity) endpoint for cc|claudecode|codex|antigravity,
 * an OTel endpoint for otel|t. False on any error (installers only warn).
 */
async function validateApiKeyType(apiKey, type, opts = {}) {
  return (await checkApiKeyType(apiKey, type, opts)) === 'ok';
}

/**
 * Like validateApiKeyType, but tells "the console says this is another kind of
 * key" ('wrong-type') apart from "could not ask the console" ('unknown': network
 * error, non-2xx, unreadable answer). 'ok' when it is a key of `type`.
 */
async function checkApiKeyType(apiKey, type, { timeout = 10000, userAgent = null } = {}) {
  if (!apiKey) return 'wrong-type';
  let data;
  try {
    data = await fetchApiKeyInfo(apiKey, { timeout, userAgent });
  } catch {
    return 'unknown';
  }
  const apiUrl = String((data && data.apiUrl) || '');
  const lower = String(type).toLowerCase();
  if (apiUrl && CC_TYPES.includes(lower) && apiUrl.includes('/cc/')) return 'ok';
  if (apiUrl && OTEL_TYPES.includes(lower) && apiUrl.includes('/t/')) return 'ok';
  return 'wrong-type';
}

let toldNoKey = false; // said once per process, however many loggers start

async function resolveApiKey(apiKey = null, timeout = 10000) {
  if (isDryRun()) return DRY_RUN_URL; // never contacted: the transport drops every upload
  const explicit = (process.env.ANOSYS_API_URL || '').trim();
  if (explicit) return explicit; // a self-hosted or test endpoint set on purpose
  const key = apiKey ?? process.env.ANOSYS_API_KEY;
  if (!key) {
    if (!toldNoKey) log.info('ANOSYS_API_KEY not found; AnoSys telemetry is disabled. Get a key at https://console.anosys.ai/collect/integrationoptions');
    toldNoKey = true;
    return null;
  }
  try {
    const data = await fetchApiKeyInfo(key, { timeout });
    if (!data?.apiUrl) log.error('The AnoSys API key was not recognised; telemetry is disabled');
    return data?.apiUrl || null;
  } catch (e) {
    log.error(`Could not resolve the AnoSys API key (${e?.name || 'Error'}); telemetry is disabled`);
    return null;
  }
}

module.exports = { checkApiKeyType, createLogger, fetchApiKeyInfo, isDryRun, resolveApiKey, validateApiKeyType };
