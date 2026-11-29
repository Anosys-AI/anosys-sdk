import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import core from '../src/index.js';

const {
  POLICY_VERSION,
  argValue,
  argValueError,
  cmdPrivacy,
  cmdPurge,
  createHookLog,
  hookCliCommandString,
  missingArgValue,
  printDoctor,
  runHookSafely,
  vetEnvApiKey,
} = core;

describe('hookCli shared helpers & subcommands', () => {
  it('createHookLog writes 0600 log and rotates when exceeding LOG_MAX_BYTES', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-hooklog-'));
    try {
      const logFile = path.join(tmp, 'sub', 'hook.log');
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, 'x'.repeat(5000010), 'utf8');
      const writeLog = createHookLog(logFile);
      writeLog('INFO', 'rotated');
      assert.ok(fs.existsSync(`${logFile}.1`));
      assert.ok(fs.readFileSync(logFile, 'utf8').includes('rotated'));

      // Second rotation moves .1 -> .2
      fs.writeFileSync(logFile, 'y'.repeat(5000010), 'utf8');
      writeLog('WARN', 'rotated-again');
      assert.ok(fs.existsSync(`${logFile}.2`));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cmdPrivacy handles status, invalid level, metadata, and --accept-policy full', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-priv-cli-'));
    const prevHome = process.env.ANOSYS_HOME;
    const prevOsHome = process.env.HOME;
    process.env.ANOSYS_HOME = tmp;
    process.env.HOME = tmp;
    try {
      assert.equal(await cmdPrivacy('demo-cli', ['status']), 0);
      assert.equal(await cmdPrivacy('demo-cli', ['bogus']), 1);
      assert.equal(await cmdPrivacy('demo-cli', ['metadata']), 0);
      assert.equal(await cmdPrivacy('demo-cli', ['full', '--accept-policy', 'wrong']), 1);
      assert.equal(await cmdPrivacy('demo-cli', ['full', '--accept-policy', POLICY_VERSION]), 0);
      assert.equal(await cmdPrivacy('demo-cli', ['status']), 0);
    } finally {
      if (prevHome === undefined) delete process.env.ANOSYS_HOME; else process.env.ANOSYS_HOME = prevHome;
      if (prevOsHome === undefined) delete process.env.HOME; else process.env.HOME = prevOsHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cmdPurge, printDoctor, and runHookSafely handle existing, missing, and erroring cases', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-doc-cli-'));
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeBin = path.join(binDir, 'anosys-demo-tool');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const sampleFile = path.join(tmp, 'pending.jsonl');
    fs.writeFileSync(sampleFile, '{"k":1}\n', 'utf8');

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${prevPath || ''}`;
    try {
      printDoctor('anosys-demo', ['anosys-demo-tool'], 'node cli.js run', {
        present: sampleFile,
        missing: path.join(tmp, 'missing.log'),
      });
      assert.equal(await cmdPurge([path.join(tmp, 'nope.log')], ['-y']), 0);
      assert.equal(await cmdPurge([sampleFile], ['-y']), 0);
      assert.equal(fs.existsSync(sampleFile), false);

      let loggedError = '';
      await runHookSafely(
        async () => { throw new Error('hook boom'); },
        (lvl, msg) => { loggedError = `${lvl}:${msg}`; },
      );
      assert.ok(loggedError.includes('ERROR:Hook failed'));
    } finally {
      process.env.PATH = prevPath;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('arg helpers, vetEnvApiKey, and hookCliCommandString cover all return modes', async () => {
    assert.equal(argValue(['--api-key=secret1', 'status'], '--api-key'), 'secret1');
    assert.equal(argValue(['--api-key', 'secret2'], '--api-key'), 'secret2');
    assert.equal(argValue(['status'], '--api-key'), null);
    assert.equal(missingArgValue(['install', '--api-key'], ['--api-key']), '--api-key');
    assert.equal(argValueError('demo', '--api-key'), 2);

    assert.deepEqual(
      await vetEnvApiKey({ key: '12345678', source: '$ANOSYS_API_KEY', check: async () => 'ok', log: () => {}, warn: () => {} }),
      { key: '12345678', checked: true },
    );
    assert.deepEqual(
      await vetEnvApiKey({ key: '12345678', source: '$ANOSYS_API_KEY', check: async () => 'wrong-type', log: () => {}, warn: () => {} }),
      { key: '', checked: false },
    );
    assert.deepEqual(
      await vetEnvApiKey({ key: '12345678', source: '$ANOSYS_API_KEY', check: async () => 'unknown', log: () => {}, warn: () => {} }),
      { key: '12345678', checked: true },
    );

    const cmdStr = hookCliCommandString({
      cliPath: '/tmp/my tool/cli.js',
      binName: 'anosys-demo',
      packageName: 'anosys-sdk-demo',
      packageVersion: '1.0.0',
    });
    assert.ok(cmdStr.includes('"/tmp/my tool/cli.js"'));
  });
});
