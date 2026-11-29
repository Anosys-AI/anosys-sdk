'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  calculateCost,
  extractCommandsAndPaths,
  transformCodexTurn
} = require('../src/mapper');

const {
  backup,
  hasAnosysHook,
  loadToml,
  updateCodexConfig,
  removeCodexConfig,
  updateCodexEnv
} = require('../src/installer');

const {
  extractTurnFromRollout,
  extractTurnFallback
} = require('../src/hookRunner');

test('calculateCost calculates correct OpenAI pricing', () => {
  const cost4o = calculateCost('gpt-4o', 1000, 1000, 500);
  assert.ok(cost4o > 0);

  const costO3 = calculateCost('o3-mini', 2000, 500, 0);
  assert.ok(costO3 > 0);
});

test('extractCommandsAndPaths parses tools correctly', () => {
  const tools = [
    { tool: 'shell', args: JSON.stringify({ command: 'npm test' }) },
    { tool: 'apply_patch', args: JSON.stringify({ path: 'src/index.js' }) },
    { tool: 'web_search', args: 'node docs' }
  ];
  const { commands, writtenPaths } = extractCommandsAndPaths(tools);
  assert.ok(commands.includes('npm test'));
  assert.ok(writtenPaths.includes('src/index.js'));
});

test('transformCodexTurn matches AnoSys schema', () => {
  const turn = {
    turn_id: 'turn-js-1',
    model: 'gpt-4o',
    model_provider: 'openai',
    cwd: '/project/app',
    permission_mode: 'auto',
    user_prompt: 'Run build',
    assistant_output: 'Build successful.',
    turn_start_ms: 1700000000000,
    turn_end_ms: 1700000004000,
    duration_ms: 4000,
    tokens: {
      input_tokens: 1200,
      output_tokens: 250,
      total_tokens: 1450,
      cached_input_tokens: 400,
      reasoning_output_tokens: 50
    },
    tool_calls: [
      {
        tool: 'shell',
        args: JSON.stringify({ command: 'npm run build' }),
        output: 'Done',
        call_id: 'c_build',
        start_ts: 1700000001000,
        end_ts: 1700000002000
      }
    ]
  };

  const mapped = transformCodexTurn(turn, 'session-js', 'turn-js-1');

  assert.equal(mapped.cvs200, 'CodexHook');
  assert.equal(mapped.sessionId, 'session-js');
  assert.equal(mapped.uuid, 'turn-js-1');
  assert.equal(mapped.raw_uuid, 'turn-js-1');
  assert.equal(mapped.userPrompt, 'Run build');
  assert.equal(mapped.assistantText, 'Build successful.');
  assert.equal(mapped.model, 'gpt-4o');
  assert.equal(mapped.project, 'app');
  assert.equal(mapped.input_tokens, 1200);
  assert.equal(mapped.output_tokens, 250);
  assert.equal(mapped.cache_read, 400);
  assert.equal(mapped.reasoning_tokens, 50);
  assert.equal(mapped.has_thinking, true);
  assert.equal(mapped.tool_count, 1);
  assert.ok(mapped.commands.includes('npm run build'));
  assert.ok(mapped.cvs199);
  // In native CC schema mode, duplicate CV columns are not emitted
  assert.equal(mapped.cvn41, undefined);
  assert.equal(mapped.cvs90, undefined);
  assert.equal(mapped.cvs13, undefined);
});

test('transformCodexTurn fallback CV mode when not CC pixel', (t) => {
  const oldEnv = process.env.ANOSYS_CODEX_PIXEL;
  process.env.ANOSYS_CODEX_PIXEL = 'false';
  t.after(() => {
    if (oldEnv === undefined) delete process.env.ANOSYS_CODEX_PIXEL;
    else process.env.ANOSYS_CODEX_PIXEL = oldEnv;
  });

  const turn = {
    turn_id: 'turn-js-1',
    model: 'gpt-4o',
    model_provider: 'openai',
    cwd: '/project/app',
    permission_mode: 'auto',
    user_prompt: 'Run build',
    assistant_output: 'Build successful.',
    turn_start_ms: 1700000000000,
    turn_end_ms: 1700000004000,
    duration_ms: 4000,
    tokens: {
      input_tokens: 1200,
      output_tokens: 250,
      total_tokens: 1450,
      cached_input_tokens: 400,
      reasoning_output_tokens: 50
    },
    tool_calls: [
      {
        tool: 'shell',
        args: JSON.stringify({ command: 'npm run build' }),
        output: 'Done',
        call_id: 'c_build',
        start_ts: 1700000001000,
        end_ts: 1700000002000
      }
    ]
  };

  const mapped = transformCodexTurn(turn, 'session-js', 'turn-js-1');

  assert.equal(mapped.cvs200, 'CodexHook');
  assert.equal(mapped.cvs1, 'session-js');
  assert.equal(mapped.cvs13, 'turn-js-1');
  assert.equal(mapped.cvs4, 'Run build');
  assert.equal(mapped.cvs5, 'Build successful.');
  assert.equal(mapped.cvs9, 'gpt-4o');
  assert.equal(mapped.cvs2, 'app');
  assert.equal(mapped.cvn1, 1200);
  assert.equal(mapped.cvn2, 250);
  assert.equal(mapped.cvn4, 400);
  assert.equal(mapped.cvb1, true);
  assert.equal(mapped.cvb2, false);
  assert.equal(mapped.cvn41, 1);
  assert.ok(mapped.cvs90.includes('npm run build'));
  assert.ok(mapped.cvs199);
  // In fallback CV mode, native tool/token columns are not duplicated
  assert.equal(mapped.commands, undefined);
  assert.equal(mapped.tool_count, undefined);
});

test('installer manages config.toml lifecycle idempotently and preserves existing sections', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-js-test-'));
  const configPath = path.join(tmpDir, 'config.toml');
  const envPath = path.join(tmpDir, 'anosys-env.sh');

  // Pre-populate config with other sections
  fs.writeFileSync(configPath, '[desktop]\nfollowUpQueueMode = "steer"\n\n[plugins."browser@openai-bundled"]\nenabled = true\n', 'utf8');

  // 1. Update config
  const updated = updateCodexConfig(null, configPath);
  assert.equal(updated, true);
  assert.ok(fs.existsSync(configPath));

  const contentAfter = fs.readFileSync(configPath, 'utf8');
  assert.ok(contentAfter.includes('[desktop]'));
  assert.ok(contentAfter.includes('[plugins."browser@openai-bundled"]'));

  const data = loadToml(configPath);
  assert.equal(hasAnosysHook(data), true);
  assert.equal(data.notify[0], process.execPath);

  // 2. Idempotent check
  const updatedAgain = updateCodexConfig(null, configPath);
  assert.equal(updatedAgain, false);

  // 3. Backup
  const bk = backup(configPath);
  assert.ok(bk && fs.existsSync(bk));

  // 4. Update env
  updateCodexEnv({ apiKey: 'key-123', customPath: envPath });
  assert.ok(fs.existsSync(envPath));
  const envText = fs.readFileSync(envPath, 'utf8');
  assert.ok(envText.includes('key-123'));
  assert.ok(!envText.includes('REDACTION'));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
  }

  // 5. Remove config
  const removed = removeCodexConfig(configPath);
  assert.equal(removed, true);
  const dataAfter = loadToml(configPath);
  assert.equal(hasAnosysHook(dataAfter), false);

  // Ensure sections still exist after remove
  const contentFinal = fs.readFileSync(configPath, 'utf8');
  assert.ok(contentFinal.includes('[desktop]'));
  assert.ok(contentFinal.includes('[plugins."browser@openai-bundled"]'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('extractTurnFromRollout extracts structured events', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-test-'));
  const rolloutPath = path.join(tmpDir, 'rollout-js-session.jsonl');

  const lines = [
    { type: 'session_meta', payload: { model_provider: 'openai' } },
    { type: 'turn_context', payload: { turn_id: 'turn-js', model: 'gpt-4o', cwd: '/workspace/app', approval_policy: 'auto' } },
    { type: 'event_msg', timestamp: '2026-05-20T12:00:00Z', payload: { type: 'task_started', turn_id: 'turn-js', started_at: 1700000000 } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'test user message' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 300, output_tokens: 50, total_tokens: 350, cached_input_tokens: 100 } } } },
    { type: 'response_item', timestamp: '2026-05-20T12:00:01Z', payload: { type: 'function_call', name: 'shell', call_id: 'c_test', arguments: '{"command":"git diff"}' } },
    { type: 'response_item', timestamp: '2026-05-20T12:00:02Z', payload: { type: 'function_call_output', call_id: 'c_test', output: 'diff content' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'test assistant message' } },
    { type: 'event_msg', payload: { type: 'task_complete', completed_at: 1700000005, duration_ms: 5000 } }
  ];

  fs.writeFileSync(rolloutPath, lines.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  const turn = extractTurnFromRollout(rolloutPath, 'turn-js');
  assert.ok(turn);
  assert.equal(turn.turn_id, 'turn-js');
  assert.equal(turn.user_prompt, 'test user message');
  assert.equal(turn.assistant_output, 'test assistant message');
  assert.equal(turn.model, 'gpt-4o');
  assert.equal(turn.tokens.input_tokens, 300);
  assert.equal(turn.tokens.output_tokens, 50);
  assert.equal(turn.tokens.cached_input_tokens, 100);
  assert.equal(turn.tool_calls.length, 1);
  assert.equal(turn.tool_calls[0].tool, 'shell');
  assert.equal(turn.tool_calls[0].output, 'diff content');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('extractTurnFallback extracts fallback data', () => {
  const event = {
    'last-assistant-message': 'fallback ans',
    'input-messages': ['fallback q'],
    model: 'o3-mini'
  };
  const fb = extractTurnFallback(event, 'sess-fb', 'turn-fb');
  assert.equal(fb.turn_id, 'turn-fb');
  assert.equal(fb.user_prompt, 'fallback q');
  assert.equal(fb.assistant_output, 'fallback ans');
  assert.equal(fb.model, 'o3-mini');
});

test('cmdInstall runs non-interactively with -y and --api-key', async () => {
  const { cmdInstall } = require('../src/cli');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cli-test-'));
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;

  try {
    // Should complete cleanly without any prompts
    await cmdInstall(['install', '--api-key', 'test-api-key-12345', '-y']);
    const envFile = path.join(tmpDir, '.codex', 'anosys-env.sh');
    assert.ok(fs.existsSync(envFile));
    const envContent = fs.readFileSync(envFile, 'utf8');
    assert.ok(envContent.includes('test-api-key-12345'));
  } finally {
    process.env.HOME = origHome;
    process.env.USERPROFILE = origUserProfile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cmdInstall takes the key from $ANOSYS_API_KEY or --api-key-file and does not print it', async () => {
  const { cmdInstall } = require('../src/cli');
  const installer = require('../src/installer');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cli-key-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ANOSYS_API_KEY: process.env.ANOSYS_API_KEY, ANOSYS_HOOK_APIKEY: process.env.ANOSYS_HOOK_APIKEY };
  const origValidate = installer.validateApiKey;
  const log = console.log;
  let out = '';
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  delete process.env.ANOSYS_HOOK_APIKEY;
  saved.ANOSYS_RESOLVER_URL = process.env.ANOSYS_RESOLVER_URL;
  process.env.ANOSYS_RESOLVER_URL = 'http://127.0.0.1:9/none';
  console.log = (...a) => { out += a.join(' ') + '\n'; };
  try {
    process.env.ANOSYS_API_KEY = 'env-secret-key-9876';
    await cmdInstall(['install', '-y']);
    const envFile = path.join(tmpDir, '.codex', 'anosys-env.sh');
    assert.ok(fs.readFileSync(envFile, 'utf8').includes('env-secret-key-9876'));
    const keyFile = path.join(tmpDir, 'key.txt');
    fs.writeFileSync(keyFile, 'file-secret-key-5432\n', { mode: 0o600 });
    await cmdInstall(['install', '-y', '--api-key-file', keyFile]);
    assert.ok(fs.readFileSync(envFile, 'utf8').includes('file-secret-key-5432'));
    assert.ok(!out.includes('env-secret-key-9876'));
    assert.ok(!out.includes('file-secret-key-5432'));
  } finally {
    console.log = log;
    installer.validateApiKey = origValidate;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


// A local resolver: the key must arrive in a POST body, never in the URL.
async function withResolver(apiUrl, fn) {
  const http = require('http');
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, ua: req.headers['user-agent'], body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ apiUrl }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const saved = process.env.ANOSYS_RESOLVER_URL;
  process.env.ANOSYS_RESOLVER_URL = `http://127.0.0.1:${server.address().port}/api/resolveapikeys`;
  try {
    return await fn(seen);
  } finally {
    if (saved === undefined) delete process.env.ANOSYS_RESOLVER_URL; else process.env.ANOSYS_RESOLVER_URL = saved;
    await new Promise((r) => server.close(r));
  }
}

test('cmdInstall without a key keeps the installed key', async () => {
  const { cmdInstall } = require('../src/cli');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cli-keep-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ANOSYS_API_KEY: process.env.ANOSYS_API_KEY,
    ANOSYS_HOOK_APIKEY: process.env.ANOSYS_HOOK_APIKEY, ANOSYS_RESOLVER_URL: process.env.ANOSYS_RESOLVER_URL, CODEX_HOME: process.env.CODEX_HOME };
  const log = console.log;
  let out = '';
  Object.assign(process.env, { HOME: tmpDir, USERPROFILE: tmpDir, ANOSYS_RESOLVER_URL: 'http://127.0.0.1:9/none' });
  for (const k of ['ANOSYS_API_KEY', 'ANOSYS_HOOK_APIKEY', 'CODEX_HOME']) delete process.env[k];
  console.log = (...a) => { out += a.join(' ') + '\n'; };
  try {
    await cmdInstall(['install', '--api-key', 'hook-key-1234', '-y']);
    await cmdInstall(['install', '-y']);
    const envFile = path.join(tmpDir, '.codex', 'anosys-env.sh');
    assert.ok(fs.readFileSync(envFile, 'utf8').includes('ANOSYS_HOOK_APIKEY="hook-key-1234"'));
    assert.match(out, /kept the existing key/);
  } finally {
    console.log = log;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cmdInstall fails fast on a flag without its value', async () => {
  const { cmdInstall } = require('../src/cli');
  const err = console.error;
  let out = '';
  console.error = (...a) => { out += a.join(' '); };
  const savedCode = process.exitCode;
  try {
    await cmdInstall(['install', '-y', '--api-key']);
    assert.equal(process.exitCode, 2);
    assert.match(out, /argument --api-key: expected one argument/);
  } finally {
    console.error = err;
    process.exitCode = savedCode;
  }
});

test('cmdInstall does not save a wrong-type key from $ANOSYS_API_KEY', async () => {
  const { cmdInstall } = require('../src/cli');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cli-guard-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ANOSYS_API_KEY: process.env.ANOSYS_API_KEY,
    ANOSYS_HOOK_APIKEY: process.env.ANOSYS_HOOK_APIKEY, ANOSYS_RESOLVER_URL: process.env.ANOSYS_RESOLVER_URL, CODEX_HOME: process.env.CODEX_HOME };
  const warn = console.warn;
  const log = console.log;
  let out = '';
  console.warn = (...a) => { out += a.join(' ') + '\n'; };
  console.log = () => {};
  try {
    await withResolver('https://api.anosys.ai/ingestion/1/g/2', async () => {
      Object.assign(process.env, { HOME: tmpDir, USERPROFILE: tmpDir, ANOSYS_API_KEY: 'app-sdk-key-1234' });
      delete process.env.ANOSYS_HOOK_APIKEY;
      delete process.env.CODEX_HOME;
      await cmdInstall(['install', '-y']);
    });
    const envFile = path.join(tmpDir, '.codex', 'anosys-env.sh');
    assert.ok(!fs.readFileSync(envFile, 'utf8').includes('app-sdk-key-1234'));
    assert.match(out, /NOT saved/);
  } finally {
    console.warn = warn;
    console.log = log;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateApiKey returns true for CC pixel and false for non-CC pixel', async () => {
  const { validateApiKey } = require('../src/installer');
  await withResolver('https://api.anosys.ai/ingestion/1/cc/2', async (seen) => {
    assert.equal(await validateApiKey('valid-cc', 'cc'), true);
    assert.equal(await validateApiKey('valid-cc', 'codex'), true);
    assert.equal(await validateApiKey('valid-cc', 'otel'), false);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].ua, 'anosys-codex-installer');
    assert.ok(!seen[0].url.includes('?'));
  });
  await withResolver('https://api.anosys.ai/ingestion/1/t/2', async () => {
    assert.equal(await validateApiKey('t-key', 'cc'), false);
    assert.equal(await validateApiKey('t-key', 'otel'), true);
  });
});


test('previous notify is not run again when it wraps us (Codex Computer Use re-wrap)', () => {
  const { callPreviousNotify } = require('../src/hookRunner');
  const inst = require('../src/installer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-wrap-'));
  const marker = path.join(dir, 'calls.txt');
  const fake = path.join(dir, 'fake.sh');
  fs.writeFileSync(fake, `#!/bin/sh\necho called >> ${marker}\n`, { mode: 0o755 });
  const cu = [fake, 'turn-ended'];
  const ours = inst.hookCommand();
  const chained = [...ours, inst.PREVIOUS_NOTIFY_FLAG, JSON.stringify(cu)];
  const prevHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  try {
    const toml = (n) => `notify = [${n.map((x) => JSON.stringify(x)).join(', ')}]\n`;
    fs.writeFileSync(path.join(dir, 'config.toml'), toml([...cu, inst.PREVIOUS_NOTIFY_FLAG, JSON.stringify(chained)]));
    callPreviousNotify(cu, '{}');
    assert.equal(fs.existsSync(marker), false);
    fs.writeFileSync(path.join(dir, 'config.toml'), toml(chained));
    callPreviousNotify(cu, '{}');
    assert.equal((fs.readFileSync(marker, 'utf8').match(/called/g) || []).length, 1);
    assert.deepEqual(inst.notifyWithoutOurs([...cu, inst.PREVIOUS_NOTIFY_FLAG, JSON.stringify(chained)]), cu);
  } finally {
    if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
  }
});
