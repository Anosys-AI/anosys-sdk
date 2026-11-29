'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cli = require('../src/cli.js');
const hookRunner = require('../src/hookRunner.js');

describe('antigravity JS CLI lifecycle (in-process workspace mode)', () => {
  let tmpDir;
  let prevCwd;
  let prevHome;
  let prevAnosysHome;
  let prevEnvKey;
  let prevExit;
  let prevArgv;
  let exitCodes;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-js-cli-'));
    prevCwd = process.cwd();
    prevHome = process.env.HOME;
    prevAnosysHome = process.env.ANOSYS_HOME;
    prevEnvKey = process.env.ANOSYS_API_KEY;
    prevExit = process.exit;
    prevArgv = process.argv;
    exitCodes = [];
    process.chdir(tmpDir);
    process.env.HOME = tmpDir;
    process.env.ANOSYS_HOME = path.join(tmpDir, '.anosys');
    delete process.env.ANOSYS_API_KEY;
    process.exit = (code = 0) => {
      exitCodes.push(code);
      throw new Error(`__EXIT_${code}__`);
    };
  });

  afterEach(() => {
    process.exit = prevExit;
    process.argv = prevArgv;
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevAnosysHome === undefined) delete process.env.ANOSYS_HOME; else process.env.ANOSYS_HOME = prevAnosysHome;
    if (prevEnvKey === undefined) delete process.env.ANOSYS_API_KEY; else process.env.ANOSYS_API_KEY = prevEnvKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parseArgs, install --workspace, reinstall, status, doctor, uninstall, and help work cleanly', async () => {
    const parsed = cli.parseArgs(['install', '--workspace', '--api-key=k1', '--endpoint-url', 'https://example.invalid/ingest', '-y', '--redaction']);
    assert.equal(parsed.workspace, true);
    assert.equal(parsed.apiKey, 'k1');
    assert.equal(parsed.redaction, true);

    const runMain = async (args) => {
      process.argv = ['node', 'cli.js', ...args];
      await cli.main();
    };

    await runMain(['status', '--workspace']);
    await runMain(['install', '-y', '--workspace', '--api-key', 'ag-js-key-1234', '--redaction']);
    assert.ok(fs.existsSync(path.join(tmpDir, '.agents', 'hooks.json')));

    await runMain(['install', '-y', '--workspace']);
    await runMain(['status', '--workspace']);
    await runMain(['doctor', '--workspace']);
    await runMain(['uninstall', '--workspace']);

    await assert.rejects(() => runMain(['--help']), /__EXIT_0__/);
    assert.equal(exitCodes[0], 0);
  });

  it('hookRunner exposes constants and paths cleanly', () => {
    assert.ok(hookRunner.LOG_FILE);
    assert.ok(hookRunner.PENDING_FILE);
    assert.ok(hookRunner.PAUSE_FILE);
  });
});
