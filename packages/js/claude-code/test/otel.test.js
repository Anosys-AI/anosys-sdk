'use strict';

// --otel-key: Claude Code's own OTel export. Generic OTEL_* names may belong to
// the user's own collector, so install records what it replaced and
// uninstall / --no-otel restores exactly that.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const installer = require('../src/installer');

describe('otel env install / removal', () => {
  it('writes the traces beta flag with the exporters', () => {
    const env = installer.otelEnv('k');
    assert.equal(env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
    assert.equal(env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA, '1');
    assert.equal(env.OTEL_TRACES_EXPORTER, 'otlp');
    assert.equal(env.OTEL_EXPORTER_OTLP_HEADERS, 'anosys-apikey=k');
  });

  it('restores the values it replaced and leaves other keys alone', () => {
    const start = { env: { KEEP: '1', OTEL_METRICS_EXPORTER: 'console', OTEL_SERVICE_NAME: 'mine' } };
    const { settings, state } = installer.applyOtelEnv(JSON.parse(JSON.stringify(start)), 'k1');
    assert.equal(settings.env.OTEL_METRICS_EXPORTER, 'otlp');
    // reinstall keeps the original "previous" values
    const again = installer.applyOtelEnv(settings, 'k2', state);
    assert.equal(again.settings.env.OTEL_EXPORTER_OTLP_HEADERS, 'anosys-apikey=k2');
    assert.equal(again.state.previous.OTEL_METRICS_EXPORTER, 'console');
    const removed = installer.removeOtelEnv(again.settings, again.state);
    assert.deepEqual(removed.env, start.env);
  });

  it('leaves a key the user changed after install', () => {
    const { settings, state } = installer.applyOtelEnv({ env: {} }, 'k');
    settings.env.OTEL_LOGS_EXPORTER = 'none';
    const removed = installer.removeOtelEnv(settings, state);
    assert.equal(removed.env.OTEL_LOGS_EXPORTER, 'none');
    assert.equal(removed.env.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
  });

  it('does not take over a collector the user set up', () => {
    assert.equal(installer.otelConflict({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' } }, null), 'OTEL_EXPORTER_OTLP_ENDPOINT');
    assert.equal(installer.otelConflict({ env: { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer x' } }, null), 'OTEL_EXPORTER_OTLP_HEADERS');
    assert.equal(installer.otelConflict({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: installer.OTEL_INGESTION_URL, OTEL_EXPORTER_OTLP_HEADERS: 'anosys-apikey=old' } }, null), null);
    assert.equal(installer.otelConflict({ env: {} }, null), null);
  });

  it('cleans up installs from before the state file, only when they point at AnoSys', () => {
    const legacy = {
      env: {
        KEEP: '1',
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        OTEL_SERVICE_NAME: 'claude-code',
        OTEL_TRACES_EXPORTER: 'otlp',
        OTEL_METRICS_EXPORTER: 'otlp',
        OTEL_LOGS_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
        OTEL_EXPORTER_OTLP_ENDPOINT: installer.OTEL_INGESTION_URL,
        OTEL_EXPORTER_OTLP_HEADERS: 'anosys-apikey=abc',
        OTEL_METRICS_INCLUDE_ACCOUNT_UUID: 'false',
      },
    };
    assert.deepEqual(installer.removeOtelEnv(legacy, null).env, { KEEP: '1' });
    const theirs = { env: { OTEL_METRICS_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' } };
    assert.deepEqual(installer.removeOtelEnv(JSON.parse(JSON.stringify(theirs)), null).env, theirs.env);
  });

  it('the hook keys no longer remove someone else\'s OTel settings', () => {
    const out = installer.updateEnv({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318', OTEL_METRICS_EXPORTER: 'otlp' } }, { ANOSYS_HOOK_DRY_RUN: 'false' });
    assert.equal(out.env.OTEL_EXPORTER_OTLP_ENDPOINT, 'http://localhost:4318');
    assert.equal(out.env.OTEL_METRICS_EXPORTER, 'otlp');
  });

  it('warns when Claude Code may pass OTEL_* on to subprocesses', () => {
    assert.equal(installer.otelInheritanceWarning('2.1.128'), null);
    assert.equal(installer.otelInheritanceWarning('2.2.0'), null);
    assert.match(installer.otelInheritanceWarning('2.1.127'), /older than 2\.1\.128/);
    assert.match(installer.otelInheritanceWarning(null), /Could not read/);
    assert.equal(installer.claudeCodeVersion(() => '2.1.300 (Claude Code)\n'), '2.1.300');
    assert.equal(installer.claudeCodeVersion(() => { throw new Error('ENOENT'); }), null);
  });
});

describe('cli install --otel-key / --no-otel / uninstall (temp HOME)', () => {
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  const run = (home, args) => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: '', ANOSYS_API_KEY: '', ANOSYS_HOOK_APIKEY: '', ANOSYS_RESOLVER_URL: 'http://127.0.0.1:9/none' },
    encoding: 'utf8',
  });

  it('round-trips settings.json exactly', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-otel-'));
    const settingsPath = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const original = { env: { KEEP: 'x', OTEL_METRICS_EXPORTER: 'console' }, theme: 'dark' };
    fs.writeFileSync(settingsPath, JSON.stringify(original));

    let r = run(home, ['install', '-y', '--otel-key', 'otel-secret-key']);
    assert.equal(r.status, 0, r.stderr);
    let s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(s.env.OTEL_EXPORTER_OTLP_HEADERS, 'anosys-apikey=otel-secret-key');
    assert.equal(s.env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA, '1');
    assert.ok(!r.stdout.includes('otel-secret-key'), 'key must not be printed');

    r = run(home, ['install', '-y', '--no-otel']);
    assert.equal(r.status, 0, r.stderr);
    s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(s.env.OTEL_METRICS_EXPORTER, 'console');
    assert.equal(s.env.OTEL_EXPORTER_OTLP_HEADERS, undefined);
    assert.equal(s.env.CLAUDE_CODE_ENABLE_TELEMETRY, undefined);

    run(home, ['install', '-y', '--otel-key', 'k']);
    r = run(home, ['uninstall']);
    assert.equal(r.status, 0, r.stderr);
    s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(s.env, original.env);
    assert.equal(s.theme, 'dark');
    assert.ok(!fs.existsSync(path.join(home, '.claude', 'state', 'anosys_otel_env.json')));
  });

  it('keeps a user collector and says so', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-otel-'));
    const settingsPath = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' } }));
    const r = run(home, ['install', '-y', '--otel-key', 'k']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr + r.stdout, /NOT enabled/);
    const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(s.env.OTEL_EXPORTER_OTLP_ENDPOINT, 'http://localhost:4318');
    assert.equal(s.env.OTEL_EXPORTER_OTLP_HEADERS, undefined);
  });
});

describe('cli install reads the logs key without it on the command line', () => {
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  const run = (home, args, extraEnv = {}) => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: '', ANOSYS_API_KEY: '', ANOSYS_HOOK_APIKEY: '', ANOSYS_RESOLVER_URL: 'http://127.0.0.1:9/none', ...extraEnv },
    encoding: 'utf8',
  });
  const settingsOf = (home) => JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));

  it('from $ANOSYS_API_KEY', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-key-'));
    const r = run(home, ['install', '-y'], { ANOSYS_API_KEY: 'env-secret-key-9876' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(settingsOf(home).env.ANOSYS_HOOK_APIKEY, 'env-secret-key-9876');
    assert.ok(!(r.stdout + r.stderr).includes('env-secret-key-9876'));
    assert.match(r.stdout, /\$ANOSYS_API_KEY/);
  });

  it('from --api-key-file', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-key-'));
    const keyFile = path.join(home, 'key.txt');
    fs.writeFileSync(keyFile, 'file-secret-key-5432\n', { mode: 0o600 });
    const r = run(home, ['install', '-y', '--api-key-file', keyFile], { ANOSYS_API_KEY: 'ignored-env-key' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(settingsOf(home).env.ANOSYS_HOOK_APIKEY, 'file-secret-key-5432');
    assert.ok(!(r.stdout + r.stderr).includes('file-secret-key-5432'));
  });

  it('a missing key file fails without writing settings', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-key-'));
    const r = run(home, ['install', '-y', '--api-key-file', path.join(home, 'nope')]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Cannot read --api-key-file/);
    assert.ok(!fs.existsSync(path.join(home, '.claude', 'settings.json')));
  });

  it('manual mode prints placeholders, not the key', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-key-'));
    const r = run(home, ['install', '-y', '--no-auto-update', '--api-key', 'flag-secret-key-1111', '--otel-key', 'otel-secret-2222']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes('flag-secret-key-1111'));
    assert.ok(!r.stdout.includes('otel-secret-2222'));
    assert.match(r.stdout, /<your logs API key>/);
  });
});

describe('reinstall without a key keeps the installed key', () => {
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  const run = (home, args) => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: '', ANOSYS_API_KEY: '', ANOSYS_HOOK_APIKEY: '', ANOSYS_RESOLVER_URL: 'http://127.0.0.1:9/none' },
    encoding: 'utf8',
  });
  const settingsOf = (home) => JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));

  it('install -y --no-otel after install --api-key --otel-key', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-keep-'));
    assert.equal(run(home, ['install', '-y', '--api-key', 'hook-key-1234', '--otel-key', 'otel-k']).status, 0);
    const r = run(home, ['install', '-y', '--no-otel']);
    assert.equal(r.status, 0, r.stderr);
    const s = settingsOf(home);
    assert.equal(s.env.ANOSYS_HOOK_APIKEY, 'hook-key-1234');
    assert.equal(s.env.OTEL_EXPORTER_OTLP_HEADERS, undefined);
    assert.match(r.stdout, /kept the existing key \(\*+1234\)/);
    assert.ok(!r.stdout.includes('hook-key-1234'));
  });

  it('migrates the legacy ANOSYS_HOOK_API_KEY name', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-keep-'));
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { ANOSYS_HOOK_API_KEY: 'legacy-key-9999' } }));
    assert.equal(run(home, ['install', '-y']).status, 0);
    const s = settingsOf(home);
    assert.equal(s.env.ANOSYS_HOOK_APIKEY, 'legacy-key-9999');
    assert.equal(s.env.ANOSYS_HOOK_API_KEY, undefined);
  });
});

describe('JS CLI flag parsing matches Python argparse', () => {
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  const run = (home, args) => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: '', ANOSYS_API_KEY: '', ANOSYS_HOOK_APIKEY: '', ANOSYS_RESOLVER_URL: 'http://127.0.0.1:9/none' },
    encoding: 'utf8',
  });

  it('--otel-key=<key> works', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-args-'));
    const r = run(home, ['install', '-y', '--otel-key=otel-eq-key']);
    assert.equal(r.status, 0, r.stderr);
    const s = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    assert.equal(s.env.OTEL_EXPORTER_OTLP_HEADERS, 'anosys-apikey=otel-eq-key');
  });

  for (const args of [['--api-key'], ['--api-key-file'], ['--otel-key'], ['--api-key', '-y']]) {
    it(`fails fast on ${args.join(' ')} without a value`, () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-args-'));
      const r = run(home, ['install', '-y', ...args]);
      assert.equal(r.status, 2);
      assert.match(r.stderr, new RegExp(`argument ${args[0]}: expected one argument`));
      assert.ok(!fs.existsSync(path.join(home, '.claude', 'settings.json')));
    });
  }

  it('--api-key-file=~/path expands ~', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-args-'));
    fs.writeFileSync(path.join(home, 'k.txt'), 'tilde-key-2222\n');
    const r = run(home, ['install', '-y', '--api-key-file=~/k.txt']);
    assert.equal(r.status, 0, r.stderr);
    const s = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    assert.equal(s.env.ANOSYS_HOOK_APIKEY, 'tilde-key-2222');
  });
});

describe('status reports an OTel-only install', () => {
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  it('shows the AnoSys OTel export without the Stop hook', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-status-'));
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: installer.otelEnv('otel-only-key') }));
    const r = spawnSync(process.execPath, [cli, 'status'], {
      env: { ...process.env, HOME: home, USERPROFILE: home, ANOSYS_RESOLVER_URL: 'http://127.0.0.1:9/none' }, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /hook is NOT installed/);
    assert.match(r.stdout, /OTel export to AnoSys: ENABLED/);
    assert.match(r.stdout, /--no-otel/);
    assert.ok(!r.stdout.includes('otel-only-key'));
  });
});

describe('a wrong-type key from $ANOSYS_API_KEY is not saved', () => {
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  const http = require('http');
  const runAsync = (home, args, extraEnv) => new Promise((resolve) => {
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, PATH: '', ANOSYS_API_KEY: '', ANOSYS_HOOK_APIKEY: '', ...extraEnv },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  async function withResolver(apiUrl, fn) {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ apiUrl })); });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      return await fn(`http://127.0.0.1:${server.address().port}/api/resolveapikeys`);
    } finally { await new Promise((r) => server.close(r)); }
  }
  const settingsOf = (home) => JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));

  it('app-SDK key in $ANOSYS_API_KEY: warned and not saved', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-guard-'));
    await withResolver('https://api.anosys.ai/ingestion/1/g/2', async (url) => {
      const r = await runAsync(home, ['install', '-y'], { ANOSYS_API_KEY: 'app-sdk-key-1234', ANOSYS_RESOLVER_URL: url });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /NOT saved/);
      assert.equal(settingsOf(home).env.ANOSYS_HOOK_APIKEY, undefined);
      assert.ok(!(r.stdout + r.stderr).includes('app-sdk-key-1234'));
    });
  });

  it('a CC key in $ANOSYS_API_KEY is saved', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-guard-'));
    await withResolver('https://api.anosys.ai/ingestion/1/cc/2', async (url) => {
      const r = await runAsync(home, ['install', '-y'], { ANOSYS_API_KEY: 'cc-key-5678', ANOSYS_RESOLVER_URL: url });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(settingsOf(home).env.ANOSYS_HOOK_APIKEY, 'cc-key-5678');
    });
  });

  it('offline: the env key is saved with a warning; an explicit --api-key is never dropped', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-cc-guard-'));
    let r = await runAsync(home, ['install', '-y'], { ANOSYS_API_KEY: 'env-key-0001', ANOSYS_RESOLVER_URL: 'http://127.0.0.1:9/none' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /Could not check/);
    assert.equal(settingsOf(home).env.ANOSYS_HOOK_APIKEY, 'env-key-0001');
    await withResolver('https://api.anosys.ai/ingestion/1/g/2', async (url) => {
      r = await runAsync(home, ['install', '-y', '--api-key', 'explicit-key-0002'], { ANOSYS_RESOLVER_URL: url });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(settingsOf(home).env.ANOSYS_HOOK_APIKEY, 'explicit-key-0002');
    });
  });
});
