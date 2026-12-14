// A small app for xray.test.mjs, run in its own process: xRay is set up once per process.
// Prints one JSON line: what the app returned and every record the local ingestion server got.
const http = require('node:http');

const records = [];
const uploads = [];
const calls = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; }).on('end', () => {
    if (req.url.startsWith('/v1/')) { // a model provider: answers with token counts only
      res.setHeader('content-type', 'application/json');
      const answer = req.url.includes('embed') ? { model: 'embed-1', usage: { total_tokens: 42 }, data: [{ embedding: [0.1] }] }
        : { model: 'chat-1-0301', usage: { prompt_tokens: 10, completion_tokens: 5 }, choices: [{ finish_reason: 'stop', message: { content: 'secret answer' } }] };
      return res.end(JSON.stringify(answer));
    }
    if (req.method === 'POST') { uploads.push(req.headers); records.push(...[].concat(JSON.parse(body))); } else calls.push(req.headers);
    res.setHeader('connection', 'close');
    if (req.url.includes('busy')) res.statusCode = 429;
    if (process.env.SLOW_INGEST && req.method === 'POST') return setTimeout(() => res.end('ok'), Number(process.env.SLOW_INGEST));
    res.end('ok');
  });
});

const load = (name) => { try { return require(name); } catch { return null; } };
const SESSION = '093a21d9-f8cc-4ad9-a7c2-36671127136d';

const scenarios = {
  async express({ xray, base }, name) {
    const express = load(name);
    if (!express) return 'skip';
    const app = express();
    app.use(xray.middleware());
    const pay = xray.step('data.orders.load', async (id) => {
      await fetch(`${base}/x?token=secret`);
      await new Promise((done) => { http.get(`${base}/y?token=secret`, (r) => r.resume().on('end', done)); });
      xray.decision('fn.orders.check', 'approved');
      return { id };
    });
    const orders = express.Router();
    orders.post('/:orderId/pay', async (req, res) => res.json(await pay(req.params.orderId)));
    orders.get('/boom', () => { throw new TypeError('secret message'); });
    const items = express.Router({ mergeParams: true });
    items.get('/items/:item', (req, res) => { res.write('a'); setTimeout(() => res.end('b'), 10); });
    orders.use('/:orderId/sub', items);
    app.use('/orders', orders);
    const tenant = express();
    tenant.get('/thing/:id', (req, res) => res.end('thing'));
    app.use('/t/:tenant', tenant);
    app.use(/^\/r\/\d+/, express.Router().get('/x', (req, res) => res.end('x')));
    app.use((error, req, res, next) => { res.status(500).end(error.name); });
    const listening = await new Promise((done) => { const s = app.listen(0, () => done(s)); });
    const answers = [];
    for (const [method, url] of [['POST', '/orders/42secret/pay'], ['GET', '/orders/boom?q=secret'], ['GET', '/orders/77secret/sub/items/3'],
      ['GET', '/t/acmesecret/thing/5'], ['GET', '/r/123/x'], ['GET', '/nope/secret']]) {
      const res = await fetch(`http://127.0.0.1:${listening.address().port}${url}`, { method, headers: { baggage: `anosys.app_session=${SESSION}` } });
      const text = await res.text();
      answers.push([res.status, res.status === 404 ? '' : text]);
    }
    listening.close();
    listening.closeAllConnections();
    return answers;
  },

  async traced({ xray }) { // a request from a caller that passes its trace on, and one that does not
    const express = load('express');
    const app = express();
    app.use(xray.middleware());
    app.get('/hello', (req, res) => res.end('ok'));
    const listening = await new Promise((done) => { const s = app.listen(0, () => done(s)); });
    // a plain socket: no client instrumentation of this process adds headers of its own
    const get = (extra) => new Promise((done) => {
      let text = '';
      require('node:net').connect(listening.address().port, '127.0.0.1', function send() {
        this.end(`GET /hello HTTP/1.1\r\nHost: x\r\n${extra}Connection: close\r\n\r\n`);
      }).on('data', (d) => { text += d; }).on('close', () => done(text.split('\r\n\r\n').pop()));
    });
    const answers = [await get('traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\r\n'), await get('')];
    listening.close();
    listening.closeAllConnections();
    return answers;
  },

  async handoff({ xray }) { xray.step('fn.jobs.queue', () => xray.handoff('job1'))(); return null; },

  async outside({ xray, base }) { // client calls with no request or step around them, uploads included
    await fetch(`${base}/poll`);
    xray.decision('fn.a.b', 'yes');
    await xray.flush();
    return null;
  },

  async headers({ xray, base }) { // what outgoing calls carry during a request with a web session
    const { withSession } = require('../src/index.js');
    await withSession(SESSION, () => xray.step('fn.a.b', async () => {
      await fetch(`${base}/x`);
      await new Promise((done) => { http.get(`${base}/y`, (r) => r.resume().on('end', done)); });
    })());
    return null;
  },

  async model({ xray, base }) { // HTTP calls inside an AI call and inside a tool
    const tracer = require('@opentelemetry/api').trace.getTracer('some-ai-library');
    const within = (attributes, fn) => tracer.startActiveSpan('ai', { attributes }, async (span) => { await fn(); span.end(); });
    await xray.step('agent.a.b', async () => {
      await within({ 'gen_ai.operation.name': 'chat' }, async () => {
        await fetch(`${base}/busy`);
        await fetch(`${base}/ok`);
        await new Promise((done) => { http.get(`${base}/ok`, (r) => r.resume().on('end', done)); });
        await new Promise((done) => { http.get('http://127.0.0.1:9/').on('error', done); });
      });
      await within({ 'gen_ai.operation.name': 'execute_tool' }, () => fetch(`${base}/weather`));
    })();
    return null;
  },

  async toggle({ xray }, file, name, scope, ...values) { // the off switch, for xRay and one provider logger
    const { trace } = require('@opentelemetry/api');
    const { flushAppRecords } = require('../src/index.js');
    const logger = new (await import(file))[name]();
    await (logger.ready ?? logger._ready);
    const active = trace.getTracerProvider().getDelegate().constructor.name;
    // these two loggers have a provider of their own
    const own = /anthropic|claude/.test(file) && (await import('../../anthropic/src/index.js')).getTracerProvider();
    for (const value of values) {
      process.env.ANOSYS_ENABLED = value;
      xray.decision(`fn.a.${value}`, 'yes');
      if (logger.onSpanEnd) logger.onSpanEnd({ name: `ai ${value}` });
      else (own || trace).getTracer(scope).startSpan(`ai ${value}`, { attributes: { 'gen_ai.operation.name': 'chat' } }).end();
      await xray.flush();
      await new Promise((done) => { setTimeout(done, 50); });
      await flushAppRecords();
    }
    return active;
  },

  async aicalls({ xray, base }) { // model calls over plain fetch, from inside a step and outside any
    const call = (path, model) => fetch(`${base}${path}?key=secret`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: ['secret text'] }) }).then((r) => r.json());
    const run = xray.step('fn.search.embed', async () => [await call('/v1/embeddings', 'embed-1'), await call('/v1/chat/completions', 'chat-1')]);
    const answers = await run();
    await call('/v1/embeddings', 'outside');
    await new Promise((done) => { setTimeout(done, 50); });
    return answers.map((a) => a.model);
  },

  async flood({ xray }) { // many steps at once while ingestion answers slowly: nothing may be lost
    const leaf = xray.step('fn.flood.leaf', async () => {});
    const query = xray.step('fn.flood.query', async () => { for (let i = 0; i < 24; i++) await leaf(); });
    let made = 0;
    for (let round = 0; round < 20; round++) {
      await Promise.all(Array.from({ length: 12 }, () => { made += 25; return query(); }));
      await new Promise((done) => { setTimeout(done, 100); });
    }
    await xray.flush(20000);
    const got = records.filter((r) => String(r.otel_name).startsWith('fn.flood')).length;
    records.length = 0; // a short line to print
    return { made, got };
  },

  async exit({ xray }) { xray.decision('fn.a.b', 'yes'); return null; }, // nothing flushed by hand
  async hardexit({ xray }) { // process.exit() in the middle of a step, as CLIs do on failure
    process.on('exit', () => console.log(JSON.stringify({ result: 'exited' })));
    xray.step('api.cli.job', () => { xray.step('fn.a.part', () => 1)(); process.exit(3); })();
  },
  async spooled() { return null; }, // a later start of the same app

  async logger({ xray, base }) { // another AnoSys span under a span that nobody sends
    const { trace } = require('@opentelemetry/api');
    const { prepareAppRecord } = require('../src/index.js');
    return trace.getTracer('someone-else').startActiveSpan('outer', (outer) => {
      const parent = outer.spanContext().spanId;
      xray.step('fn.a.inner', () => {})();
      const record = prepareAppRecord({ otel_name: 'llm', otel_parent_span_id: `0x${parent}` }, 'full');
      outer.end();
      return record.otel_parent_span_id ?? null;
    });
  },
};

server.listen(0, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  if (process.env.NO_KEY) delete process.env.ANOSYS_API_URL; else process.env.ANOSYS_API_URL = `${base}/ingest`;
  if (process.env.OWN_PROVIDER) {
    const { NodeTracerProvider } = require('@opentelemetry/sdk-trace-node');
    new NodeTracerProvider().register();
  }
  if (process.env.OWN_HTTP) {
    const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
    new HttpInstrumentation({ disableIncomingRequestInstrumentation: true }).enable();
    require('node:http');
  }
  if (process.env.LOGGER === 'before') await import('../../anthropic/src/index.js').then((m) => new m.AnosysAnthropicLogger());
  const { xray } = require('../src/index.js');
  const options = { appId: 'app-1', service: 'shop', env: 'production', sharing: process.env.SHARING, propagate: { true: true, false: false }[process.env.ASKED] };
  const on = [xray.init(options), xray.init(options)];
  if (process.env.LOGGER === 'after') await import('../../anthropic/src/index.js').then((m) => new m.AnosysAnthropicLogger());
  const [scenario, ...args] = process.argv.slice(2);
  const result = await scenarios[scenario]({ xray, base }, ...args);
  const print = () => console.log(JSON.stringify({ on, result, records, uploads, calls }));
  if (scenario === 'exit') {
    server.unref();
    process.on('exit', print);
    return;
  }
  await xray.flush();
  print();
  process.exit(0);
});
