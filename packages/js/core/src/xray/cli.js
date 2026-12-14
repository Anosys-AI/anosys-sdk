#!/usr/bin/env node
'use strict';

/** `npx --no-install anosys-xray doctor` and `npx anosys-xray map [file]` — JS port of Python `xray/__main__.py`. */

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { randomBytes } = require('node:crypto');
const { parseArgs, parseEnv } = require('node:util');

const { currentAppLevel, prepareAppRecord } = require('../capture.js');
const { fetchApiKeyInfo, isDryRun } = require('../config.js');
const { propagates } = require('../propagation.js');
const { optional, suppressed } = require('../suppress.js');
const { sendRecords } = require('../transport.js');
const appMap = require('./appMap.js');
const { buildRecord } = require('./names.js');
const { INSTALL, INSTALL_CLIENTS, switchedOff } = require('./runtime.js');

const [PASS, FIX, NOTE] = ['PASS', 'FIX', 'NOTE'];
// AI libraries and the package whose logger sends their calls
const LOGGERS = {
  openai: 'anosys-sdk-openai',
  '@openai/agents': 'anosys-sdk-openai-agents',
  '@anthropic-ai/sdk': 'anosys-sdk-anthropic',
  '@anthropic-ai/claude-agent-sdk': 'anosys-sdk-claude-agents',
};
const USAGE = `Usage: anosys-xray <command>

  doctor [--send-test] [--json]   check that this environment can send traces
  map [file] [--dry-run]          check the app map (default: anosys-map.json) and send it once`;

/** Whether the app can load `name` from its own folder (ESM-only packages count too). */
function inProject(name) {
  const paths = createRequire(path.join(process.cwd(), 'package.json')).resolve.paths(name) || [];
  return paths.some((dir) => fs.existsSync(path.join(dir, name, 'package.json')));
}

/** { url } or { problem }. The key is never part of either. */
async function ingestionUrl() {
  const explicit = (process.env.ANOSYS_API_URL || '').trim();
  if (explicit) return { url: explicit };
  const key = (process.env.ANOSYS_API_KEY || '').trim();
  if (!key) return { problem: 'ANOSYS_API_KEY is not set' };
  try {
    const url = String((await fetchApiKeyInfo(key))?.apiUrl || '');
    return url ? { url } : { problem: 'AnoSys does not recognise the key in ANOSYS_API_KEY' };
  } catch (e) {
    return /^HTTP \d+$/.test(e?.message)
      ? { problem: `AnoSys did not accept the key in ANOSYS_API_KEY (${e.message})` }
      : { problem: `the AnoSys Console can't be reached from here (${e?.name || 'Error'})` };
  }
}

/** Whether the ingestion host answers. Asks for its front page only: no data is sent. */
async function reach(url) {
  let host = 'the ingestion address';
  try {
    const { hostname, origin } = new URL(url);
    host = hostname;
    await suppressed(() => fetch(`${origin}/`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10000) }));
    return [PASS, `${host} answers`];
  } catch (e) {
    return [FIX, `${host} can't be reached (${e?.name || 'Error'}); allow outgoing HTTPS to it`];
  }
}

async function sendTest(url) {
  const now = Date.now();
  const record = buildRecord({
    name: 'anosys.xray.doctor', traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'),
    start: now, end: now + 1, attributes: { 'anosys.env': 'test', 'anosys.mode': 'live' }, resource: { 'service.name': 'anosys-xray-doctor' },
  });
  const prepared = prepareAppRecord(record, currentAppLevel().level);
  const { sent } = prepared ? await sendRecords(url, [prepared]) : { sent: 0 };
  return sent ? [PASS, 'a test record was accepted'] : [FIX, 'the test record was not accepted'];
}

/** The JavaScript runtime in plain words: Bun and Deno also set process.versions.node. */
function runtimeLabel(versions = process.versions) {
  if (versions.bun) return `Bun ${versions.bun} (Node.js ${versions.node} compatible)`;
  if (versions.deno) return `Deno ${versions.deno} (Node.js ${versions.node} compatible)`;
  return `Node.js ${versions.node}`;
}

async function checks(withTest = false) {
  const found = [];
  const add = (check, status, message) => found.push({ check, status, message });
  add('sdk', PASS, `anosys-sdk-core ${require('../../package.json').version}, ${runtimeLabel()}`);
  const otel = optional('@opentelemetry/api') && optional('@opentelemetry/sdk-trace-node');
  add('opentelemetry', otel ? PASS : FIX, otel ? 'OpenTelemetry is installed' : `OpenTelemetry is missing; run ${INSTALL}`);
  const { CONTRIB, loadInstrumentations } = require('./export.js');
  const libraries = otel ? loadInstrumentations() : [];
  const on = libraries.filter(([, works]) => works).map(([name]) => name);
  add('libraries', on.length ? PASS : NOTE, on.length
    ? `client calls traced when the library is used: ${on.join(', ')}`
    : `no client calls are traced; run ${INSTALL_CLIENTS}`);
  for (const [name, works] of libraries) {
    if (!works) add('libraries', NOTE, `${CONTRIB}${name} does not work with the installed OpenTelemetry release; it stays off`);
  }
  for (const [library, logger] of Object.entries(LOGGERS)) {
    if (inProject(library) && !inProject(logger)) add('ai', NOTE, `${library} is installed without ${logger}: its calls are not traced`);
  }
  if (currentAppLevel().source === 'ANOSYS_ENABLED') {
    add('switch', FIX, 'ANOSYS_ENABLED turns tracing off; remove it or set it to true');
  } else if (switchedOff()) {
    add('switch', FIX, `collection is off (${currentAppLevel().source})`);
  } else {
    add('switch', PASS, `tracing is on, collection level ${currentAppLevel().level}`);
  }
  if (propagates()) add('propagate', NOTE, 'ANOSYS_PROPAGATE is on: outgoing calls carry trace and session headers');
  if (isDryRun()) {
    add('dry_run', NOTE, 'ANOSYS_DRY_RUN is set: spans are made but nothing is sent');
    return found;
  }
  const { url, problem } = await ingestionUrl();
  if ((process.env.ANOSYS_API_URL || '').trim()) add('key', NOTE, 'ANOSYS_API_URL sets a custom address; the key was not checked');
  else add('key', problem ? FIX : PASS, problem || 'the key works');
  if (url) {
    add('ingestion', ...await reach(url));
    if (withTest) add('test', ...(switchedOff() ? [FIX, 'nothing was sent: tracing is off'] : await sendTest(url)));
  }
  return found;
}

async function doctor({ json, 'send-test': withTest }) {
  const found = await checks(withTest);
  const ok = found.every((c) => c.status !== FIX);
  if (json) {
    console.log(JSON.stringify({ ok, checks: found }, null, 2));
  } else {
    for (const c of found) console.log(`${c.status.padEnd(5)} ${c.message}`);
    console.log(ok ? '\nReady.' : '\nFix the lines marked FIX, then run doctor again.');
  }
  return ok ? 0 : 1;
}

async function sendMap(file, { 'dry-run': dryRun }) {
  let app;
  try { app = appMap.load(file); } catch (e) {
    if (!(e instanceof appMap.MapError)) throw e;
    for (const problem of e.problems.slice(0, 50)) console.log(`FIX   ${problem}`);
    if (e.problems.length > 50) console.log(`... and ${e.problems.length - 50} more`);
    return 1;
  }
  for (const note of (app.notes || []).slice(0, 50)) console.log(`NOTE  ${note}`);
  const rows = appMap.records(app);
  const workflows = new Set([...app.steps.values()].flatMap((s) => s.workflows));
  console.log(`${app.steps.size} steps, ${app.links.size} links, ${workflows.size} workflows: ${rows.length} rows (${app.sharing})`);
  if (rows.length > appMap.MAX_ROWS) console.log(`NOTE  AnoSys shows the first ${appMap.MAX_ROWS} rows; leave out minor steps`);
  if (dryRun) { console.log('The map is valid. Nothing was sent.'); return 0; }
  if (switchedOff()) {
    console.log('FIX   tracing is off (ANOSYS_ENABLED, ANOSYS_DISABLE or the collection level). Nothing was sent.');
    return 1;
  }
  if (isDryRun()) { console.log('ANOSYS_DRY_RUN is set. Nothing was sent.'); return 0; }
  const { url, problem } = await ingestionUrl();
  if (problem) { console.log(`FIX   ${problem}. Nothing was sent.`); return 1; }
  const [status, message] = await reach(url);
  if (status === FIX) { console.log(`FIX   ${message}. Nothing was sent.`); return 1; }
  if (app.sharing === 'masked') {
    const target = path.join(path.dirname(path.resolve(file)), 'anosys-aliases.json');
    try {
      fs.writeFileSync(target, `${JSON.stringify(appMap.aliases(app), null, 2)}\n`, { mode: 0o600 });
    } catch (e) { console.log(`FIX   can't write anosys-aliases.json (${e.code}). Nothing was sent.`); return 1; }
    console.log(`Real names stay in ${target}. Keep that file out of version control.`);
  }
  const { level } = currentAppLevel();
  if (level === 'metadata') console.log('NOTE  collection level metadata: signatures, code references and conditions are left out');
  let waiting = rows.map((row) => prepareAppRecord(row, level)).filter(Boolean);
  let sent = 0;
  let refused = null;
  for (const pause of [0, 2000, 5000]) {
    if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
    const result = await sendRecords(url, waiting);
    sent += result.sent;
    waiting = result.retryable;
    refused = result.pause;
    if (!waiting.length || refused) break;
  }
  if (sent < rows.length) {
    const why = refused ? `AnoSys did not accept the key (HTTP ${refused})` : 'run the command again';
    console.log(`FIX   ${sent} of ${rows.length} rows were accepted; ${why}`);
    return 1;
  }
  console.log(`Sent ${sent} rows.`);
  return 0;
}

const COMMANDS = {
  doctor: { options: { 'send-test': { type: 'boolean' }, json: { type: 'boolean' } }, run: (values) => doctor(values) },
  map: { options: { 'dry-run': { type: 'boolean' } }, run: (values, [file = 'anosys-map.json']) => sendMap(file, values) },
};

// Like the Python package: only these are read from a file, so a file can't change where consent or data is kept.
const ENV_FILE_KEYS = ['ANOSYS_API_KEY', 'ANOSYS_API_URL', 'ANOSYS_RESOLVER_URL'];

/** The app's own key and address from `.env` in this folder, for what the environment doesn't set. */
function readEnvFile() {
  try {
    const text = fs.readFileSync('.env', 'utf8');
    for (const [name, value] of Object.entries(parseEnv ? parseEnv(text) : parseEnvLines(text))) {
      if (ENV_FILE_KEYS.includes(name) && value && process.env[name] === undefined) process.env[name] = value;
    }
  } catch { /* no file */ }
}

/** `NAME=value` lines, for Node versions before util.parseEnv (18, early 20). */
function parseEnvLines(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const raw = m[2].trim();
    const quoted = /^(['"])(.*)\1$/.exec(raw);
    out[m[1]] = quoted ? quoted[2] : raw.replace(/\s+#.*$/, '');
  }
  return out;
}

async function main(argv) {
  process.env.ANOSYS_LOG_LEVEL = 'silent'; // the commands say themselves what went wrong
  const [name, ...rest] = argv;
  const command = Object.hasOwn(COMMANDS, name || '') ? COMMANDS[name] : null;
  if (!command) { console.log(USAGE); return ['help', '--help', '-h'].includes(name) ? 0 : 2; }
  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: true, options: { help: { type: 'boolean', short: 'h' }, ...command.options } });
  } catch (e) { console.log(`${e.message}\n\n${USAGE}`); return 2; }
  if (parsed.values.help) { console.log(USAGE); return 0; }
  readEnvFile();
  return command.run(parsed.values, parsed.positionals);
}

module.exports = { parseEnvLines, main, runtimeLabel };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    console.log(`FIX   unexpected problem (${e?.name || 'Error'})`);
    process.exitCode = 1;
  });
}
