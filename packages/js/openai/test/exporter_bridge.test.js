import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  FULL,
  OFF,
  setSenderPostForTests,
  flushAppRecords,
} from 'anosys-sdk-core';
import { context, trace } from '@opentelemetry/api';

import { AnosysHttpExporter, AnosysOpenAILogger, patchOpenAI, setupTracing } from '../src/instrumentor.js';
import { extractSpanInfo } from '../src/hooks.js';

describe('openai JS exporter, BridgeLogger, patchOpenAI & logger lifecycle', () => {
  let posted;
  let prevUrl;

  beforeEach(() => {
    prevUrl = process.env.ANOSYS_API_URL;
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
  });

  it('sends App Graph checkpoints (anosys.node_id) with their ids, and no other foreign span', async () => {
    posted = [];
    const exporter = new AnosysHttpExporter(null, { getLevel: () => FULL, getUrl: () => 'https://example.invalid/ingest' });
    const foreign = (id, attributes) => ({
      name: id, instrumentationScope: { name: 'shop' }, attributes, events: [], resource: { attributes: {} },
      spanContext: () => ({ traceId: 'tc', spanId: id }), startTime: [1700000000, 0], endTime: [1700000001, 0],
    });
    await exporter.export([foreign('create order', { 'anosys.node_id': 'api.orders.create' }), foreign('db', { 'db.system': 'postgres' })], () => {});
    await flushAppRecords();
    assert.equal(posted.length, 1);
    assert.equal(JSON.parse(posted[0].payload.cvs197)['anosys.node_id'], 'api.orders.create');
    posted = [];
  });

  it('AnosysHttpExporter filters non-OpenAI spans, attaches userContext, and handles errors', async () => {
    const exporter = new AnosysHttpExporter(
      () => ({ session_id: 'oai-sess', token: 'tok' }),
      { getLevel: () => FULL, getUrl: () => 'https://example.invalid/ingest' },
    );

    let cbRes;
    await exporter.export([
      { name: 'unrelated', instrumentationScope: { name: 'http' }, attributes: {} },
      {
        name: 'chat',
        instrumentationScope: { name: '@opentelemetry/instrumentation-openai' },
        spanContext: () => ({ traceId: 't1', spanId: 's1' }),
        startTime: [1700000000, 0],
        endTime: [1700000001, 0],
        attributes: {
          'gen_ai.system': 'openai',
          'gen_ai.request.model': 'gpt-4o-mini',
          'gen_ai.usage.input_tokens': 3,
          'gen_ai.usage.output_tokens': 4,
        },
        events: [],
        resource: { attributes: {} },
      },
      {
        name: 'broken',
        instrumentationScope: { name: '@opentelemetry/instrumentation-openai' },
        get attributes() { throw new Error('broken attrs'); },
        spanContext: () => { throw new Error('broken ctx'); },
      },
    ], (r) => { cbRes = r; });

    await flushAppRecords();
    assert.equal(cbRes.code, 0);
    assert.equal(posted.length, 1);
    assert.ok(posted[0].payload.cvs5);

    posted = [];
    const offExporter = new AnosysHttpExporter(
      () => { throw new Error('ctx fail'); },
      { getLevel: () => OFF, getUrl: () => 'https://example.invalid/ingest' },
    );
    await offExporter.export([{
      name: 'chat',
      instrumentationScope: { name: '@opentelemetry/instrumentation-openai' },
      spanContext: () => ({ traceId: 't2', spanId: 's2' }),
      attributes: { 'gen_ai.system': 'openai' },
    }]);
    await offExporter.shutdown();
    assert.equal(posted.length, 0);
  });

  it('BridgeLogger handles tool messages and assistant tool_calls without crashing', async () => {
    const provider = setupTracing('https://example.invalid/ingest', true, null, FULL);
    assert.ok(provider);

    const tracer = trace.getTracer('@opentelemetry/instrumentation-openai');
    const span = tracer.startSpan('openai.chat');
    context.with(trace.setSpan(context.active(), span), () => {
      // Nothing to throw inside active span context
    });
    span.end();

    const OpenAIMod = await import('openai');
    const OpenAI = OpenAIMod.default || OpenAIMod.OpenAI || OpenAIMod;
    const realClient = new OpenAI({
      apiKey: 'dummy',
      fetch: async () => new Response(JSON.stringify({
        id: 'chatcmpl-tools',
        object: 'chat.completion',
        created: Date.now(),
        model: 'gpt-4o',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    patchOpenAI(realClient);
    await realClient.chat.completions.create({
      model: 'gpt-4o',
      messages: [
        { role: 'user', content: 'find a' },
        { role: 'tool', tool_call_id: 'tc0', content: 'tool result' },
      ],
    });

    // patchOpenAI tolerates clients with embeddings and broken prototypes
    const fakeClient = {
      chat: { completions: { create: async () => ({}) } },
      embeddings: { create: async () => ({}) },
    };
    patchOpenAI(fakeClient);
    patchOpenAI(null);
  });

  it('AnosysOpenAILogger handles OFF and explicit client options', async () => {
    const offLogger = new AnosysOpenAILogger({ captureContent: 'off' });
    assert.equal(offLogger.captureLevel, OFF);
    await offLogger.ready;

    const fakeClient = { chat: { completions: { create: async () => ({}) } } };
    const active = new AnosysOpenAILogger({ captureContent: true, client: fakeClient });
    await active.ready;
    assert.equal(active.captureLevel, FULL);
  });

  it('extractSpanInfo maps tool calls, reasoning, and error events', () => {
    const out = extractSpanInfo({
      name: 'ChatCompletion',
      context: { trace_id: '0x1', span_id: '0x2' },
      start_time: '2026-11-10T00:00:00Z',
      end_time: '2026-11-10T00:00:02Z',
      status: { status_code: 'ERROR', description: 'failed' },
      attributes: {
        'gen_ai.request.model': 'anthropic/claude-haiku-4.5',
        'server.address': 'openrouter.ai',
        'gen_ai.usage.input_tokens': 10,
        'gen_ai.usage.output_tokens': 5,
        'gen_ai.completion.0.tool_calls': [{ id: 'tc1', function: { name: 'search', arguments: '{}' } }],
      },
      events: [],
      resource: { attributes: {} },
    });
    assert.equal(out.gen_ai_usage_total_tokens, 15);
    assert.equal(out.otel_status_code, 'ERROR');
    assert.equal(out.cvs200, 'OpenRouterTelemetry');
  });
});
