import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  OFF,
  METADATA,
  setSenderPostForTests,
  flushAppRecords,
} from 'anosys-sdk-core';

import { AnosysClaudeAgentsLogger, traceMessages, wrapQuery } from '../src/instrumentor.js';

describe('claude-agents AnosysClaudeAgentsLogger & traceMessages lifecycle', () => {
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

  it('traceMessages passes through unchanged before logger init and handles logger OFF', async () => {
    const pass = [];
    for await (const m of traceMessages((async function* () { yield { n: 1 }; yield { n: 2 }; })())) {
      pass.push(m);
    }
    assert.deepEqual(pass, [{ n: 1 }, { n: 2 }]);

    const offLogger = new AnosysClaudeAgentsLogger({ captureContent: 'off' });
    assert.equal(offLogger.captureLevel, OFF);
    await offLogger.ready;
  });

  it('initializes tracer, exports agent + chat spans, and propagates stream errors', async () => {
    const logger = new AnosysClaudeAgentsLogger({
      getUserContext: () => ({ session_id: 'ca-sess', token: 'tok' }),
      agentName: 'my_claude_agent',
      captureContent: false,
      emitLlmSpans: true,
      useBatchProcessor: false,
    });
    await logger.ready;
    assert.equal(logger.captureLevel, METADATA);
    assert.equal(logger.logApiUrl, 'https://example.invalid/ingest');

    const msgs = [
      { type: 'system', subtype: 'init', session_id: 'sess-ca', model: 'claude-sonnet-4-5' },
      {
        type: 'assistant',
        message: {
          id: 'm1',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 4, output_tokens: 2 },
          content: [{ type: 'text', text: 'secret response' }],
        },
      },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        session_id: 'sess-ca',
        result: 'secret final',
      },
    ];

    const wrapped = logger.wrapQuery(async function* () {
      for (const m of msgs) yield m;
    });
    const out = [];
    for await (const m of wrapped({ prompt: 'secret prompt' })) out.push(m);
    assert.equal(out.length, 3);

    await flushAppRecords();
    assert.ok(posted.length >= 1);
    for (const { payload } of posted) {
      assert.equal(payload.cvs198, 'metadata;app');
      assert.ok(!JSON.stringify(payload).includes('secret prompt'));
      assert.ok(!JSON.stringify(payload).includes('secret final'));
    }

    // Error propagation + stream return cleanup on early stop / failure
    let returned = false;
    const failingStream = {
      [Symbol.asyncIterator]() { return this; },
      async next() { throw new Error('sdk crash'); },
      async return() { returned = true; },
    };
    await assert.rejects(async () => {
      for await (const _m of logger.traceMessages(failingStream, { prompt: 'x' })) {
        // noop
      }
    }, /sdk crash/);
    assert.equal(returned, true);
    assert.equal(wrapQuery(wrapped), wrapped);
  });
});
