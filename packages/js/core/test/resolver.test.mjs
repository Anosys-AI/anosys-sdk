import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { fetchApiKeyInfo, resolveApiKey, validateApiKeyType } = require('../src/config.js');

// The key goes in a POST body; a console without the POST (404/405) gets the old GET once.
// Same cases as Python tests/test_resolver.py.

async function withResolver(handler, fn) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body };
      seen.push(entry);
      const [status, payload] = handler(entry);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(payload === undefined ? '' : JSON.stringify(payload));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const saved = { url: process.env.ANOSYS_RESOLVER_URL, api: process.env.ANOSYS_API_URL };
  process.env.ANOSYS_RESOLVER_URL = `http://127.0.0.1:${server.address().port}/api/resolveapikeys`;
  delete process.env.ANOSYS_API_URL;
  try {
    return await fn(seen);
  } finally {
    if (saved.url === undefined) delete process.env.ANOSYS_RESOLVER_URL; else process.env.ANOSYS_RESOLVER_URL = saved.url;
    if (saved.api !== undefined) process.env.ANOSYS_API_URL = saved.api;
    await new Promise((r) => server.close(r));
  }
}

test('POSTs the key as JSON, not in the URL', async () => {
  await withResolver(() => [200, { apiUrl: 'https://api.anosys.ai/ingestion/1/cc/2' }], async (seen) => {
    const info = await fetchApiKeyInfo('secret-key-123', { userAgent: 'anosys-test' });
    assert.equal(info.apiUrl, 'https://api.anosys.ai/ingestion/1/cc/2');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].url, '/api/resolveapikeys');
    assert.equal(seen[0].headers['content-type'], 'application/json');
    assert.equal(seen[0].headers['user-agent'], 'anosys-test');
    assert.deepEqual(JSON.parse(seen[0].body), { apikey: 'secret-key-123', type: 'anosys' });
  });
});

for (const status of [404, 405]) {
  test(`falls back to GET once on ${status}`, async () => {
    await withResolver(({ method }) => (method === 'POST' ? [status] : [200, { apiUrl: 'https://x/t/1' }]), async (seen) => {
      assert.equal((await fetchApiKeyInfo('k-1')).apiUrl, 'https://x/t/1');
      assert.deepEqual(seen.map((s) => s.method), ['POST', 'GET']);
      assert.equal(seen[1].url, '/api/resolveapikeys?apikey=k-1');
    });
  });
}

test('other errors do not fall back and never carry the key', async () => {
  await withResolver(() => [500], async (seen) => {
    await assert.rejects(fetchApiKeyInfo('secret-key-123'), (e) => e.message === 'HTTP 500' && !e.message.includes('secret'));
    assert.equal(seen.length, 1);
  });
  await withResolver(({ method }) => (method === 'POST' ? [405] : [403]), async (seen) => {
    await assert.rejects(fetchApiKeyInfo('k'), /HTTP 403/);
    assert.equal(seen.length, 2);
  });
});

test('validateApiKeyType and resolveApiKey use the POST', async () => {
  await withResolver(() => [200, { apiUrl: 'https://api.anosys.ai/ingestion/1/cc/2' }], async (seen) => {
    assert.equal(await validateApiKeyType('k', 'claudecode'), true);
    assert.equal(await validateApiKeyType('k', 'antigravity'), true);
    assert.equal(await validateApiKeyType('k', 'otel'), false);
    assert.equal(await resolveApiKey('k'), 'https://api.anosys.ai/ingestion/1/cc/2');
    assert.ok(seen.every((s) => s.method === 'POST' && !s.url.includes('?')));
  });
  await withResolver(() => [200, { apiUrl: 'https://api.anosys.ai/ingestion/1/t/2' }], async () => {
    assert.equal(await validateApiKeyType('k', 't'), true);
    assert.equal(await validateApiKeyType('k', 'cc'), false);
  });
  assert.equal(await validateApiKeyType('', 'cc'), false);
  process.env.ANOSYS_RESOLVER_URL = 'http://127.0.0.1:9/none';
  try {
    assert.equal(await validateApiKeyType('k', 'cc'), false);
  } finally { delete process.env.ANOSYS_RESOLVER_URL; }
});

test('checkApiKeyType tells a wrong key type from an unreachable console', async () => {
  const { checkApiKeyType } = require('../src/config.js');
  await withResolver(() => [200, { apiUrl: 'https://api.anosys.ai/ingestion/1/cc/2' }], async () => {
    assert.equal(await checkApiKeyType('k', 'cc'), 'ok');
    assert.equal(await checkApiKeyType('k', 'otel'), 'wrong-type');
  });
  await withResolver(() => [200, { apiUrl: 'https://www.anosys.ai' }], async () => {
    assert.equal(await checkApiKeyType('k', 'cc'), 'wrong-type');
  });
  await withResolver(() => [500], async () => {
    assert.equal(await checkApiKeyType('k', 'cc'), 'unknown');
  });
  process.env.ANOSYS_RESOLVER_URL = 'http://127.0.0.1:9/none';
  try {
    assert.equal(await checkApiKeyType('k', 'cc'), 'unknown');
  } finally { delete process.env.ANOSYS_RESOLVER_URL; }
});

test('vetEnvApiKey drops a wrong-type env key and keeps an unchecked one', async () => {
  const { vetEnvApiKey, isEnvKeySource } = require('../src/hookCli.js');
  const quiet = { log: () => {}, warn: () => {} };
  assert.equal(isEnvKeySource('$ANOSYS_API_KEY'), true);
  assert.equal(isEnvKeySource('--api-key'), false);
  assert.equal(isEnvKeySource('--api-key-file /k'), false);
  assert.deepEqual(await vetEnvApiKey({ key: 'k1', source: '$ANOSYS_API_KEY', check: async () => 'ok', ...quiet }), { key: 'k1', checked: true });
  let warned = '';
  assert.deepEqual(await vetEnvApiKey({ key: 'app-sdk-key-1234', source: '$ANOSYS_API_KEY', check: async () => 'wrong-type', log: () => {}, warn: (m) => { warned += m; } }), { key: '', checked: false });
  assert.match(warned, /NOT saved/);
  assert.ok(!warned.includes('app-sdk-key-1234'));
  warned = '';
  assert.deepEqual(await vetEnvApiKey({ key: 'k3', source: '$ANOSYS_API_KEY', check: async () => 'unknown', log: () => {}, warn: (m) => { warned += m; } }), { key: 'k3', checked: true });
  assert.match(warned, /Could not check/);
});
