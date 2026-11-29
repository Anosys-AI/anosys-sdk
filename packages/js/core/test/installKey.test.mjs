import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { argValue, maskKey, resolveInstallApiKey } = require('../src/hookCli.js');

// Same cases as Python tests/test_install_key.py

test('the key comes from --api-key, then --api-key-file, then $ANOSYS_API_KEY, then $ANOSYS_HOOK_APIKEY', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-key-'));
  const file = path.join(dir, 'key');
  fs.writeFileSync(file, '\n  file-key-1234  \nsecond line\n', { mode: 0o600 });
  const env = { ANOSYS_API_KEY: 'env-key-5678', ANOSYS_HOOK_APIKEY: 'legacy-key-0000' };
  assert.deepEqual(resolveInstallApiKey({ flag: ' flag-key ', file, env }), { key: 'flag-key', source: '--api-key' });
  assert.deepEqual(resolveInstallApiKey({ file, env }), { key: 'file-key-1234', source: `--api-key-file ${file}` });
  assert.deepEqual(resolveInstallApiKey({ env }), { key: 'env-key-5678', source: '$ANOSYS_API_KEY' });
  assert.deepEqual(resolveInstallApiKey({ env: { ANOSYS_HOOK_APIKEY: 'legacy-key-0000' } }), { key: 'legacy-key-0000', source: '$ANOSYS_HOOK_APIKEY' });
  assert.deepEqual(resolveInstallApiKey({ env: {} }), { key: '', source: null });
});

test('a missing or empty key file is an error that does not contain a key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-key-'));
  assert.throws(() => resolveInstallApiKey({ file: path.join(dir, 'nope'), env: {} }), /Cannot read --api-key-file/);
  const empty = path.join(dir, 'empty');
  fs.writeFileSync(empty, '\n \n');
  assert.throws(() => resolveInstallApiKey({ file: empty, env: {} }), /is empty/);
});

test('maskKey shows the last four characters only', () => {
  assert.equal(maskKey('abcdefgh1234'), '********1234');
  assert.equal(maskKey('abc'), '****');
  assert.equal(maskKey(''), '****');
});

test('argValue reads --flag value and --flag=value', () => {
  assert.equal(argValue(['install', '--api-key-file', '/k', '-y'], '--api-key-file'), '/k');
  assert.equal(argValue(['install', '--api-key=abc=def'], '--api-key'), 'abc=def');
  assert.equal(argValue(['install'], '--api-key'), null);
});

test('missingArgValue finds a flag given without its value', () => {
  const { missingArgValue } = require('../src/hookCli.js');
  const flags = ['--api-key', '--api-key-file', '--otel-key'];
  assert.equal(missingArgValue(['install', '-y', '--api-key'], flags), '--api-key');
  assert.equal(missingArgValue(['install', '--api-key-file', '-y'], flags), '--api-key-file');
  assert.equal(missingArgValue(['install', '--otel-key', 'k', '--api-key', 'a'], flags), null);
  assert.equal(missingArgValue(['install', '--otel-key=k'], flags), null);
});

test('readKeyFile expands a leading ~ like Python expanduser', () => {
  const { readKeyFile } = require('../src/hookCli.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-tilde-'));
  fs.mkdirSync(path.join(home, '.config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'k'), 'tilde-key-1\n');
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.equal(readKeyFile('~/.config/k'), 'tilde-key-1');
  } finally { process.env.HOME = saved; }
});
