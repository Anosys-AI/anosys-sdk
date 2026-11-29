import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  FULL,
  OFF,
  setSenderPostForTests,
  flushAppRecords,
} from 'anosys-sdk-core';

import {
  AnosysAnthropicLogger,
  AnosysHttpExporter,
  CONTENT_MODE_ENV,
  createSpanProcessor,
  setupTracing,
} from '../src/instrumentor.js';

describe('anthropic JS instrumentor lifecycle & exporter edge cases', () => {
  let posted;
  let prevUrl;
  let prevMode;

  beforeEach(() => {
    prevUrl = process.env.ANOSYS_API_URL;
    prevMode = process.env[CONTENT_MODE_ENV];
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
    if (prevMode === undefined) delete process.env[CONTENT_MODE_ENV]; else process.env[CONTENT_MODE_ENV] = prevMode;
  });

  it('AnosysHttpExporter exports SDK spans, attaches userContext, and swallows errors', async () => {
    const exporter = new AnosysHttpExporter({
      getUserContext: () => ({ session_id: 'anth-s', token: 'tok' }),
      getLevel: () => FULL,
      getUrl: () => 'https://example.invalid/ingest',
    });

    let cbRes;
    await exporter.export([
      {
        name: 'anthropic.messages.create',
        instrumentationScope: { name: 'com.anthropic.sdk.typescript' },
        spanContext: () => ({ traceId: 't1', spanId: 's1' }),
        startTime: [1700000000, 0],
        endTime: [1700000001, 0],
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': 'anthropic',
          'gen_ai.request.model': 'claude-haiku-4-5',
          'gen_ai.usage.input_tokens': 5,
          'gen_ai.usage.output_tokens': 2,
        },
        events: [],
        resource: { attributes: {} },
      },
      {
        name: 'broken',
        instrumentationScope: { name: 'com.anthropic.sdk.typescript' },
        spanContext: () => { throw new Error('broken span'); },
        attributes: {},
      },
    ], (r) => { cbRes = r; });

    await flushAppRecords();
    assert.equal(cbRes.code, 0);
    assert.equal(posted.length, 1);
    assert.ok(posted[0].payload.cvs5);

    posted = [];
    const offExporter = new AnosysHttpExporter({
      getUserContext: () => { throw new Error('ctx boom'); },
      getLevel: () => OFF,
      getUrl: () => 'https://example.invalid/ingest',
    });
    await offExporter.export([{
      name: 'anthropic.messages.create',
      instrumentationScope: { name: 'com.anthropic.sdk.typescript' },
      spanContext: () => ({ traceId: 't2', spanId: 's2' }),
      attributes: { 'gen_ai.operation.name': 'chat' },
    }]);
    await offExporter.shutdown();
    assert.equal(posted.length, 0);
  });

  it('createSpanProcessor, setupTracing, and AnosysAnthropicLogger handle batch + OFF + CONTENT_MODE_ENV', async () => {
    delete process.env[CONTENT_MODE_ENV];
    const logger = new AnosysAnthropicLogger({ captureContent: true, useBatchProcessor: true });
    await logger.ready;
    assert.equal(process.env[CONTENT_MODE_ENV], 'content');
    assert.equal(logger.captureLevel, FULL);

    const offLogger = new AnosysAnthropicLogger({ captureContent: 'off' });
    await offLogger.ready;
    assert.equal(offLogger.captureLevel, OFF);

    const provider = setupTracing('https://example.invalid/ingest', true);
    assert.ok(provider);
    await provider.forceFlush();

    const batchProc = createSpanProcessor(new AnosysHttpExporter(), true);
    assert.ok(batchProc);
    await batchProc.shutdown();
  });
});
