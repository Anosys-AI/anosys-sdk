// xRay: live tracing, the app map and the command line. Everything is sent to a local server.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { xray } from '../src/index.js';
import * as names from '../src/xray/names.js';
import * as appMap from '../src/xray/appMap.js';
import { finalizeAppRecord } from '../src/capture.js';

const here = path.dirname(fileURLToPath(import.meta.url));
process.env.ANOSYS_SPOOL_DIR = path.join(os.tmpdir(), 'anosys-test-spool'); // never the user's home
const require = createRequire(import.meta.url);
const CASES = JSON.parse(fs.readFileSync(path.resolve(here, '../../../fixtures/xray_cases.json')));
const SESSION = '093a21d9-f8cc-4ad9-a7c2-36671127136d';
const installed = (name) => { try { require.resolve(name); return true; } catch { return false; } };
const OTEL = installed('@opentelemetry/sdk-trace-node');
const CLIENTS = installed('@opentelemetry/instrumentation-http') && installed('@opentelemetry/instrumentation-undici');
const attributes = (record) => JSON.parse(record.cvs18);

function run(file, args, env = {}, cwd = here) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^ANOSYS_|^NODE_TEST/.test(k)));
  return new Promise((resolve) => {
    execFile(process.execPath, [path.resolve(here, file), ...args], {
      cwd,
      env: { ...clean, ANOSYS_RESOLVER_URL: 'http://127.0.0.1:9/none', ANOSYS_CONSENT_FILE: path.join(os.tmpdir(), 'anosys-none.json'), ANOSYS_SPOOL_DIR: path.join(os.tmpdir(), 'anosys-test-spool'), ...env },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

async function app(scenario, args = [], env = {}) {
  const { stdout, stderr } = await run('xray.app.cjs', [scenario, ...args], env);
  assert.ok(stdout.trim(), stderr);
  return { ...JSON.parse(stdout.trim().split('\n').pop()), stderr };
}

describe('xray shared cases', () => {
  it('route ids, masks, outcomes and ids match Python', () => {
    for (const c of CASES.routes) assert.equal(names.routeId(c.method, c.template), c.expected);
    for (const c of CASES.masks) assert.equal(names.mask(c.id, c.key, c.workflow), c.expected);
    for (const c of CASES.outcomes) assert.equal(names.outcomeLabel(c.value), c.expected, JSON.stringify(c.value));
    for (const c of CASES.ids) assert.equal(names.cleanId(c.value), c.expected);
  });

  it('background work can be declared with the spawns_async edge', () => {
    assert.equal(names.stepAttributes('fn.index.embed', { edge: 'spawns_async' })['anosys.edge_type'], 'spawns_async');
    assert.equal(names.stepAttributes('fn.index.embed', { edge: 'later' })['anosys.edge_type'], 'invokes');
  });

  for (const [sharing, expected] of Object.entries(CASES.map.rows)) {
    it(`map rows (${sharing}) carry what the console reads`, () => {
      const rows = appMap.records(appMap.validate({ ...CASES.map.file, sharing }), 'run-1');
      const spans = rows.map((r) => r.otel_span_id);
      assert.equal(new Set(spans).size, rows.length);
      assert.equal(rows.length, expected.length);
      rows.forEach((row, i) => {
        const a = attributes(row);
        for (const [key, value] of Object.entries(expected[i].attributes)) assert.equal(a[key], value);
        assert.equal(row.otel_parent_span_id ? spans.indexOf(row.otel_parent_span_id) : null, expected[i].parent);
        assert.deepEqual(
          [a['anosys.mode'], a['anosys.app_id'], a['anosys.discovery_run_id'], a['anosys.discovery_seq']],
          ['discovery', 'app-1', 'run-1', i + 1],
        );
        assert.notEqual(row.otel_span_id, row.otel_trace_id);
        assert.equal('anosys.code_ref' in a, 'anosys.code_ref' in expected[i].attributes);
      });
      if (sharing === 'masked') assert.doesNotMatch(JSON.stringify(rows), /orders|checkout|cart/);
    });
  }

  for (const sharing of ['full', 'structure', 'masked']) {
    it(`map parallel groups and match keys (${sharing})`, () => {
      const c = CASES.map_groups;
      const rows = appMap.records(appMap.validate({ ...c.file, sharing }), 'run-1');
      const keys = ['anosys.parallel_group', 'anosys.match_keys'];
      assert.deepEqual(rows.map((r) => Object.fromEntries(Object.entries(attributes(r)).filter(([k]) => keys.includes(k)))), c.attributes[sharing]);
    });

    it(`map rows keep what the console reads at metadata (${sharing})`, () => {
      // ANOSYS_COLLECTION_LEVEL=metadata drops cvs18: the map's fields stay in cvs197
      for (const file of [CASES.map.file, CASES.map_groups.file]) {
        for (const row of appMap.records(appMap.validate({ ...file, sharing }), 'run-1')) {
          const sent = finalizeAppRecord(row, 'metadata');
          assert.equal(sent.cvs18, undefined);
          const kept = JSON.parse(sent.cvs197);
          for (const [key, value] of Object.entries(attributes(row))) {
            if (['anosys.sharing_mode', 'anosys.instrumentation_level'].includes(key)) continue;
            assert.equal(kept[key], String(value), `${sharing} ${key}`);
          }
        }
      }
    });
  }

  it('handoff tokens match the shared vectors', () => {
    const { keyedToken } = require('../src/xray/notes.js');
    for (const c of CASES.handoff_tokens) assert.equal(keyedToken(c.app_id, c.id), c.token, JSON.stringify(c));
  });

  it('handoff and result hashes are keyed with ANOSYS_MASK_KEY when it is set', () => {
    const { handoffToken, keyedToken } = require('../src/xray/notes.js');
    const before = process.env.ANOSYS_MASK_KEY;
    try {
      process.env.ANOSYS_MASK_KEY = ' a-secret ';
      assert.equal(handoffToken('job1', { resource: { attributes: { 'anosys.app_id': 'APP123' } } }), keyedToken('a-secret', 'job1'));
      assert.notEqual(keyedToken('a-secret', 'job1'), keyedToken('APP123', 'job1'));
    } finally {
      if (before === undefined) delete process.env.ANOSYS_MASK_KEY; else process.env.ANOSYS_MASK_KEY = before;
    }
  });

  it('a map can link to another service\'s step', () => {
    const c = CASES.cross_service_map;
    const app = appMap.validate(c.file);
    assert.deepEqual(app.notes, c.notes);
    const rows = appMap.records(app, 'run-1');
    const spans = rows.map((r) => r.otel_span_id);
    assert.equal(rows.length, c.rows.length);
    rows.forEach((row, i) => {
      const a = attributes(row);
      for (const [key, value] of Object.entries(c.rows[i].attributes)) assert.equal(a[key], value, key);
      assert.equal(row.otel_parent_span_id ? spans.indexOf(row.otel_parent_span_id) : null, c.rows[i].parent);
    });
    const masked = appMap.validate({ ...c.file, sharing: 'masked' });
    const ids = Object.values(appMap.aliases(masked)).map((v) => v.id);
    for (const id of ['api.billing.post_charge', 'fn.mailer.send_receipt']) assert.ok(ids.includes(id), id);
    assert.doesNotMatch(JSON.stringify(appMap.records(masked)), /billing/);
  });

  it('keeps where the service runs, never its addresses', () => {
    const { XrayExporter, TRACER_NAME } = require('../src/xray/export.js');
    const resource = {
      'service.name': 's', 'cloud.provider': 'gcp', 'cloud.region': 'europe-west1', 'k8s.pod.name': 'web-1', 'k8s.namespace.name': 'shop',
      'faas.name': 'fn', 'host.name': 'web-1', 'host.id': 'i-1', 'host.arch': 'arm64', 'host.type': 'n2',
      'host.ip': '10.0.0.1', 'host.mac': 'aa:bb', 'process.command_line': 'secret', 'os.type': 'linux', 'host.name.extra': 'x',
    };
    const span = {
      instrumentationScope: { name: TRACER_NAME }, attributes: {}, name: 'fn.a.b', kind: 0, resource: { attributes: resource },
      spanContext: () => ({ traceId: '1'.repeat(32), spanId: '2'.repeat(16) }), startTime: [1, 0], endTime: [2, 0], status: { code: 1 },
    };
    const kept = JSON.parse(new XrayExporter({ 'anosys.app_id': 'a' })._record(span, 'full').otel_resource);
    for (const key of ['cloud.provider', 'cloud.region', 'k8s.pod.name', 'k8s.namespace.name', 'faas.name', 'host.name', 'host.id', 'host.arch', 'host.type', 'service.name']) {
      assert.equal(kept[key], resource[key], key);
    }
    for (const key of ['host.ip', 'host.mac', 'process.command_line', 'os.type', 'host.name.extra']) assert.equal(kept[key], undefined, key);
  });

  it('masked sharing keeps only coarse facts of where the service runs', () => {
    const { XrayExporter, TRACER_NAME } = require('../src/xray/export.js');
    const resource = {
      'service.name': 's', 'cloud.provider': 'aws', 'cloud.platform': 'aws_eks', 'cloud.region': 'eu-west-1', 'cloud.account.id': '123456789012',
      'cloud.resource_id': 'arn:aws:lambda:eu-west-1:123456789012:function:shop', 'k8s.pod.name': 'web-1', 'k8s.namespace.name': 'shop',
      'k8s.cluster.name': 'prod', 'faas.name': 'shop', 'host.name': 'web-1', 'host.id': 'i-1', 'host.arch': 'arm64', 'host.type': 'm7g',
    };
    const span = {
      instrumentationScope: { name: TRACER_NAME }, attributes: {}, name: 'fn.a.b', kind: 0, resource: { attributes: resource },
      spanContext: () => ({ traceId: '1'.repeat(32), spanId: '2'.repeat(16) }), startTime: [1, 0], endTime: [2, 0], status: { code: 1 },
    };
    const kept = JSON.parse(new XrayExporter({ 'anosys.app_id': 'a', 'anosys.sharing_mode': 'masked' })._record(span, 'full').otel_resource);
    const infra = Object.keys(kept).filter((k) => /^(cloud|k8s|faas|host)\./.test(k)).sort();
    assert.deepEqual(infra, ['cloud.platform', 'cloud.provider', 'cloud.region', 'host.arch', 'host.type']);
    assert.equal(kept['service.name'], 's');
  });

  it('says what is wrong with a map', () => {
    for (const c of CASES.bad_maps) {
      assert.throws(() => appMap.validate(c.file), (e) => { assert.deepEqual(e.problems, c.problems); return true; }, c.why);
    }
  });
});

describe('xray.step keeps functions as they are', () => {
  before(() => {
    process.env.ANOSYS_DRY_RUN = 'true'; // real spans, nothing sent
    if (OTEL) assert.equal(xray.init({ appId: 'a', service: 's' }), true);
    delete process.env.ANOSYS_DRY_RUN;
    process.env.ANOSYS_API_URL = 'http://127.0.0.1:9/none';
  });

  it('sync and async results, errors, this, name and length', async () => {
    const error = new Error('x');
    const add = xray.step('fn.a.add', function add(a, b) { return this.base + a + b; });
    assert.equal(add.name, 'add');
    assert.equal(add.length, 2);
    assert.equal(add.call({ base: 1 }, 2, 3), 6);
    assert.throws(() => xray.step('fn.a.b', () => { throw error; })(), (e) => e === error);
    assert.equal(await xray.step('fn.a.b', async () => 5)(), 5);
    await assert.rejects(xray.step('fn.a.b', async () => { throw error; })(), (e) => e === error);
    class Thing { constructor(v) { this.v = v; } }
    const Wrapped = xray.step('fn.a.thing', Thing);
    assert.ok(new Wrapped(1) instanceof Thing);
    assert.equal(xray.step('fn.a.b', 'not a function'), 'not a function');
    assert.equal(xray.step('fn.a.b', () => 1, null)(), 1);
  });

  it('leaves promise subclasses and lazy thenables alone', () => {
    class Query extends Promise {}
    const query = Query.resolve(1);
    const lazy = { runs: 0, then(ok) { this.runs += 1; ok(1); } };
    assert.equal(xray.step('data.a.b', () => query)(), query);
    assert.equal(xray.step('data.a.b', () => lazy)(), lazy);
    assert.equal(lazy.runs, 0);
  });

  it('generators: values, return, throw, early exit', async () => {
    let closed = 0;
    const gen = xray.step('fn.a.gen', function* gen(n) {
      try { for (let i = 0; i < n; i++) { const got = yield i; if (got) yield got; } return 'end'; } finally { closed += 1; }
    });
    assert.deepEqual([...gen(3)], [0, 1, 2]);
    const g = gen(2);
    assert.deepEqual([g.next(), g.next('sent'), g.return('r')], [{ value: 0, done: false }, { value: 'sent', done: false }, { value: 'r', done: true }]);
    const boom = new Error('x');
    const t = gen(2);
    t.next();
    assert.throws(() => t.throw(boom), (e) => e === boom);
    assert.equal(closed, 3);
    const stream = xray.step('agent.a.stream', async function* stream() { try { yield 'a'; yield 'b'; } finally { closed += 1; } });
    const seen = [];
    for await (const part of stream()) { seen.push(part); if (part === 'b') break; }
    assert.deepEqual(seen, ['a', 'b']);
    assert.equal(closed, 4);
  });

  it('puts the context back', { skip: !OTEL }, async () => {
    const { trace } = require('@opentelemetry/api');
    const inside = [];
    const gen = xray.step('fn.a.gen', function* gen() { inside.push(trace.getActiveSpan()); yield 1; inside.push(trace.getActiveSpan()); });
    for (const _ of gen()) assert.equal(trace.getActiveSpan(), undefined);
    await xray.step('fn.a.b', async () => { await null; inside.push(trace.getActiveSpan()); })();
    assert.equal(trace.getActiveSpan(), undefined);
    assert.equal(inside.length, 3);
    assert.ok(inside.every(Boolean));
    assert.equal(inside[0], inside[1]);
  });

  it('caught errors, sizes, loops and the thread', { skip: !OTEL }, () => {
    const { trace } = require('@opentelemetry/api');
    let span;
    const fetch = xray.step('fn.a.fetch', (rows) => {
      span = trace.getActiveSpan();
      try { throw new TypeError('secret'); } catch (e) { xray.caught(e); }
      xray.caught(RangeError);
      xray.caught('not an error');
      xray.measure({ size: rows.length, iterations: 2 });
      xray.measure({ size: -1, iterations: true });
      return [...xray.loop(rows), ...xray.loop(new Set(rows).values())];
    });
    assert.deepEqual(fetch([1, 2, 3]), [1, 2, 3, 1, 2, 3]);
    const a = span.attributes;
    assert.deepEqual([a['anosys.swallowed_count'], a['anosys.swallowed_type']], [3, 'RangeError']);
    assert.deepEqual([a['anosys.size'], a['anosys.iterations'], a['thread.id']], [3, 8, 0]);
    assert.equal(span.status.code, 1);
    assert.doesNotMatch(JSON.stringify(a), /secret/);
  });

  it('a step whose result says it failed ends as failed, with a class name only', { skip: !OTEL }, async () => {
    const { trace } = require('@opentelemetry/api');
    const spans = [];
    const run = (id, value) => xray.step(id, () => { spans.push(trace.getActiveSpan()); return value; })();
    run('fn.a.lint', { phase: 'lint', status: 'fail', error: { class: 'InternalError', message: 'secret path' } });
    await xray.step('fn.a.async', async () => { spans.push(trace.getActiveSpan()); return { ok: false, code: 'not_found' }; })();
    run('fn.a.ok', { status: 'ok', ok: true });
    run('fn.a.partial', { status: 'partial' });
    run('fn.a.response', Object.assign(Object.create({ kind: 'Response' }), { ok: false }));
    run('fn.a.list', [{ ok: false }]);
    const [lint, asyncFail, ok, partial, response, list] = spans;
    assert.deepEqual([lint.status.code, lint.attributes['error.type'], lint.attributes['anosys.reported_failure']], [2, 'InternalError', true]);
    assert.deepEqual([asyncFail.status.code, asyncFail.attributes['error.type']], [2, 'not_found']);
    for (const s of [ok, partial, response, list]) assert.equal(s.status.code, 1);
    assert.doesNotMatch(JSON.stringify(lint.attributes), /secret/);
    assert.equal(names.reportedFailure({ success: false, error: { code: 'has spaces' } })['error.type'], 'ReportedFailure');
    assert.equal(names.reportedFailure(null), null);
  });

  it('handoff and pickup keep only a keyed hash, the same as Python', { skip: !OTEL }, () => {
    const { trace } = require('@opentelemetry/api');
    const { handoffToken } = require('../src/xray/notes.js');
    const spans = [];
    xray.step('fn.a.queue', () => { xray.handoff(104); spans.push(trace.getActiveSpan()); })();
    xray.step('fn.a.worker', () => { xray.pickup('104'); spans.push(trace.getActiveSpan()); })();
    const [queued, ran] = spans;
    const token = queued.attributes['anosys.handoff_out'];
    assert.equal(token, ran.attributes['anosys.handoff_in']);
    assert.equal(token.length, 16);
    assert.equal(token, '0be3b8d37b6dd0b5'); // keyed with the app id given to init: 'a'
    assert.equal(handoffToken(104, { attributes: { 'anosys.app_id': 'other' } }), '0be3b8d37b6dd0b5');
    assert.equal(handoffToken(null), null);
    assert.equal(handoffToken({ id: 1 }), null);
  });

  it('outcome: a bad verdict ends the step as failed; a later one points at the result by keyed hash', { skip: !OTEL }, () => {
    const { trace } = require('@opentelemetry/api');
    const spans = [];
    const answer = xray.step('agent.a.answer', () => { xray.result('ans-7'); xray.outcome({ ok: false, reason: 'wrong_answer' }); xray.outcome({ ok: true }); spans.push(trace.getActiveSpan()); return 'x'; });
    assert.equal(answer(), 'x');
    xray.step('api.a.feedback', () => { xray.outcome({ ok: false, reason: 'user corrected it', of: 'ans-7' }); spans.push(trace.getActiveSpan()); })();
    xray.step('fn.a.fine', () => { xray.outcome({ ok: true, reason: 'checked' }); spans.push(trace.getActiveSpan()); })();
    const [bad, later, fine] = spans;
    assert.equal(bad.status.code, 2);
    assert.equal(bad.attributes['anosys.verdict'], 'bad');
    assert.equal(bad.attributes['anosys.verdict_reason'], 'wrong_answer');
    assert.equal(bad.attributes['error.type'], 'BadOutcome');
    assert.equal(later.status.code, 1);
    assert.equal(later.attributes['anosys.feedback_for'], bad.attributes['anosys.result_ref']);
    assert.equal(later.attributes['anosys.feedback'], 'bad');
    assert.equal(later.attributes['anosys.feedback_reason'], undefined); // not a label: could be data
    assert.equal(fine.status.code, 1);
    assert.equal(fine.attributes['anosys.verdict'], 'good');
    xray.outcome({ ok: false }); // outside a step: nothing
  });

  it('a failed step keeps the error\'s short code, never its message', { skip: !OTEL }, () => {
    const { trace } = require('@opentelemetry/api');
    const { errorCode } = require('../src/xray/names.js');
    const spans = [];
    const boom = (code) => xray.step('fn.a.save', () => { spans.push(trace.getActiveSpan()); throw Object.assign(new Error('page changed: secret text'), { code }); });
    assert.throws(() => boom('revision_conflict')());
    assert.throws(() => boom('has a space')());
    assert.equal(spans[0].attributes['error.type'], 'Error');
    assert.equal(spans[0].attributes['error.code'], 'revision_conflict');
    assert.equal(spans[1].attributes['error.code'], undefined);
    assert.equal(errorCode({ code: 42 }), null);
    assert.equal(errorCode(null), null);
  });

  it('handoff, result and outcome are keyed with the configured app id, whatever the provider', { skip: !OTEL }, () => {
    const { trace } = require('@opentelemetry/api');
    const { handoffToken } = require('../src/xray/notes.js');
    const { state } = require('../src/xray/runtime.js');
    const before = [state.appId, process.env.ANOSYS_APP_ID];
    const spans = [];
    try {
      state.appId = 'APP123';
      process.env.ANOSYS_APP_ID = 'another';
      xray.step('fn.a.queue', () => { xray.handoff('job1'); xray.result('job1'); spans.push(trace.getActiveSpan()); })();
      xray.step('fn.a.worker', () => { xray.pickup('job1'); xray.outcome({ ok: false, reason: 'corrected', of: 'job1' }); spans.push(trace.getActiveSpan()); })();
      state.appId = null; // then the app's own resource, then ANOSYS_APP_ID
      assert.equal(handoffToken('job1', { resource: { attributes: { 'anosys.app_id': 'APP123' } }, attributes: { 'anosys.app_id': 'x' } }), '2b8bae4e429d5daf');
      delete process.env.ANOSYS_APP_ID;
      assert.equal(handoffToken('job1'), '2db32ba5536d879d');
    } finally {
      [state.appId] = before;
      if (before[1] === undefined) delete process.env.ANOSYS_APP_ID; else [, process.env.ANOSYS_APP_ID] = before;
    }
    const [queued, ran] = spans;
    assert.deepEqual([queued.attributes['anosys.handoff_out'], queued.attributes['anosys.result_ref']], ['2b8bae4e429d5daf', '2b8bae4e429d5daf']);
    assert.deepEqual([ran.attributes['anosys.handoff_in'], ran.attributes['anosys.feedback_for']], ['2b8bae4e429d5daf', '2b8bae4e429d5daf']);
  });

  it('caught keeps a type name given as text', { skip: !OTEL }, () => {
    const { trace } = require('@opentelemetry/api');
    const { cleanType } = require('../src/xray/notes.js');
    const spans = [];
    xray.step('fn.a.embed', () => { xray.caught('EmbedTimeout'); spans.push(trace.getActiveSpan()); })();
    xray.step('fn.a.other', () => { xray.caught('Embed timed out after 30s'); xray.caught('X'.repeat(101)); spans.push(trace.getActiveSpan()); })();
    const [named, other] = spans;
    assert.equal(named.attributes['anosys.swallowed_type'], 'EmbedTimeout');
    assert.deepEqual([other.attributes['anosys.swallowed_count'], other.attributes['anosys.swallowed_type']], [2, undefined]);
    assert.deepEqual([cleanType('EmbedTimeout'), cleanType('')], ['EmbedTimeout', null]);
  });

  it('a request continues a valid incoming traceparent; anything else starts a new trace', { skip: !OTEL }, async () => {
    const { trace, context } = require('@opentelemetry/api');
    const { EventEmitter } = require('node:events');
    const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
    const PARENT = '00f067aa0ba902b7';
    const handle = xray.middleware();
    const request = (headers) => new Promise((done) => {
      const res = Object.assign(new EventEmitter(), { headersSent: true, statusCode: 200 });
      handle({ method: 'GET', headers, originalUrl: '/x' }, res, () => {
        const span = trace.getActiveSpan();
        const step = xray.step('fn.a.inside', () => trace.getActiveSpan())();
        res.emit('finish');
        done({ span, step });
      });
    });
    const cases = [
      { traceparent: `00-${TRACE}-${PARENT}-01`, tracestate: 'vendor=v1' },
      { traceparent: `00-${TRACE}-${PARENT}-00` }, // not sampled by the caller: recorded in a trace of its own, linked
      { traceparent: '00-zz-bad' }, { traceparent: `00-${'0'.repeat(32)}-${PARENT}-01` },
      { traceparent: `ff-${TRACE}-${PARENT}-01` }, { traceparent: `00-${TRACE}-${PARENT}-01-extra` },
      { traceparent: [`00-${TRACE}-${PARENT}-01`, `00-${TRACE}-${PARENT}-01`] }, { traceparent: 'x'.repeat(600) }, {},
    ];
    const got = [];
    for (const headers of cases) got.push(await request(headers));
    const ids = ({ span }) => [span.spanContext().traceId, span.parentSpanContext?.spanId ?? span.parentSpanId ?? null, span.kind];
    assert.deepEqual(ids(got[0]), [TRACE, PARENT, 1]);
    assert.equal(got[0].span.spanContext().traceState?.get('vendor'), 'v1');
    // a caller that did not sample its trace keeps it unsampled: the request is still recorded, in a
    // trace of its own that links to the caller's span, so nothing downstream is told to sample it
    const [unsampledTrace, unsampledParent] = ids(got[1]);
    assert.notEqual(unsampledTrace, TRACE);
    assert.equal(unsampledParent, null);
    assert.equal(got[1].span.constructor.name === 'NonRecordingSpan', false); // a real, recorded span
    assert.deepEqual(got[1].span.links.map((l) => [l.context.traceId, l.context.spanId, l.context.traceFlags]), [[TRACE, PARENT, 0]]);
    for (const one of [got[0], ...got.slice(2)]) assert.deepEqual(one.span.links ?? [], []);
    for (const one of got.slice(2)) {
      const [traceId, parent] = ids(one);
      assert.notEqual(traceId, TRACE);
      assert.equal(parent, null);
    }
    // the request's steps stay in the caller's trace, under the request span
    assert.equal(got[0].step.spanContext().traceId, TRACE);
    assert.equal(got[0].step.parentSpanContext?.spanId ?? got[0].step.parentSpanId, got[0].span.spanContext().spanId);
    // inside the app's own server span, that span stays the parent
    const { remoteParent } = require('../src/xray/runtime.js');
    trace.getTracer('app').startActiveSpan('own server span', (own) => {
      assert.equal(remoteParent(`00-${TRACE}-${PARENT}-01`), null);
      own.end();
    });
    const { remoteLink } = require('../src/xray/runtime.js');
    assert.equal(remoteParent(`00-${TRACE}-${PARENT}-00`), null);
    assert.equal(remoteLink(`00-${TRACE}-${PARENT}-01`), null);
    assert.deepEqual([remoteLink(`00-${TRACE}-${PARENT}-00`)?.traceId, remoteLink('00-zz-bad')], [TRACE, null]);
    assert.equal(remoteParent(null), null);
    assert.equal(remoteParent(42), null);
    assert.equal(trace.getSpanContext(remoteParent(`00-${TRACE}-${PARENT}-01`, ['a=1', 'b=2'])).traceState.get('b'), '2');
    assert.equal(context.active(), context.active());
  });

  it('caught, measure and loop do nothing outside a step', () => {
    xray.caught(new Error('x'));
    xray.measure({ size: 1 });
    assert.deepEqual([...xray.loop([1, 2])], [1, 2]);
  });
});

describe('xray fault tests', () => {
  it('labels runs with ANOSYS_FAULT_TEST', async () => {
    const { resourceOf } = await import('../src/xray/runtime.js');
    for (const [value, on] of [['1', true], ['true', true], ['', false], ['0', false]]) {
      process.env.ANOSYS_FAULT_TEST = value;
      assert.equal('anosys.fault_test' in resourceOf({ appId: 'a' }), on, value);
    }
    delete process.env.ANOSYS_FAULT_TEST;
  });
});

describe('xray in an app', { skip: !OTEL }, () => {
  for (const name of ['express', 'express4']) {
    it(`${name}: requests, steps and client calls`, { skip: !installed(name) }, async () => {
      const { on, result, records } = await app('express', [name]);
      assert.deepEqual(on, [true, true]);
      assert.deepEqual(result, [[200, '{"id":"42secret"}'], [500, 'TypeError'], [200, 'ab'], [200, 'thing'], [200, 'x'], [404, '']]);
      const requests = records.filter((r) => r.otel_kind === 'SERVER');
      assert.deepEqual(requests.map((r) => [r.otel_name, r.otel_status_code, attributes(r)['http.response.status_code']]), [
        ['api.orders.post_order_id_pay', 'OK', 200],
        ['api.orders.get_boom', 'ERROR', 500],
        ['api.orders.get_order_id_sub_items_item', 'OK', 200],
        ['api.t.get_tenant_thing_id', 'OK', 200],
        ['api.pattern.get_x', 'OK', 200],
        ['api.unmatched.get', 'OK', 404],
      ]);
      const step = records.find((r) => r.otel_name === 'data.orders.load');
      assert.equal(step.otel_parent_span_id, requests[0].otel_span_id);
      const decision = records.find((r) => r.otel_name === 'fn.orders.check');
      assert.equal(decision.otel_parent_span_id, step.otel_span_id);
      assert.equal(attributes(decision)['anosys.condition'], 'approved');
      if (CLIENTS) {
        const calls = records.filter((r) => r.otel_kind === 'CLIENT');
        assert.equal(calls.length, 2);
        for (const call of calls) {
          assert.equal(call.otel_parent_span_id, step.otel_span_id);
          assert.equal(attributes(call)['server.address'], '127.0.0.1');
        }
      }
      for (const record of records) assert.equal(attributes(record)['anosys.app_session'], SESSION);
      const resource = JSON.parse(records[0].otel_resource);
      assert.deepEqual(
        ['service.name', 'anosys.env', 'anosys.app_id', 'anosys.mode'].map((k) => resource[k]),
        ['shop', 'prod', 'app-1', 'live'],
      );
      // one random id for the process, on every record
      assert.match(resource['service.instance.id'], /^[0-9a-f]{32}$/);
      assert.deepEqual([...new Set(records.map((r) => JSON.parse(r.otel_resource)['service.instance.id']))], [resource['service.instance.id']]);
      assert.doesNotMatch(JSON.stringify(records), /secret/);
    });
  }

  it('express: a request with a traceparent continues the caller\'s trace', { skip: !installed('express') }, async () => {
    const { result, records } = await app('traced', [], { ANOSYS_PROPAGATE: 'true' });
    assert.deepEqual(result, ['ok', 'ok']);
    const requests = records.filter((r) => r.otel_kind === 'SERVER');
    assert.equal(requests.length, 2);
    assert.deepEqual([requests[0].otel_trace_id, requests[0].otel_parent_span_id], ['0x4bf92f3577b34da6a3ce929d0e0e4736', '0x00f067aa0ba902b7']);
    assert.notEqual(requests[1].otel_trace_id, '0x4bf92f3577b34da6a3ce929d0e0e4736');
    assert.equal(requests[1].otel_parent_span_id ?? null, null);
  });

  for (const own of [false, true]) {
    it(`the same handoff hash ${own ? 'with the app\'s own provider' : 'in the default setup'}`, async () => {
      const { keyedToken } = require('../src/xray/notes.js');
      const { records } = await app('handoff', [], own ? { OWN_PROVIDER: '1' } : {});
      const queued = records.find((r) => r.otel_name === 'fn.jobs.queue');
      assert.equal(attributes(queued)['anosys.handoff_out'], keyedToken('app-1', 'job1'));
    });
  }

  it('masked sharing sends aliases only', { skip: !installed('express') }, async () => {
    const { records } = await app('express', ['express'], { SHARING: 'masked' });
    assert.ok(records.length);
    assert.doesNotMatch(JSON.stringify(records), /orders|tenant|secret/);
    assert.ok(records.some((r) => r.otel_name === names.mask('api.orders.post_order_id_pay', 'app-1')));
  });

  it('uploads are not traced, nor are calls outside any request', async () => {
    const { records, uploads } = await app('outside');
    assert.deepEqual(records.map((r) => r.otel_name), ['fn.a.b']);
    assert.ok(uploads.every((headers) => !headers.traceparent));
  });

  for (const [name, env, calls] of [
    ['by default', {}, ['', '']],
    ['with an AnoSys logger started before', { LOGGER: 'before' }, ['', '']],
    ['with an AnoSys logger started after', { LOGGER: 'after' }, ['', '']],
    ['propagate: true', { ASKED: 'true' }, ['baggage,traceparent', 'baggage,traceparent']],
    ['ANOSYS_PROPAGATE', { ANOSYS_PROPAGATE: 'true' }, ['baggage,traceparent', 'baggage,traceparent']],
    ['propagate: false', { ANOSYS_PROPAGATE: 'true', ASKED: 'false' }, ['', '']],
    ["the app's own provider", { OWN_PROVIDER: '1' }, ['', '']],
    ["the app's own provider and instrumentation", { OWN_PROVIDER: '1', OWN_HTTP: '1' }, ['', 'traceparent']],
  ]) {
    it(`headers of outgoing calls: ${name}`, { skip: !CLIENTS || (env.LOGGER && !installed('anosys-sdk-anthropic')) }, async () => {
      const got = await app('headers', [], env);
      assert.deepEqual(got.calls.map((h) => ['baggage', 'traceparent', 'tracestate'].filter((k) => h[k]).join()), calls, got.stderr);
      assert.equal(JSON.stringify(got.calls).includes(SESSION), calls[0].includes('baggage'));
      assert.equal(attributes(got.records.find((r) => r.otel_name === 'fn.a.b'))['anosys.app_session'], SESSION);
    });
  }

  it('a model request is recorded once, unless it failed', { skip: !CLIENTS }, async () => {
    const { records } = await app('model');
    const calls = records.filter((r) => r.otel_kind === 'CLIENT');
    assert.deepEqual(calls.map((r) => r.otel_status_code), ['ERROR', 'ERROR', 'UNSET']);
  });

  for (const [folder, name, scope] of [
    ['openai', 'AnosysOpenAILogger', '@opentelemetry/instrumentation-openai'],
    ['openai-agents', 'AnosysOpenAIAgentsLogger', '@opentelemetry/instrumentation-openai'],
    ['anthropic', 'AnosysAnthropicLogger', 'com.anthropic.sdk.node'],
    ['claude-agents', 'AnosysClaudeAgentsLogger', 'anosys.claude_agents'],
  ]) {
    it(`ANOSYS_ENABLED switches ${name}`, { skip: !installed(`anosys-sdk-${folder}/package.json`) && !installed(`anosys-sdk-${folder}`) }, async () => {
      const file = `../../${folder}/src/index.js`;
      const off = await app('toggle', [file, name, scope, 'false'], { ANOSYS_ENABLED: 'false' });
      assert.equal(off.result, 'NoopTracerProvider');
      assert.deepEqual([off.uploads, off.stderr], [[], '']);
      const { records, stderr } = await app('toggle', [file, name, scope, 'true', 'false', 'on']);
      const sent = JSON.stringify(records);
      assert.ok(['fn.a.true', 'fn.a.on', 'ai true', 'ai on'].every((n) => sent.includes(n)), sent + stderr);
      assert.ok(!sent.includes('.false') && !sent.includes('ai false'));
    });
  }

  it('joins an existing provider; records under an unsent span join its parent', async () => {
    const { on, result, records } = await app('logger', [], { OWN_PROVIDER: '1' });
    assert.deepEqual(on, [true, true]);
    assert.equal(result, null);
    assert.deepEqual(records.map((r) => [r.otel_name, r.otel_parent_span_id]), [['fn.a.inner', undefined]]);
  });

  it('with ANOSYS_SPOOL=1, a step cut off by process.exit() is kept on disk and sent by the next start', { skip: !OTEL }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-spool-'));
    const env = { ANOSYS_SPOOL: '1', ANOSYS_SPOOL_DIR: dir, SLOW_INGEST: '60000' };
    const first = await run('xray.app.cjs', ['hardexit'], env);
    assert.equal(first.code, 3);
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    assert.equal(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);
    const spooled = fs.readFileSync(path.join(dir, files[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const job = spooled.find((r) => r.otel_name === 'api.cli.job');
    assert.ok(job && spooled.some((r) => r.otel_name === 'fn.a.part'), JSON.stringify(spooled.map((r) => r.otel_name)));
    assert.equal(job.otel_status_code, 'ERROR');
    assert.match(job.cvs197, /"anosys.ended_by":"process_exit"/);
    const { records } = await app('spooled', [], { ANOSYS_SPOOL: '1', ANOSYS_SPOOL_DIR: dir });
    assert.deepEqual(records.map((r) => r.otel_name).sort(), ['api.cli.job', 'fn.a.part']);
    assert.deepEqual(fs.readdirSync(dir), []);
    const off = await run('xray.app.cjs', ['hardexit'], { ...env, ANOSYS_SPOOL: '0' });
    assert.equal(off.code, 3);
    assert.deepEqual(fs.readdirSync(dir), []);
    const { ANOSYS_SPOOL: _unset, ...byDefault } = env;
    const dflt = await run('xray.app.cjs', ['hardexit'], byDefault);
    assert.equal(dflt.code, 3);
    assert.deepEqual(fs.readdirSync(dir), [], 'nothing is written to disk unless ANOSYS_SPOOL=1');
  });

  it('sends what is queued when the process ends', async () => {
    const { records } = await app('exit');
    assert.deepEqual(records.map((r) => r.otel_name), ['fn.a.b']);
  });

  for (const [name, env, on] of [
    ['kill switch', { ANOSYS_ENABLED: 'off' }, false], ['no key', { NO_KEY: '1' }, false], ['dry run', { ANOSYS_DRY_RUN: 'true', NO_KEY: '1' }, true],
  ]) {
    it(`${name}: the app works, nothing is sent`, { skip: !installed('express') }, async () => {
      const got = await app('express', ['express'], env);
      assert.deepEqual(got.on, [on, on]);
      assert.deepEqual(got.result[0], [200, '{"id":"42secret"}']);
      assert.equal(got.uploads.length, 0);
      const lines = got.stderr.split('\n').filter((l) => l.includes('xRay'));
      assert.equal(lines.length, 0);
      if (name === 'no key') {
        const { stderr, stdout } = await run('xray.app.cjs', ['exit'], { ...env, ANOSYS_LOG_LEVEL: 'info' });
        assert.equal(`${stdout}${stderr}`.split('xRay is off: ANOSYS_API_KEY is not set').length, 2);
      }
    });
  }
});

describe('anosys-xray command', () => {
  const cli = (args, env, cwd) => run('../src/xray/cli.js', args, env, cwd);
  const folder = (file) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-xray-'));
    if (file) fs.writeFileSync(path.join(dir, 'anosys-map.json'), JSON.stringify(file));
    return dir;
  };
  async function withServer(fn) {
    const records = [];
    const methods = [];
    const server = http.createServer((req, res) => {
      let body = '';
      methods.push(req.method);
      req.on('data', (d) => { body += d; }).on('end', () => { if (body) records.push(...[].concat(JSON.parse(body))); res.end(); });
    });
    await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
    try { await fn(`http://127.0.0.1:${server.address().port}/ingest`, records, methods); } finally { server.close(); server.closeAllConnections(); }
  }

  it('records model calls made over plain fetch as AI calls: provider, model, tokens, never text or paths', { skip: !OTEL }, async () => {
    const { result, records } = await app('aicalls', [], { ANOSYS_AI_HOSTS: '127.0.0.1=testai' });
    assert.deepEqual(result, ['embed-1', 'chat-1-0301']);
    const ai = records.filter((r) => r.gen_ai_operation_name || attributes(r)['gen_ai.operation.name']);
    const field = (r, col, key) => r[col] ?? attributes(r)[key];
    assert.equal(ai.length, 2, JSON.stringify(records.map((r) => r.otel_name)));
    const [embed, chat] = ['embeddings', 'chat'].map((op) => ai.find((r) => field(r, 'gen_ai_operation_name', 'gen_ai.operation.name') === op));
    assert.equal(field(embed, 'gen_ai_provider_name', 'gen_ai.provider.name'), 'testai');
    assert.equal(field(embed, 'gen_ai_request_model', 'gen_ai.request.model'), 'embed-1');
    assert.equal(Number(field(embed, 'gen_ai_usage_input_tokens', 'gen_ai.usage.input_tokens')), 42);
    assert.equal(Number(field(chat, 'gen_ai_usage_input_tokens', 'gen_ai.usage.input_tokens')), 10);
    assert.equal(Number(field(chat, 'gen_ai_usage_output_tokens', 'gen_ai.usage.output_tokens')), 5);
    assert.equal(field(chat, 'gen_ai_response_model', 'gen_ai.response.model'), 'chat-1-0301');
    const step = records.find((r) => r.otel_name === 'fn.search.embed');
    assert.ok(step && ai.every((r) => r.otel_parent_span_id === step.otel_span_id), 'AI calls nest under the step that made them');
    const text = JSON.stringify(records);
    for (const leak of ['secret text', 'secret answer', 'key=secret', '/v1/embeddings', 'outside']) assert.ok(!text.includes(leak), leak);
  });

  it('keeps every span when the app makes them faster than a slow ingestion takes them', { skip: !OTEL }, async () => {
    const { result } = await app('flood', [], { SLOW_INGEST: '1500' });
    assert.deepEqual(result, { made: 6000, got: 6000 });
  });

  it('keeps an AI call\'s provider, model and tokens at the metadata level, without its content', { skip: !OTEL }, async () => {
    const { records } = await app('aicalls', [], { ANOSYS_AI_HOSTS: '127.0.0.1=testai', ANOSYS_COLLECTION_LEVEL: 'metadata' });
    const chat = records.find((r) => r.gen_ai_operation_name === 'chat');
    assert.ok(chat, JSON.stringify(records.map((r) => r.otel_name)));
    assert.equal(chat.gen_ai_provider_name, 'testai');
    assert.equal(chat.gen_ai_request_model, 'chat-1');
    assert.equal(chat.gen_ai_response_model, 'chat-1-0301');
    assert.equal(Number(chat.gen_ai_usage_input_tokens), 10);
    assert.equal(Number(chat.gen_ai_usage_output_tokens), 5);
    assert.ok(!JSON.stringify(records).includes('secret'));
  });

  it('knows model provider hosts and reads token counts in each provider shape', async () => {
    const calls = await import('../src/xray/fetchCalls.js');
    assert.equal(calls.providerOf('api.voyageai.com'), 'voyage');
    assert.equal(calls.providerOf('my-res.openai.azure.com'), 'azure.ai.openai');
    assert.equal(calls.providerOf('example.com'), null);
    assert.equal(calls.operationOf('/v1/rerank'), 'rerank');
    assert.equal(calls.operationOf('/v1beta/models/gemini-2:generateContent'), 'chat');
    assert.equal(calls.operationOf('/v1/embeddings'), 'embeddings');
    assert.equal(calls.requestModel(JSON.stringify({ model: 'voyage-4', input: ['x'] })), 'voyage-4');
    assert.equal(calls.requestModel('not json "model"'), null);
    assert.deepEqual(calls.usageAttributes({ usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2 }, stop_reason: 'end_turn', model: 'm' }),
      { 'gen_ai.usage.input_tokens': 7, 'gen_ai.usage.output_tokens': 3, 'gen_ai.usage.cache_read.input_tokens': 2, 'gen_ai.response.model': 'm', 'gen_ai.response.finish_reasons': ['end_turn'] });
    assert.deepEqual(calls.usageAttributes({ usage: { total_tokens: 9 } }), { 'gen_ai.usage.input_tokens': 9 });
    assert.deepEqual(calls.usageAttributes({ meta: { billed_units: { input_tokens: 4 } } }), { 'gen_ai.usage.input_tokens': 4 });
    assert.deepEqual(calls.usageAttributes({ usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 6 } }), { 'gen_ai.usage.input_tokens': 5, 'gen_ai.usage.output_tokens': 6 });
  });

  it('reads .env lines on Node versions without util.parseEnv', async () => {
    const { parseEnvLines } = await import('../src/xray/cli.js');
    assert.deepEqual(parseEnvLines('ANOSYS_API_KEY=abc # note\r\nexport ANOSYS_API_URL="http://x"\n# skip\nB = \'q r\'\nbad line\n'),
      { ANOSYS_API_KEY: 'abc', ANOSYS_API_URL: 'http://x', B: 'q r' });
  });

  it('doctor names the runtime it runs on (Bun and Deno also report a Node.js version)', async () => {
    const { runtimeLabel } = await import('../src/xray/cli.js');
    assert.equal(runtimeLabel({ node: '22.11.0' }), 'Node.js 22.11.0');
    assert.equal(runtimeLabel({ node: '26.3.0', bun: '1.4.5' }), 'Bun 1.4.5 (Node.js 26.3.0 compatible)');
    assert.equal(runtimeLabel({ node: '22.0.0', deno: '2.3.1' }), 'Deno 2.3.1 (Node.js 22.0.0 compatible)');
  });

  it('commands read the .env file', { skip: !OTEL }, async () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, '.env'), 'ANOSYS_API_KEY=from-file\nOTHER=1\n');
    const { stdout } = await cli(['doctor'], {}, dir);
    assert.doesNotMatch(stdout, /ANOSYS_API_KEY is not set|from-file/);
  });

  it('doctor: what to fix, never the key', { skip: !OTEL }, async () => {
    const missing = await cli(['doctor']);
    assert.equal(missing.code, 1);
    assert.match(missing.stdout, /^FIX +ANOSYS_API_KEY is not set$/m);
    const unreachable = await cli(['doctor', '--json'], { ANOSYS_API_KEY: 'very-secret-key' });
    assert.equal(unreachable.code, 1);
    assert.equal(JSON.parse(unreachable.stdout).ok, false);
    assert.doesNotMatch(unreachable.stdout + unreachable.stderr, /very-secret-key/);
    const off = await cli(['doctor'], { ANOSYS_ENABLED: 'false', ANOSYS_DRY_RUN: '1' });
    assert.match(off.stdout, /^FIX +ANOSYS_ENABLED/m);
    assert.match(off.stdout, /^NOTE +ANOSYS_DRY_RUN/m);
    assert.doesNotMatch(off.stdout, /PROPAGATE/);
    const on = await cli(['doctor'], { ANOSYS_PROPAGATE: 'true', ANOSYS_DRY_RUN: '1' });
    assert.match(on.stdout, /^NOTE +ANOSYS_PROPAGATE is on/m);
  });

  it('doctor sends a record only when asked', { skip: !OTEL }, async () => {
    await withServer(async (url, records, methods) => {
      const { code, stdout } = await cli(['doctor'], { ANOSYS_API_URL: url, ANOSYS_API_KEY: 'made-up' });
      assert.equal(code, 0);
      assert.match(stdout, /^NOTE +ANOSYS_API_URL sets a custom address; the key was not checked$/m);
      assert.doesNotMatch(stdout, /key works/);
      assert.deepEqual([methods, records.length], [['HEAD'], 0]);
      assert.equal((await cli(['doctor', '--send-test'], { ANOSYS_API_URL: url })).code, 0);
      assert.equal(attributes(records[0])['anosys.env'], 'test');
    });
  });

  it('map sends every row once, and keeps real names local when masked', async () => {
    await withServer(async (url, records) => {
      const { file, rows } = CASES.map;
      assert.equal((await cli(['map', '--dry-run'], { ANOSYS_API_URL: url }, folder(file))).code, 0);
      assert.equal(records.length, 0);
      const sent = await cli(['map'], { ANOSYS_API_URL: url }, folder(file));
      assert.equal(sent.code, 0, sent.stdout);
      assert.equal(records.length, rows.structure.length);
      records.length = 0;
      const dir = folder({ ...file, sharing: 'masked' });
      assert.equal((await cli(['map'], { ANOSYS_API_URL: url }, dir)).code, 0);
      assert.doesNotMatch(JSON.stringify(records), /orders|checkout/);
      const aliases = JSON.parse(fs.readFileSync(path.join(dir, 'anosys-aliases.json')));
      for (const record of records) assert.ok(aliases[record.otel_name].id);
    });
  });

  it('map says in one line that AnoSys is unreachable', async () => {
    const { code, stdout, stderr } = await cli(['map'], { ANOSYS_API_URL: 'http://127.0.0.1:9/x' }, folder(CASES.map.file));
    assert.equal(code, 1);
    assert.deepEqual([stdout.trim().split('\n').length, stderr], [2, '']);
    assert.match(stdout, /can't be reached/);
  });

  it('map notes links to other services\' steps and still passes', async () => {
    const { code, stdout } = await cli(['map', '--dry-run'], { ANOSYS_API_URL: 'http://127.0.0.1:9/x' }, folder(CASES.cross_service_map.file));
    assert.equal(code, 0, stdout);
    assert.deepEqual(stdout.split('\n').filter((l) => l.startsWith('NOTE')), CASES.cross_service_map.notes.map((n) => `NOTE  ${n}`));
  });

  it('map explains a bad file, and unknown commands print the usage', async () => {
    const bad = await cli(['map'], {}, folder({ version: 1 }));
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /^FIX +"app_id" is missing/m);
    assert.equal((await cli(['map', 'nope.json'])).code, 1);
    assert.equal((await cli([])).code, 2);
    assert.equal((await cli(['doctor', '--bogus'])).code, 2);
    assert.equal((await cli(['--help'])).code, 0);
  });
});
