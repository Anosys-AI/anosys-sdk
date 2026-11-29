'use strict';

/**
 * Shared pieces for the coding-agent hook CLIs (Claude Code, Codex,
 * Antigravity) — JS port of Python `anosys_sdk_core/hook_cli.py`.
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const {
  FULL, LEVELS, POLICY_URL, POLICY_VERSION, consentPath, effectiveLevel, readConsent, writeConsent,
} = require('./privacy.js');

const POLICY_SUMMARY = `AnoSys data-collection policy ${POLICY_VERSION} (${POLICY_URL})

At \`full\`, the hook sends the content of your sessions to AnoSys: prompts,
assistant answers, thinking, tool inputs and outputs, shell commands, file
paths and file contents that pass through the tool. Secret-shaped strings
(API keys, tokens, private keys) are scrubbed on a best-effort basis.
At \`metadata\` (the default) only ids, timestamps, models, token and cost
numbers, durations, tool names, project/branch names and your OS username
are sent. Set ANOSYS_ENCRYPTION_KEY to encrypt content so only your browser
can read it. Each record carries the level and policy version you chose.
The data goes to your organisation's AnoSys workspace, which decides how long
it is kept. You can go back with \`privacy metadata\` or \`privacy off\` at any
time; that applies to new records, not to data already sent.
`;

const LOG_MAX_BYTES = 5000000;

/**
 * Hook log: rotated at 5 MB (2 backups), file mode 0600. Hooks pass ids,
 * sizes and status codes only, never payloads or tool input.
 */
function createHookLog(logFile) {
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); } catch { /* ignore */ }
  return (level, message) => {
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > LOG_MAX_BYTES) {
        const second = `${logFile}.2`;
        const first = `${logFile}.1`;
        if (fs.existsSync(first)) fs.renameSync(first, second);
        fs.renameSync(logFile, first);
      }
      fs.appendFileSync(logFile, `${new Date().toISOString()} [${level}] ${message}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(logFile, 0o600);
    } catch { /* logging must never break the hook */ }
  };
}

function ask(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, answer => { rl.close(); resolve(answer.trim()); });
  });
}

/** `privacy [status|off|metadata|full] [--accept-policy VERSION]` */
async function cmdPrivacy(tool, args) {
  const level = (args.find(a => !a.startsWith('--') && a !== 'privacy') || 'status').toLowerCase();
  const flagIndex = args.indexOf('--accept-policy');
  let accept = flagIndex !== -1 ? args[flagIndex + 1] : null;

  if (level === 'status') {
    const { level: current, source } = effectiveLevel();
    const consent = readConsent();
    console.log(`\n${tool}: collecting at '${current}' (from ${source})`);
    console.log(`Consent file: ${consentPath()}`);
    if (consent.policy_version) console.log(`Policy accepted: ${consent.policy_version} on ${consent.accepted_at}`);
    console.log('Change it with: privacy off | privacy metadata | privacy full\n');
    return 0;
  }
  if (!LEVELS.includes(level)) {
    console.error(`Unknown level '${level}'. Use status, off, metadata or full.`);
    return 1;
  }
  const method = accept ? 'cli-flag' : 'cli';
  if (level === FULL && !accept) {
    console.log(POLICY_SUMMARY);
    const answer = (await ask(`Type 'accept' to accept policy ${POLICY_VERSION}: `)).toLowerCase();
    if (answer !== 'accept') {
      console.log('Policy not accepted; level unchanged.');
      return 1;
    }
    accept = POLICY_VERSION;
  }
  try {
    writeConsent(level, method, accept);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    return 1;
  }
  const { level: now, source } = effectiveLevel();
  console.log(`${tool}: now collecting at '${now}' (from ${source}).`);
  return 0;
}

function formatSize(file) {
  try {
    let n = fs.statSync(file).size;
    for (const unit of ['B', 'KB', 'MB', 'GB']) {
      if (n < 1024) return `${Math.round(n)} ${unit}`;
      n /= 1024;
    }
    return `${n.toFixed(1)} TB`;
  } catch {
    return '?';
  }
}

/** `purge [-y]`: delete local queued records and logs. */
async function cmdPurge(files, args) {
  const existing = files.filter(f => fs.existsSync(f));
  if (!existing.length) {
    console.log('Nothing to purge.');
    return 0;
  }
  for (const f of existing) console.log(`  ${f} (${formatSize(f)})`);
  if (!args.includes('-y') && !args.includes('--yes')) {
    if ((await ask('Delete these files? (y/N): ')).toLowerCase() !== 'y') {
      console.log('Nothing deleted.');
      return 0;
    }
  }
  for (const f of existing) {
    try { fs.unlinkSync(f); console.log(`  deleted ${f}`); } catch (e) { console.log(`  could not delete ${f}: ${e.message}`); }
  }
  return 0;
}

/** `doctor`: installed copies on PATH, the active hook and local files. */
function printDoctor(tool, executables, activeHook, files) {
  const { level, source } = effectiveLevel();
  console.log(`\n${tool} doctor`);
  console.log('='.repeat(45));
  console.log(`Collecting at: ${level} (from ${source})`);
  console.log(`This copy:     ${process.execPath} ${process.argv[1]}`);
  console.log(`Active hook:   ${activeHook || 'not installed'}`);
  console.log('\nInstalled copies on PATH:');
  let found = false;
  for (const name of executables) {
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        found = true;
        console.log(`  ${candidate}`);
      } catch { /* not here */ }
    }
  }
  if (!found) console.log('  none');
  console.log('\nLocal files:');
  for (const [label, file] of Object.entries(files)) {
    console.log(`  ${label.padEnd(16)} ${file}  [${fs.existsSync(file) ? formatSize(file) : 'absent'}]`);
  }
  console.log('');
}

/** Run a hook body so it can never break the host tool: errors are swallowed (logged by type). */
async function runHookSafely(fn, writeLog = null) {
  try {
    await fn();
  } catch (e) {
    try { writeLog?.('ERROR', `Hook failed (${e?.code || e?.name || 'Error'})`); } catch { /* ignore */ }
  }
}

// ── install-time API key ──────────────────────────────────────────────────────

/** `****abcd`: never print a whole key. */
function maskKey(key) {
  const k = String(key || '');
  return k.length > 4 ? '*'.repeat(k.length - 4) + k.slice(-4) : '****';
}

/** Read a key from a file: the first non-empty line, trimmed. Throws with a message without the key. */
function readKeyFile(file) {
  let text;
  // A leading ~ is expanded, as Python's Path.expanduser() does (`--api-key-file=~/...`).
  const resolved = (file === '~' || String(file).startsWith('~/') || String(file).startsWith(`~${path.sep}`))
    ? path.join(require('node:os').homedir(), String(file).slice(1))
    : file;
  try {
    text = fs.readFileSync(resolved, 'utf8');
  } catch (e) {
    throw new Error(`Cannot read --api-key-file ${file}: ${e.code || e.message}`);
  }
  const line = text.split(/\r?\n/).map(l => l.trim()).find(Boolean);
  if (!line) throw new Error(`--api-key-file ${file} is empty`);
  return line;
}

/**
 * The logs API key for `install`, without it having to be on the command
 * line: --api-key, then --api-key-file, then $ANOSYS_API_KEY, then the
 * legacy $ANOSYS_HOOK_APIKEY. Returns { key, source } (key '' when none).
 */
function resolveInstallApiKey({ flag = null, file = null, env = process.env } = {}) {
  if (flag && String(flag).trim()) return { key: String(flag).trim(), source: '--api-key' };
  if (file) return { key: readKeyFile(file), source: `--api-key-file ${file}` };
  for (const name of ['ANOSYS_API_KEY', 'ANOSYS_HOOK_APIKEY']) {
    const v = env[name];
    if (v && String(v).trim()) return { key: String(v).trim(), source: `$${name}` };
  }
  return { key: '', source: null };
}

/**
 * The first of `names` given without a value (last on the line, or followed by
 * another option), or null. Python's argparse rejects these; so do the JS CLIs.
 */
function missingArgValue(argv, names) {
  for (let i = 0; i < argv.length; i += 1) {
    if (!names.includes(argv[i])) continue;
    const next = argv[i + 1];
    if (next === undefined || (String(next).startsWith('-') && next !== '-')) return argv[i];
  }
  return null;
}

/** Print the argparse-style error for a flag without its value and return exit code 2. */
function argValueError(prog, name) {
  console.error(`${prog}: error: argument ${name}: expected one argument`);
  return 2;
}

/** True for a key that came from the environment ($ANOSYS_API_KEY, $ANOSYS_HOOK_APIKEY), not a flag or file. */
function isEnvKeySource(source) {
  return typeof source === 'string' && source.startsWith('$');
}

/**
 * A key picked up from the environment may belong to something else (an
 * app-SDK key in $ANOSYS_API_KEY). Check it before it is saved: a key the
 * console resolves to another endpoint type is not saved (returns key ''),
 * one that cannot be checked (offline) is kept with a warning.
 * `check(key)` resolves to 'ok' | 'wrong-type' | 'unknown'.
 * Returns { key, checked } — checked is true when the key was validated as ok.
 */
async function vetEnvApiKey({ key, source, check, log = console.log, warn = console.warn }) {
  const status = await check(key);
  if (status === 'ok') {
    log(`✅ Logs API key from ${source} is valid.`);
    return { key, checked: true };
  }
  if (status === 'wrong-type') {
    warn(`⚠️  The key in ${source} (${maskKey(key)}) is not a key for this integration `
      + '(the console resolves it to another endpoint type, e.g. an app-SDK key); it was NOT saved. '
      + 'Pass the right one with --api-key-file or --api-key.');
    return { key: '', checked: false };
  }
  warn(`⚠️  Could not check the key from ${source} (console unreachable); saving it anyway. `
    + 'Run status later to check it.');
  return { key, checked: true };
}

/** The value after `name` in argv (`--name value` or `--name=value`), or null. */
function argValue(argv, name) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && argv[i + 1] !== undefined) return argv[i + 1];
    if (String(argv[i]).startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  return null;
}

// ── hook command ──────────────────────────────────────────────────────────────

function _inNpxCache(file) {
  return file.split(path.sep).includes('_npx');
}

function _onPath(binName) {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, binName + ext);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (!_inNpxCache(fs.realpathSync(candidate))) return candidate;
      } catch { /* not here */ }
    }
  }
  return null;
}

/**
 * The version of `packageName` that contains `cliPath`: the nearest
 * package.json above the CLI whose name matches. Null when none is found.
 */
function _packageVersion(cliPath, packageName) {
  let dir = path.dirname(cliPath);
  for (let i = 0; i < 6; i += 1) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg && pkg.name === packageName && typeof pkg.version === 'string' && pkg.version) return pkg.version;
    } catch { /* no package.json here */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * The argv a coding tool runs for the hook: this Node and the CLI by absolute
 * path. When the installer itself runs from the npx cache (`npx <pkg> install`),
 * that path is temporary, so use the installed bin on PATH, or else
 * `npx -y <pkg>@<version>` pinned to the version that did the install, so a
 * hook never pulls whatever version is newest on npm at the time of a turn.
 */
function hookCliCommand({ cliPath, binName, packageName, packageVersion }) {
  if (!_inNpxCache(cliPath)) return [process.execPath, cliPath, 'run'];
  const bin = _onPath(binName);
  if (bin) return [bin, 'run'];
  const version = packageVersion || _packageVersion(cliPath, packageName);
  const spec = version ? `${packageName}@${version}` : packageName;
  process.stderr.write(`AnoSys: ${packageName} is not installed globally; the hook will run ${spec} with npx `
    + `(install it with \`npm i -g ${packageName}\` for faster hooks, then run install again).\n`);
  return ['npx', '-y', spec, 'run'];
}

/** The same command as one shell string, each part quoted. */
function hookCliCommandString(opts) {
  return hookCliCommand(opts).map((part) => (/[\s"]/.test(part) || path.isAbsolute(part) ? `"${part}"` : part)).join(' ');
}

module.exports = {
  isEnvKeySource,
  vetEnvApiKey,
  argValue,
  argValueError,
  missingArgValue,
  maskKey,
  readKeyFile,
  resolveInstallApiKey,
  hookCliCommand,
  hookCliCommandString,
  runHookSafely,
  POLICY_SUMMARY,
  createHookLog,
  cmdPrivacy,
  cmdPurge,
  printDoctor,
};
