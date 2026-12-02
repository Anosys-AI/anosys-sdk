import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  SESSION_KEY,
  AnosysSessionSpanProcessor,
  anosysSessionMiddleware,
  currentSession,
  parseBaggage,
  sessionFromHeaders,
  withSession,
} from '../src/session.js';
import { finalizeAppRecord, structuralValue, STRUCTURAL_COLUMN } from '../src/capture.js';
import { RESERVED_SLOTS } from '../src/slots.js';

const SID = '093a21d9-f8cc-4ad9-a7c2-36671127136d';

const fakeSpan = () => ({ attributes: {}, setAttribute(k, v) { this.attributes[k] = v; } });

describe('session propagation', () => {
  it('reads our baggage entry and validates it', () => {
    assert.equal(parseBaggage(`anosys.app_session=${SID}`), SID);
    assert.equal(parseBaggage(`tenant=acme, anosys.app_session=${SID};prop=1`), SID);
    assert.equal(parseBaggage(['tenant=acme', `anosys.app_session=${SID}`]), SID);
    assert.equal(parseBaggage('tenant=acme'), null);
    assert.equal(parseBaggage('anosys.app_session=<script>'), null);
    assert.equal(sessionFromHeaders(null, SID), SID);
  });

  it('withSession puts the session in async context, including later awaits', async () => {
    assert.equal(currentSession(), null);
    await withSession(SID, async () => {
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(currentSession(), SID);
    });
    assert.equal(currentSession(), null);
    withSession('bad id!', () => assert.equal(currentSession(), null));
  });

  it('the middleware reads the header and the span processor stamps spans', async () => {
    const mw = anosysSessionMiddleware();
    const processor = new AnosysSessionSpanProcessor();
    const spans = [];
    await new Promise((resolve) => {
      mw({ headers: { baggage: `tenant=acme,anosys.app_session=${SID}` } }, {}, () => {
        setTimeout(() => {
          const s = fakeSpan();
          processor.onStart(s);
          spans.push(s);
          resolve();
        }, 1);
      });
    });
    const outside = fakeSpan();
    processor.onStart(outside);
    assert.equal(spans[0].attributes[SESSION_KEY], SID);
    assert.equal(outside.attributes[SESSION_KEY], undefined);
    // a session the span already has is kept
    const own = fakeSpan();
    own.attributes[SESSION_KEY] = 'app-own-1234';
    withSession(SID, () => processor.onStart(own));
    assert.equal(own.attributes[SESSION_KEY], 'app-own-1234');
  });
});

describe('structural column', () => {
  it('survives the metadata level, with the request session', () => {
    const record = {
      cvs18: { anosys: { app_id: 'app_1', node_id: 'api.orders.create' }, input: { value: 'secret prompt' } },
      otel_resource: JSON.stringify({ 'service.version': '1.4.0', 'service.name': 'shop' }),
      otel_name: 'create',
    };
    const meta = withSession(SID, () => finalizeAppRecord(record, 'metadata'));
    assert.equal(meta.cvs18, undefined);
    assert.equal(meta.otel_resource, undefined);
    assert.deepEqual(JSON.parse(meta[STRUCTURAL_COLUMN]), {
      'anosys.app_id': 'app_1',
      'anosys.app_session': SID,
      'anosys.node_id': 'api.orders.create',
      'service.version': '1.4.0',
    });
    const full = finalizeAppRecord(record, 'full');
    assert.equal(JSON.parse(full[STRUCTURAL_COLUMN])['anosys.app_session'], undefined);
    assert.deepEqual(JSON.parse(structuralValue({ attributes: { 'anosys.app_session': SID } })), { 'anosys.app_session': SID });
    assert.equal(structuralValue({ cvs18: { gen_ai: { system: 'openai' } } }), null);
  });

  it('is never a dynamic slot', () => {
    assert.ok(RESERVED_SLOTS.has(STRUCTURAL_COLUMN));
  });
});

describe('with a real OpenTelemetry provider', () => {
  it('stamps spans from our context and from OTel baggage (OTel HTTP instrumentation)', async () => {
    const api = await import('@opentelemetry/api');
    const { AsyncLocalStorageContextManager } = await import('@opentelemetry/context-async-hooks');
    const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = await import('@opentelemetry/sdk-trace-base');
    const manager = new AsyncLocalStorageContextManager().enable();
    api.context.setGlobalContextManager(manager);
    try {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({ spanProcessors: [new AnosysSessionSpanProcessor(), new SimpleSpanProcessor(exporter)] });
      const tracer = provider.getTracer('test');
      withSession(SID, () => tracer.startSpan('via-middleware').end());
      const bag = api.propagation.createBaggage({ [SESSION_KEY]: { value: SID } });
      api.context.with(api.propagation.setBaggage(api.context.active(), bag), () => tracer.startSpan('via-otel-baggage').end());
      tracer.startSpan('scheduled').end();
      const byName = Object.fromEntries(exporter.getFinishedSpans().map((s) => [s.name, s.attributes]));
      assert.equal(byName['via-middleware'][SESSION_KEY], SID);
      assert.equal(byName['via-otel-baggage'][SESSION_KEY], SID);
      assert.equal(byName.scheduled[SESSION_KEY], undefined);
    } finally {
      api.context.disable();
      manager.disable();
    }
  });
});
