// Provider / model-family / source-tag resolution for OpenAI-compatible endpoints.
// One mocked span per vendor and model family; the same table drives the Python test.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { extractSpanInfo } from '../src/hooks.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CASES = JSON.parse(readFileSync(path.join(here, 'provider_cases.json'), 'utf8'));

function span(c) {
  const attributes = {
    'gen_ai.system': 'openai',
    'gen_ai.request.model': c.model,
    'gen_ai.usage.input_tokens': 11,
    'gen_ai.usage.output_tokens': 7,
  };
  if (c.host) attributes['server.address'] = c.host;
  return {
    name: `chat ${c.model}`,
    context: { trace_id: 't', span_id: 's' },
    attributes,
    status: { status_code: 'OK' },
  };
}

describe('provider, model family and source tag per vendor (JS)', () => {
  for (const c of CASES) {
    it(c.id, () => {
      const r = extractSpanInfo(span(c));
      assert.equal(r.gen_ai_provider_name, c.provider, 'provider');
      assert.equal(r.gen_ai_system, c.system, 'system');
      assert.equal(r.cvs200, c.tag === 'DEFAULT' ? 'openAI_Traces' : c.tag, 'source tag');
      if (c.expect_host) assert.equal(r.cvs14, c.expect_host, 'server.address');
      assert.equal(r.gen_ai_usage_total_tokens, 18, 'total tokens');
    });
  }
});

describe('token counts', () => {
  const base = { name: 'chat gpt-4o', context: { trace_id: 't', span_id: 's' }, status: { status_code: 'OK' } };

  it('total is derived when only input and output are reported', () => {
    const r = extractSpanInfo({ ...base, attributes: { 'gen_ai.usage.input_tokens': 5, 'gen_ai.usage.output_tokens': 3 } });
    assert.equal(r.gen_ai_usage_total_tokens, 8);
  });

  it('cache and reasoning sub-attributes do not erase the scalar counts', () => {
    const r = extractSpanInfo({ ...base, attributes: {
      'gen_ai.usage.input_tokens': 94,
      'gen_ai.usage.input_tokens.cache_read': 64,
      'gen_ai.usage.output_tokens': 43,
      'gen_ai.usage.output_tokens.reasoning': 12,
    } });
    assert.equal(r.gen_ai_usage_input_tokens, 94);
    assert.equal(r.gen_ai_usage_output_tokens, 43);
    assert.equal(r.gen_ai_usage_total_tokens, 137);
  });

  it('legacy llm.token_count fields are used when gen_ai usage is absent', () => {
    const r = extractSpanInfo({ ...base, attributes: {
      'llm.token_count.prompt_tokens': 20,
      'llm.token_count.completion_tokens': 10,
      'llm.token_count.total_tokens': 30,
    } });
    assert.equal(r.gen_ai_usage_input_tokens, 20);
    assert.equal(r.gen_ai_usage_output_tokens, 10);
    assert.equal(r.gen_ai_usage_total_tokens, 30);
  });

  it('no usage at all leaves the token fields empty instead of 0', () => {
    const r = extractSpanInfo({ ...base, attributes: { 'gen_ai.request.model': 'gpt-4o' } });
    assert.equal(r.gen_ai_usage_input_tokens ?? null, null);
    assert.equal(r.gen_ai_usage_total_tokens ?? null, null);
  });
});
