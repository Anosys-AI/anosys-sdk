'use strict';

// install reads the logs key from $ANOSYS_API_KEY or --api-key-file (not only the command line).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const cli = path.join(__dirname, '..', 'src', 'cli.js');

function run(home, args, extraEnv = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, ANOSYS_API_KEY: '', ANOSYS_HOOK_APIKEY: '', ANOSYS_RESOLVER_URL: 'http://127.0.0.1:9/none', ...extraEnv },
    encoding: 'utf8',
  });
}

function envFileOf(home) {
  const found = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === 'anosys-env.json') found.push(p);
    }
  };
  walk(home);
  assert.equal(found.length, 1, 'one anosys-env.json');
  return JSON.parse(fs.readFileSync(found[0], 'utf8'));
}

test('install takes the key from $ANOSYS_API_KEY and does not print it', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-key-'));
  const r = run(home, ['install', '-y'], { ANOSYS_API_KEY: 'env-secret-key-9876' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(envFileOf(home).ANOSYS_HOOK_APIKEY, 'env-secret-key-9876');
  assert.ok(!(r.stdout + r.stderr).includes('env-secret-key-9876'));
});

test('install takes the key from --api-key-file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-key-'));
  const keyFile = path.join(home, 'key.txt');
  fs.writeFileSync(keyFile, 'file-secret-key-5432\n', { mode: 0o600 });
  const r = run(home, ['install', '-y', '--api-key-file', keyFile]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(envFileOf(home).ANOSYS_HOOK_APIKEY, 'file-secret-key-5432');
  assert.ok(!(r.stdout + r.stderr).includes('file-secret-key-5432'));
});

test('reinstall without a key keeps the installed key', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-keep-'));
  assert.equal(run(home, ['install', '-y', '--api-key', 'hook-key-1234']).status, 0);
  const r = run(home, ['install', '-y']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(envFileOf(home).ANOSYS_HOOK_APIKEY, 'hook-key-1234');
  assert.match(r.stdout, /kept the existing key/);
});

test('a flag without its value fails fast like argparse', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-args-'));
  const r = run(home, ['install', '--api-key', '-y']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /argument --api-key: expected one argument/);
});

test('a wrong-type key from $ANOSYS_API_KEY is not saved', async () => {
  const http = require('http');
  const { spawn } = require('child_process');
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ apiUrl: 'https://api.anosys.ai/ingestion/1/g/2' })); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-guard-'));
  try {
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, 'install', '-y'], {
        env: { ...process.env, HOME: home, USERPROFILE: home, ANOSYS_API_KEY: 'app-sdk-key-1234', ANOSYS_HOOK_APIKEY: '',
          ANOSYS_RESOLVER_URL: `http://127.0.0.1:${server.address().port}/api/resolveapikeys` },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('close', (status) => resolve({ status, out }));
    });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /NOT saved/);
    assert.equal(envFileOf(home).ANOSYS_HOOK_APIKEY, '');
    assert.ok(!r.out.includes('app-sdk-key-1234'));
  } finally { await new Promise((r) => server.close(r)); }
});
