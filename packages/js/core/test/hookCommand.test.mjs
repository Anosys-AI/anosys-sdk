import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { hookCliCommand, hookCliCommandString } = require('../src/hookCli.js');

const opts = (cliPath) => ({ cliPath, binName: 'anosys-test-bin', packageName: 'anosys-sdk-test' });

test('an installed CLI is run by absolute path with this Node', () => {
  const cli = path.join(os.tmpdir(), 'lib', 'node_modules', 'x', 'src', 'cli.js');
  assert.deepEqual(hookCliCommand(opts(cli)), [process.execPath, cli, 'run']);
  assert.ok(hookCliCommandString(opts(cli)).startsWith(`"${process.execPath}"`));
});

test('from the npx cache, the installed bin on PATH is used', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-bin-'));
  const bin = path.join(dir, 'anosys-test-bin');
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = dir;
  try {
    const cli = path.join(os.homedir(), '.npm', '_npx', 'abc', 'node_modules', 'x', 'src', 'cli.js');
    assert.deepEqual(hookCliCommand(opts(cli)), [bin, 'run']);
  } finally { process.env.PATH = saved; }
});

test('from the npx cache without an installed bin, npx -y runs the package pinned to its version', () => {
  const saved = process.env.PATH;
  process.env.PATH = '';
  const write = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk) => { stderr += chunk; return true; };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-npx-'));
  const pkgDir = path.join(root, '_npx', 'abc', 'node_modules', 'anosys-sdk-test');
  fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'anosys-sdk-test', version: '1.2.3' }));
  try {
    const cli = path.join(pkgDir, 'src', 'cli.js');
    assert.deepEqual(hookCliCommand(opts(cli)), ['npx', '-y', 'anosys-sdk-test@1.2.3', 'run']);
    assert.equal(hookCliCommandString(opts(cli)), 'npx -y anosys-sdk-test@1.2.3 run');
    assert.match(stderr, /npm i -g anosys-sdk-test/);
  } finally { process.env.PATH = saved; process.stderr.write = write; }
});

test('a package.json with another name is not used for the pin', () => {
  const saved = process.env.PATH;
  process.env.PATH = '';
  const write = process.stderr.write;
  process.stderr.write = () => true;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-npx-'));
  const pkgDir = path.join(root, '_npx', 'abc', 'node_modules', 'other');
  fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'other', version: '9.9.9' }));
  try {
    const cli = path.join(pkgDir, 'src', 'cli.js');
    assert.deepEqual(hookCliCommand({ ...opts(cli), packageVersion: '0.4.1' }), ['npx', '-y', 'anosys-sdk-test@0.4.1', 'run']);
    assert.deepEqual(hookCliCommand(opts(cli)), ['npx', '-y', 'anosys-sdk-test', 'run']);
  } finally { process.env.PATH = saved; process.stderr.write = write; }
});

test('the real packages resolve their own version from the npx cache', () => {
  for (const [dir, name] of [['claude-code', 'anosys-sdk-claude-code'], ['codex', 'anosys-sdk-codex'], ['antigravity', 'anosys-sdk-antigravity']]) {
    const pkgJson = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', dir, 'package.json');
    const { version } = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-npx-'));
    const pkgDir = path.join(root, '_npx', 'abc', 'node_modules', name);
    fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true });
    fs.copyFileSync(pkgJson, path.join(pkgDir, 'package.json'));
    const saved = process.env.PATH;
    process.env.PATH = '';
    const write = process.stderr.write;
    process.stderr.write = () => true;
    try {
      const argv = hookCliCommand({ cliPath: path.join(pkgDir, 'src', 'cli.js'), binName: 'none', packageName: name });
      assert.deepEqual(argv, ['npx', '-y', `${name}@${version}`, 'run']);
    } finally { process.env.PATH = saved; process.stderr.write = write; }
  }
});
