import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  FULL,
  METADATA,
  OFF,
  setSenderPostForTests,
  flushAppRecords,
} from 'anosys-sdk-core';

import { extractOtelSpanInfo } from '../src/mapping.js';
import { AnosysHttpExporter, AnosysOpenAIAgentsLogger, setupTracing } from '../src/processor.js';
import { safeSerialize } from '../src/utils.js';

describe('openai-agents utils.safeSerialize edge cases', () => {
  it('handles cycles, arrays, toJSON, export, and symbols', () => {
    const obj = { a: 1 };
    obj.self = obj;
    const out = safeSerialize([
      obj,
      { toJSON: () => ({ ok: true }) },
      { export: () => ({ exported: 2 }) },
      Symbol('sym'),
    ]);
    assert.equal(out[0].a, 1);
    assert.equal(out[0].self, '[Circular]');
    assert.deepEqual(out[1], { ok: true });
    assert.deepEqual(out[2], { exported: 2 });
    assert.ok(String(out[3]).includes('Symbol'));
  });
});

describe('openai-agents mapping.extractOtelSpanInfo', () => {
  it('extracts timestamps, attributes, parameters id, tokens and user context', () => {
    const span = {
      name: 'agent.run',
      kind: 'SpanKind.INTERNAL',
      spanContext: () => ({ traceId: 'tr-1', spanId: 'sp-1' }),
      parentSpanId: 'sp-parent',
      startTime: [1700000000, 0],
      endTime: [1700000001, 500000000],
      attributes: {
        'gen_ai.system': 'openai',
        'gen_ai.request.model': 'gpt-4o',
        'gen_ai.request.parameters': JSON.stringify({ id: 'cfg-99', temperature: 0.2 }),
        'input.value': 'prompt text',
        'output.value': 'response text',
        'llm.system': 'sys',
        'llm.token_count.prompt': 10,
        'gen_ai.usage.input_tokens': 10,
        'gen_ai.usage.output_tokens': 5,
      },
      resource: { attributes: { 'service.name': 'agents-svc' } },
      events: [],
      user_context: { session_id: 's-1' },
    };

    const out = extractOtelSpanInfo(span);
    assert.equal(out.otel_trace_id, 'tr-1');
    assert.equal(out.otel_span_id, 'sp-1');
    assert.equal(out.otel_parent_span_id, 'sp-parent');
    assert.equal(out.otel_duration_ms, 1500);
    assert.equal(out.gen_ai_request_model, 'gpt-4o');
    assert.equal(out.cvs77, 'cfg-99');
    assert.equal(out.llm_input, 'prompt text');
    assert.equal(out.llm_output, 'response text');
    assert.equal(out.cvs200, 'openAI_Agents_Telemetry');
  });

  it('supports unix_nano fallback and object params', () => {
    const span = {
      name: 'nano.span',
      context: { trace_id: 'tr-2', span_id: 'sp-2' },
      parent_id: 'p-2',
      start_time_unix_nano: 1700000000000000,
      end_time_unix_nano: 1700000002000000,
      attributes_json: {
        'gen_ai.request.parameters': { id: 'obj-id' },
      },
    };
    const out = extractOtelSpanInfo(span);
    assert.equal(out.otel_duration_ms, 2);
    assert.equal(out.cvs77, 'obj-id');
  });
});

describe('openai-agents AnosysHttpExporter & AnosysOpenAIAgentsLogger', () => {
  let posted;
  let prevUrl;
  let prevKey;

  beforeEach(() => {
    prevUrl = process.env.ANOSYS_API_URL;
    prevKey = process.env.ANOSYS_API_KEY;
    process.env.ANOSYS_API_URL = 'https://example.invalid/ingest';
    posted = [];
    setSenderPostForTests(async (url, payload) => {
      posted.push({ url, payload });
      return { status: 200 };
    });
  });

  afterEach(async () => {
    await flushAppRecords();
    setSenderPostForTests(null);
    if (prevUrl === undefined) delete process.env.ANOSYS_API_URL; else process.env.ANOSYS_API_URL = prevUrl;
    if (prevKey === undefined) delete process.env.ANOSYS_API_KEY; else process.env.ANOSYS_API_KEY = prevKey;
  });

  it('AnosysHttpExporter filters non-owned scopes and respects levels + user context', async () => {
    const exporter = new AnosysHttpExporter(
      () => ({ session_id: 'sess-exporter', token: 'tok' }),
      { getLevel: () => FULL, getUrl: () => 'https://example.invalid/ingest' },
    );

    let cbResult;
    await exporter.export([
      {
        name: 'unrelated',
        instrumentationScope: { name: 'http.server' },
        attributes: {},
      },
      {
        name: 'agent.chat',
        instrumentationScope: { name: 'openai-agents' },
        spanContext: () => ({ traceId: 't1', spanId: 's1' }),
        startTime: [1700000000, 0],
        endTime: [1700000001, 0],
        attributes: {
          'gen_ai.system': 'openai',
          'gen_ai.request.model': 'gpt-4o',
          'input.value': 'hello',
          'output.value': 'world',
        },
        events: [],
        resource: { attributes: {} },
      },
    ], (r) => { cbResult = r; });

    await flushAppRecords();
    assert.equal(cbResult.code, 0);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].payload.llm_input, 'hello');
    assert.ok(posted[0].payload.cvs5);

    // OFF level drops records and shutdown resolves
    posted = [];
    const offExporter = new AnosysHttpExporter(
      () => { throw new Error('ctx failure'); },
      { getLevel: () => OFF, getUrl: () => 'https://example.invalid/ingest' },
    );
    await offExporter.export([{
      name: 'agent.chat',
      instrumentationScope: { name: 'openai-agents' },
      spanContext: () => ({ traceId: 't1', spanId: 's1' }),
      attributes: { 'gen_ai.system': 'openai' },
    }]);
    await offExporter.shutdown();
    assert.equal(posted.length, 0);
  });

  it('AnosysOpenAIAgentsLogger handles OFF, partial flags, PII redaction, and lifecycle callbacks', async () => {
    const offLogger = new AnosysOpenAIAgentsLogger({ captureContent: 'off' });
    assert.equal(offLogger.captureLevel, OFF);
    await offLogger.ready;

    const logger = new AnosysOpenAIAgentsLogger({
      getUserContext: () => ({ session_id: 'sess-cb', token: 'tok-cb' }),
      captureInputs: true,
      captureOutputs: false,
      captureParameters: false,
      piiRedaction: true,
    });
    await logger.ready;
    assert.equal(logger.captureLevel, FULL);

    const traceObj = {
      id: 'tr-js-1',
      object: 'trace',
      meta: new Map([['k', 'v']]),
      span_data: { type: 'agent', name: 'AgentJS' },
    };
    const spanObj = {
      id: 'sp-js-1',
      trace_id: 'tr-js-1',
      object: 'trace.span',
      span_data: {
        type: 'generation',
        input: 'email alice@example.com',
        output: 'secret output',
        model: 'gpt-4o',
      },
    };

    logger.onTraceStart(traceObj);
    logger.onTraceEnd(traceObj);
    logger.onSpanStart(spanObj);
    logger.onSpanEnd(spanObj);
    await new Promise((r) => setTimeout(r, 20));
    await logger.forceFlush();
    await logger.shutdown();
    await flushAppRecords();

    assert.equal(posted.length, 4);
    for (const item of posted) {
      assert.ok(!JSON.stringify(item.payload).includes('alice@example.com'));
      assert.equal(item.payload.llm_output, undefined);
      assert.equal(item.payload.cvs198, 'full;app');
    }

    const metaLogger = new AnosysOpenAIAgentsLogger({
      captureInputs: false,
      captureOutputs: false,
      captureParameters: false,
    });
    assert.equal(metaLogger.captureLevel, METADATA);
    await metaLogger.ready;

    // Exercise setupTracing with batch processor
    const provider = setupTracing('https://example.invalid/ingest', true);
    assert.ok(provider);
  });
});
