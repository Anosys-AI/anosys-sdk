'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cli = require('../src/cli.js');
const hookRunner = require('../src/hookRunner.js');

let hasSmolToml = false;
try {
  require.resolve('smol-toml');
  hasSmolToml = true;
} catch { /* local workspace without codex node_modules */ }

describe('codex JS CLI lifecycle & hookRunner edge cases', () => {
  let tmpDir;
  let prevHome;
  let prevAnosysHome;
  let prevCodexHome;
  let prevApiKey;
  let prevHookApiKey;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-js-cli-'));
    prevHome = process.env.HOME;
    prevAnosysHome = process.env.ANOSYS_HOME;
    prevCodexHome = process.env.CODEX_HOME;
    prevApiKey = process.env.ANOSYS_API_KEY;
    prevHookApiKey = process.env.ANOSYS_HOOK_APIKEY;
    process.env.HOME = tmpDir;
    process.env.ANOSYS_HOME = path.join(tmpDir, '.anosys');
    process.env.CODEX_HOME = path.join(tmpDir, '.codex');
    delete process.env.ANOSYS_API_KEY;
    delete process.env.ANOSYS_HOOK_APIKEY;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevAnosysHome === undefined) delete process.env.ANOSYS_HOME; else process.env.ANOSYS_HOME = prevAnosysHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    if (prevApiKey === undefined) delete process.env.ANOSYS_API_KEY; else process.env.ANOSYS_API_KEY = prevApiKey;
    if (prevHookApiKey === undefined) delete process.env.ANOSYS_HOOK_APIKEY; else process.env.ANOSYS_HOOK_APIKEY = prevHookApiKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('cmdInstall, cmdStatus, and cmdUninstall run cleanly against temporary CODEX_HOME', async () => {
    cli.cmdStatus();

    await cli.cmdInstall(['-y', '--api-key', 'codex-js-1234', '--no-auto-update']);

    process.exitCode = undefined;
    await cli.cmdInstall(['-y', '--api-key']);
    assert.equal(process.exitCode, 2);
    process.exitCode = undefined;

    const installArgs = ['-y', '--api-key', 'codex-js-1234', '--redaction'];
    if (hasSmolToml) installArgs.push('--otel-key', 'otel-js-5678');
    await cli.cmdInstall(installArgs);
    assert.ok(fs.existsSync(path.join(tmpDir, '.codex', 'config.toml')));

    await cli.cmdInstall(['-y']);
    cli.cmdStatus();

    await cli.cmdUninstall();
    cli.cmdStatus();
  });

  it('hookRunner.parseArgv, rollout extraction & processNotification handle valid and ignored cases', async () => {
    const parsed = hookRunner.parseArgv(['--previous-notify', '["echo","ok"]', '{"type":"test"}']);
    assert.deepEqual(parsed.previous, ['echo', 'ok']);
    assert.equal(parsed.raw, '{"type":"test"}');

    const sessDir = path.join(tmpDir, '.codex', 'sessions', '2026', '11', '29');
    fs.mkdirSync(sessDir, { recursive: true });
    const rolloutPath = path.join(sessDir, 'rollout-20261129-thr-js-1.jsonl');
    const rolloutEvents = [
      { timestamp: '2026-11-29T10:00:00Z', type: 'session_meta', payload: { id: 'thr-js-1', model_provider: 'openai' } },
      { timestamp: '2026-11-29T10:00:00Z', type: 'turn_context', payload: { turn_id: 'turn-js-1', model: 'gpt-5-mini', cwd: tmpDir, approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' } } },
      { timestamp: '2026-11-29T10:00:00Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-js-1', started_at: 1764410400 } },
      { timestamp: '2026-11-29T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'check' } },
      { timestamp: '2026-11-29T10:00:01Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'cmd-1', command: ['ls'], stdout: 'x' }, started_at_ms: 1764410401000, completed_at_ms: 1764410401100 } },
      { timestamp: '2026-11-29T10:00:02Z', type: 'response_item', payload: { type: 'function_call', call_id: 'fc-1', name: 'read', arguments: '{}' } },
      { timestamp: '2026-11-29T10:00:02Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'fc-1', output: 'ok' } },
      { timestamp: '2026-11-29T10:00:03Z', type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'cc-1', name: 'patch', input: '***' } },
      { timestamp: '2026-11-29T10:00:03Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'cc-1', output: 'done' } },
      { timestamp: '2026-11-29T10:00:03Z', type: 'event_msg', payload: { type: 'web_search_end', call_id: 'ws-1' } },
      { timestamp: '2026-11-29T10:00:04Z', type: 'response_item', payload: { type: 'web_search_call', action: { type: 'search', query: 'anosys' }, status: 'completed' } },
      { timestamp: '2026-11-29T10:00:04Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5 }, last_token_usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } } },
      { timestamp: '2026-11-29T10:00:05Z', type: 'token_usage_record', payload: { turn_token_usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } } },
      { timestamp: '2026-11-29T10:00:06Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } },
      { timestamp: '2026-11-29T10:00:06Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'done', completed_at: 1764410406, duration_ms: 6000 } },
      { timestamp: '2026-11-29T10:00:07Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-js-2' } },
    ];
    fs.writeFileSync(rolloutPath, rolloutEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const extracted = hookRunner.extractTurnFromRollout(rolloutPath, 'turn-js-1');
    assert.ok(extracted);
    assert.equal(extracted.tool_calls.length, 4);
    assert.equal(extracted.tokens.total_tokens, 14);

    await hookRunner.processNotification('not-json');
    await hookRunner.processNotification(JSON.stringify({ type: 'ignored', cwd: tmpDir }));
  });
});
