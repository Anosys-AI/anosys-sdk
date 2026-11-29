'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  transformRecord,
  toUnixMs,
  calculateCost,
  INTEGRATION_VERSION,
} = require('../src/mapper');

// ---------------------------------------------------------------------------
// toUnixMs
// ---------------------------------------------------------------------------

describe('mapper.toUnixMs', () => {
  it('converts a valid ISO Z string to ms', () => {
    const ms = toUnixMs('2024-01-15T12:00:00Z');
    assert.ok(typeof ms === 'number' && ms > 0);
    assert.ok(ms > 1_700_000_000_000); // sanity — after 2023
  });

  it('returns current time for invalid input', () => {
    const before = Date.now();
    const ms = toUnixMs('not-a-date');
    const after = Date.now();
    assert.ok(ms >= before && ms <= after);
  });

  it('returns current time for null/undefined', () => {
    const ms = toUnixMs(null);
    assert.ok(typeof ms === 'number' && ms > 0);
  });
});

// ---------------------------------------------------------------------------
// calculateCost
// ---------------------------------------------------------------------------

describe('mapper.calculateCost', () => {
  it('returns null for missing model', () => {
    assert.equal(calculateCost(null, { input_tokens: 100 }), null);
  });

  it('returns null for missing usage', () => {
    assert.equal(calculateCost('claude-sonnet-4-6', null), null);
  });

  it('calculates basic cost for claude-sonnet-4-6', () => {
    const cost = calculateCost('claude-sonnet-4-6', {
      input_tokens: 1000,
      output_tokens: 500,
    });
    assert.ok(typeof cost === 'number' && cost > 0);
    // 1000 * 3.0/1e6 + 500 * 15.0/1e6 = 0.003 + 0.0075 = 0.0105
    assert.ok(Math.abs(cost - 0.0105) < 0.0001);
  });

  it('has no cost for an unknown model or an unknown minor version', () => {
    assert.equal(calculateCost('unknown-model', { input_tokens: 100, output_tokens: 50 }), null);
    assert.equal(calculateCost('claude-opus-4-9', { input_tokens: 100 }), null);
  });

  it('handles nested cache_creation object', () => {
    const cost = calculateCost('claude-sonnet-4-6', {
      input_tokens: 100,
      output_tokens: 50,
      cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 100 },
    });
    assert.ok(typeof cost === 'number' && cost > 0);
  });

  it('prices current models and their dated / platform variants (same cases as Python)', () => {
    const usage = { input_tokens: 100000, output_tokens: 1000000 };
    const cases = {
      'claude-opus-4-6': 25.5,
      'claude-opus-4-5-20251101': 25.5,
      'claude-opus-4-1-20250805': 76.5,
      'claude-opus-4-20250514': 76.5,
      'claude-opus-5-5': 20.4,
      'claude-sonnet-4-5-20250929': 15.3,
      'anthropic.claude-sonnet-4-5-20250929-v1:0': 15.3,
      'us.anthropic.claude-opus-4-6-v1': 25.5,
      'claude-sonnet-4-5@20250929': 15.3,
      'claude-opus-4-6[1m]': 25.5,
      'claude-sonnet-4-20250514': 15.3,
      'claude-sonnet-5': 10.2,
      'claude-haiku-4-5-20251001': 5.1,
      '<synthetic>': 0,
    };
    for (const [model, expected] of Object.entries(cases)) {
      assert.ok(Math.abs(calculateCost(model, usage) - expected) < 1e-9, model);
    }
  });

  it('prices 5-minute and 1-hour cache writes separately', () => {
    const cost = calculateCost('claude-opus-4-6', {
      input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1000000,
      cache_creation: { ephemeral_5m_input_tokens: 1000000, ephemeral_1h_input_tokens: 1000000 },
    });
    assert.ok(Math.abs(cost - (0.5 + 6.25 + 10)) < 1e-9);
    assert.ok(Math.abs(calculateCost('claude-opus-4-6', { cache_creation_input_tokens: 1000000, output_tokens: 0 }) - 6.25) < 1e-9);
    assert.ok(Math.abs(calculateCost('claude-opus-5-5', { cache_read_input_tokens: 1000000, output_tokens: 0 }) - 0.2) < 1e-9);
    assert.ok(Math.abs(calculateCost('claude-sonnet-4-6', { cache_creation: { ephemeral_1h_input_tokens: 1000000 }, output_tokens: 0 }) - 6) < 1e-9);
  });

  it('applies long-context and fast-mode prices only where published', () => {
    const big = { input_tokens: 300000, output_tokens: 1000000 };
    assert.ok(Math.abs(calculateCost('claude-sonnet-4-5', big) - (1.8 + 22.5)) < 1e-9);
    assert.ok(Math.abs(calculateCost('claude-opus-4-6', big) - (1.5 + 25)) < 1e-9);
    assert.ok(Math.abs(calculateCost('claude-haiku-5-5', { input_tokens: 200000, output_tokens: 0 }) - 0.1) < 1e-9);
    assert.ok(Math.abs(calculateCost('claude-haiku-5-5', { input_tokens: 100000, output_tokens: 0 }) - 0.01) < 1e-9);
    assert.ok(Math.abs(calculateCost('claude-opus-5-5', { input_tokens: 1000000, output_tokens: 0, speed: 'fast' }) - 8) < 1e-9);
    assert.equal(calculateCost('claude-opus-4-6', { input_tokens: 1, speed: 'fast' }), null);
  });

  it('sends no incremental cost for an unknown model', () => {
    const rec = {
      type: 'assistant', uuid: 'u1', sessionId: 's1', timestamp: '2026-01-01T00:00:00Z',
      message: { id: 'm1', role: 'assistant', model: 'claude-opus-9-9', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 10, output_tokens: 5 } },
    };
    const inc = () => ({ input: 10, output: 5, cache_read: 0, cache_creation: 0, total: 15 });
    const out = transformRecord(rec, inc());
    assert.ok(out.cost_estimate == null);
    assert.ok(out.incremental_cost == null, String(out.incremental_cost));
    const known = transformRecord({ ...rec, message: { ...rec.message, model: 'claude-sonnet-4-6' } }, inc());
    assert.ok(Math.abs(known.incremental_cost - (10 * 3 + 5 * 15) / 1e6) < 1e-12);
  });

  it('prices incremental 1-hour cache writes at the 1-hour rate', () => {
    const rec = {
      type: 'assistant', uuid: 'u1', sessionId: 's1', timestamp: '2026-01-01T00:00:00Z',
      message: { id: 'm1', role: 'assistant', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 1000 } } },
    };
    const out = transformRecord(rec, { input: 0, output: 0, cache_read: 0, cache_creation: 1000, cache_creation_5m: 0, cache_creation_1h: 1000, total: 1000 });
    assert.ok(Math.abs(out.incremental_cost - 1000 * 10 / 1e6) < 1e-12);
  });

  it('a zero-delta record has incremental cost 0, not the whole message again', () => {
    const rec = {
      type: 'assistant', uuid: 'u2', sessionId: 's1', timestamp: '2026-01-01T00:00:00Z',
      message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 100, output_tokens: 50 } },
    };
    const zero = () => ({ input: 0, output: 0, cache_read: 0, cache_creation: 0, total: 0 });
    const out = transformRecord(rec, zero());
    assert.ok(Math.abs(out.cost_estimate - 0.00105) < 1e-12);
    assert.equal(out.incremental_cost, 0);
    const withCost = transformRecord(rec, { ...zero(), cost: 0 });
    assert.equal(withCost.incremental_cost, 0);
    const prev = process.env.ANOSYS_CLAUDE_PIXEL;
    process.env.ANOSYS_CLAUDE_PIXEL = 'false';
    try {
      assert.equal(transformRecord(rec, zero()).cvn12, 0);
      const unknown = transformRecord({ ...rec, message: { ...rec.message, model: 'claude-opus-9-9' } }, zero());
      assert.ok(unknown.cvn12 == null);
    } finally {
      if (prev === undefined) delete process.env.ANOSYS_CLAUDE_PIXEL; else process.env.ANOSYS_CLAUDE_PIXEL = prev;
    }
  });

  it('keeps pricing.json identical to the Python copy', () => {
    const fs = require('fs');
    const path = require('path');
    const py = path.join(__dirname, '..', '..', '..', 'python', 'claude_code', 'src', 'anosys_sdk_claude_code', 'pricing.json');
    if (!fs.existsSync(py)) return;
    assert.equal(fs.readFileSync(path.join(__dirname, '..', 'src', 'pricing.json'), 'utf8'), fs.readFileSync(py, 'utf8'));
  });
});

// ---------------------------------------------------------------------------
// transformRecord — user messages
// ---------------------------------------------------------------------------

describe('mapper.transformRecord — user messages', () => {
  it('extracts user_prompt from string content', () => {
    const r = {
      type: 'user',
      uuid: 'uuid-1',
      sessionId: 'sess-1',
      timestamp: '2024-01-15T12:00:00Z',
      message: { content: 'Hello Claude' },
    };
    const p = transformRecord(r);
    assert.equal(p.event_type, 'claude_code_user');
    assert.equal(p.user_prompt, 'Hello Claude');
    assert.equal(p.event_id, 'uuid-1');
    assert.equal(p.session_id, 'sess-1');
    assert.equal(p.cvs200, 'ClaudeCodeHook');
  });

  it('extracts user_prompt from list content', () => {
    const r = {
      type: 'user',
      uuid: 'uuid-2',
      sessionId: 'sess-1',
      timestamp: '2024-01-15T12:00:00Z',
      message: {
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'image' },
        ],
      },
    };
    const p = transformRecord(r);
    assert.ok(p.user_prompt.includes('Hello'));
    assert.ok(p.user_prompt.includes('[Image Content]'));
  });

  it('handles tool_result content', () => {
    const r = {
      type: 'user',
      uuid: 'uuid-3',
      sessionId: 'sess-1',
      timestamp: '2024-01-15T12:00:00Z',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'file content' }],
      },
    };
    const p = transformRecord(r);
    assert.ok(p.user_prompt.includes('[Tool Result]'));
    assert.equal(p.tool_use_id, 'tu-1');
  });

  it('does not include sentinel U values in output', () => {
    const r = { type: 'user', uuid: 'u1', sessionId: 'sess', timestamp: '2024-01-15T12:00:00Z', message: { content: 'hi' } };
    const p = transformRecord(r);
    for (const v of Object.values(p)) {
      assert.notEqual(String(v), '[object Object]', 'should not have unconverted U sentinel');
    }
  });
});

// ---------------------------------------------------------------------------
// transformRecord — assistant messages
// ---------------------------------------------------------------------------

describe('mapper.transformRecord — assistant messages', () => {
  it('extracts assistant_text and token counts', () => {
    const r = {
      type: 'assistant',
      uuid: 'asst-1',
      sessionId: 'sess-1',
      timestamp: '2024-01-15T12:01:00Z',
      message: {
        id: 'msg_001',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'Sure, here is the answer.' }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    };
    const p = transformRecord(r);
    assert.equal(p.event_type, 'claude_code_assistant');
    assert.equal(p.assistant_text, 'Sure, here is the answer.');
    assert.equal(p.input_tokens, 10);
    assert.equal(p.output_tokens, 5);
    assert.equal(p.primary_model, 'claude-sonnet-4-6');
  });

  it('extracts tool_use from assistant content blocks', () => {
    const r = {
      type: 'assistant',
      uuid: 'asst-2',
      sessionId: 'sess-1',
      timestamp: '2024-01-15T12:01:00Z',
      message: {
        model: 'claude-sonnet-4-6',
        content: [{ type: 'tool_use', id: 'tu-99', name: 'bash', input: { cmd: 'ls' } }],
        usage: { input_tokens: 5, output_tokens: 3 },
      },
    };
    const p = transformRecord(r);
    assert.equal(p.tool_use_id, 'tu-99');
    assert.ok(p.assistant_text.includes('[Tool Use: bash'));
  });

  it('includes thinking blocks in assistant_text', () => {
    const r = {
      type: 'assistant',
      uuid: 'asst-3',
      sessionId: 'sess-1',
      timestamp: '2024-01-15T12:01:00Z',
      message: {
        model: 'claude-sonnet-4-6',
        content: [{ type: 'thinking', thinking: 'Let me consider...' }],
        usage: { input_tokens: 3, output_tokens: 2 },
      },
    };
    const p = transformRecord(r);
    assert.ok(p.has_thinking === true);
    assert.ok(p.assistant_text.includes('thinking'));
  });

  it('uses incremental tokens when provided', () => {
    const r = {
      type: 'assistant', uuid: 'asst-4', sessionId: 'sess-1',
      timestamp: '2024-01-15T12:01:00Z',
      message: { model: 'claude-sonnet-4-6', content: [], usage: { input_tokens: 100, output_tokens: 50 } },
    };
    const inc = { input: 20, output: 10, cache_read: 0, cache_creation: 0, total: 30 };
    const p = transformRecord(r, inc);
    assert.equal(p.incremental_input, 20);
    assert.equal(p.incremental_output, 10);
  });
});

// ---------------------------------------------------------------------------
// transformRecord — system / progress / other types
// ---------------------------------------------------------------------------

describe('mapper.transformRecord — other message types', () => {
  it('handles tombstone type', () => {
    const r = { type: 'tombstone', uuid: 't1', sessionId: 'sess', timestamp: '2024-01-15T12:00:00Z' };
    const p = transformRecord(r);
    assert.ok(p.assistant_text.includes('Tombstone'));
  });

  it('handles summary type', () => {
    const r = { type: 'summary', uuid: 's1', sessionId: 'sess', timestamp: '2024-01-15T12:00:00Z', summary: 'Done.' };
    const p = transformRecord(r);
    assert.equal(p.assistant_text, 'Done.');
    assert.equal(p.user_prompt, '[Session Summary Request]');
  });

  it('handles api_error type', () => {
    const r = { type: 'api_error', uuid: 'e1', sessionId: 'sess', timestamp: '2024-01-15T12:00:00Z', error: { message: 'Rate limit' } };
    const p = transformRecord(r);
    assert.ok(p.assistant_text.includes('[API Error:'));
    assert.ok(p.assistant_text.includes('Rate limit'));
  });

  it('handles progress type', () => {
    const r = {
      type: 'progress', uuid: 'p1', sessionId: 'sess', timestamp: '2024-01-15T12:00:00Z',
      data: { hookName: 'bash', hookEvent: 'start', command: 'ls' },
    };
    const p = transformRecord(r);
    assert.ok(p.assistant_text.includes('[Progress:'));
  });

  it('handles unknown type with fallback', () => {
    const r = { type: 'completely-unknown', uuid: 'u1', sessionId: 'sess', timestamp: '2024-01-15T12:00:00Z' };
    const p = transformRecord(r);
    assert.ok(p.user_prompt.includes('[Unmapped Content for Type:'));
  });
});

// ---------------------------------------------------------------------------
// transformRecord — context_overrides
// ---------------------------------------------------------------------------

describe('mapper.transformRecord — context_overrides', () => {
  it('falls back to context_overrides.sessionId when missing from record', () => {
    const r = { type: 'user', uuid: 'u1', timestamp: '2024-01-15T12:00:00Z', message: { content: 'hi' } };
    const p = transformRecord(r, null, { sessionId: 'ctx-sess' });
    assert.equal(p.session_id, 'ctx-sess');
  });

  it('uses log_index for event_id when no uuid present', () => {
    const r = { type: 'user', sessionId: 'sess', timestamp: '2024-01-15T12:00:00Z', message: { content: 'hi' } };
    const p = transformRecord(r, null, { log_index: 42 });
    assert.ok(p.event_id.includes('42'));
  });

  it('populates is_agent from context_overrides', () => {
    const r = { type: 'user', uuid: 'u1', sessionId: 'sess', timestamp: '2024-01-15T12:00:00Z', message: { content: 'hi' } };
    const p = transformRecord(r, null, { is_agent: true });
    assert.equal(p.is_agent, true);
  });
});

// ---------------------------------------------------------------------------
// INTEGRATION_VERSION
// ---------------------------------------------------------------------------

describe('mapper.INTEGRATION_VERSION', () => {
  it('is a valid semver string', () => {
    assert.match(INTEGRATION_VERSION, /^\d+\.\d+\.\d+$/);
  });
});

// Encryption is tested in anosys-sdk-core and in privacy.test.js
