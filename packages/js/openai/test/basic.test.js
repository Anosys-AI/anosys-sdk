import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { reassign, assign, BASE_KEY_MAPPING, DEFAULT_STARTING_INDICES, OPENAI_KEY_MAPPING, OPENAI_STARTING_INDICES } from '../src/mapping.js';
import { extractSpanInfo } from '../src/hooks.js';
import { anosysLogger } from '../src/decorators.js';

describe('mapping', () => {
  it('assign skips null/undefined', () => {
    const v = {};
    assign(v, 'x', null);
    assign(v, 'y', undefined);
    assert.deepEqual(v, {});
  });

  it('assign preserves numbers', () => {
    const v = {};
    assign(v, 'x', 42);
    assert.equal(v.x, 42);
  });

  it('reassign maps known keys', () => {
    const result = reassign({ source: 'test' }, BASE_KEY_MAPPING, { ...DEFAULT_STARTING_INDICES });
    assert.equal(result.cvs200, 'test');
  });

  it('reassign allocates dynamic CVS slots for unknown keys', () => {
    const result = reassign({ unknown_key: 'hello' }, BASE_KEY_MAPPING, { ...DEFAULT_STARTING_INDICES });
    assert.ok(Object.keys(result).some(k => k.startsWith('cvs1')));
  });
});

describe('hooks.extractSpanInfo', () => {
  it('returns an object with otel_record_type', () => {
    const span = {
      name: 'test-span',
      context: { trace_id: 'abc', span_id: 'def' },
      start_time: new Date().toISOString(),
      end_time: new Date().toISOString(),
      attributes: {},
      status: { status_code: 'OK' },
    };
    const result = extractSpanInfo(span);
    assert.equal(result.otel_record_type, 'AnoSys Trace');
    assert.equal(result.otel_name, 'test-span');
  });

  it('derives gen_ai.usage.total_tokens from input + output when omitted', () => {
    const result = extractSpanInfo({
      name: 'openai.chat',
      context: { trace_id: 'abc', span_id: 'def' },
      attributes: {
        'gen_ai.usage.input_tokens': 112,
        'gen_ai.usage.output_tokens': 102,
      },
      status: { status_code: 'OK' },
    });
    assert.equal(result.gen_ai_usage_input_tokens, 112);
    assert.equal(result.gen_ai_usage_output_tokens, 102);
    assert.equal(result.gen_ai_usage_total_tokens, 214);
  });

  it('puts prompt-cache read tokens in cvn4, as the Claude SDKs do', () => {
    const cases = [
      { 'gen_ai.usage.input_tokens.cache_read': 64 }, // traceAI
      { 'gen_ai.usage.cache_read.input_tokens': 64 }, // GenAI convention
      { 'llm.token_count.prompt_details.cache_read': 64 }, // OpenInference
      { 'output.value': JSON.stringify({ id: 'chatcmpl-1', usage: { prompt_tokens_details: { cached_tokens: 64 } } }) },
      { 'output.value': JSON.stringify({ id: 'resp_1', usage: { input_tokens_details: { cached_tokens: 64 } } }) },
    ];
    for (const attributes of cases) {
      const result = extractSpanInfo({
        name: 'openai.chat', context: { trace_id: 'abc', span_id: 'def' },
        attributes: { 'gen_ai.usage.input_tokens': 94, ...attributes },
      });
      assert.equal(result.cvn4, 64, JSON.stringify(attributes));
      assert.equal(result.gen_ai_usage_input_tokens, 94);
      assert.equal(JSON.parse(result.otel_schema_url)['gen_ai.usage.cache_read.input_tokens'], 'cvn4');
    }
    const none = extractSpanInfo({ name: 'openai.chat', context: {}, attributes: { 'gen_ai.usage.input_tokens': 94 } });
    assert.equal(none.cvn4, undefined);
    // a dynamic number never takes cvn4 (cvn3 is server.port)
    assert.deepEqual(reassign({ 'some.count': 3 }, { ...OPENAI_KEY_MAPPING }, { ...OPENAI_STARTING_INDICES }), { cvn5: 3 });
  });

  it('infers provider from server.address and system from model on OpenRouter', () => {
    const result = extractSpanInfo({
      name: 'chat anthropic/claude-haiku-4.5',
      context: { trace_id: 'abc', span_id: 'def' },
      attributes: {
        'gen_ai.system': 'openai',
        'gen_ai.request.model': 'anthropic/claude-haiku-4.5',
        'server.address': 'openrouter.ai',
      },
      status: { status_code: 'OK' },
    });
    assert.equal(result.cvs14, 'openrouter.ai');
    assert.equal(result.gen_ai_provider_name, 'openrouter');
    assert.equal(result.gen_ai_system, 'anthropic');
    assert.equal(result.cvs200, 'OpenRouterTelemetry');
  });

  it('uses generic OpenAICompatibleTelemetry for custom endpoints', () => {
    const result = extractSpanInfo({
      name: 'chat meta-llama/llama-3.3-70b',
      context: { trace_id: 'abc', span_id: 'def' },
      attributes: {
        'gen_ai.system': 'openai',
        'gen_ai.request.model': 'meta-llama/llama-3.3-70b',
        'server.address': 'vllm.internal',
      },
      status: { status_code: 'OK' },
    });
    assert.equal(result.gen_ai_provider_name, 'openai');
    assert.equal(result.gen_ai_system, 'meta');
    assert.equal(result.cvs200, 'OpenAICompatibleTelemetry');
  });

  it('keeps openai provider and system for standard OpenAI calls', () => {
    const result = extractSpanInfo({
      name: 'chat gpt-4o',
      context: { trace_id: 'abc', span_id: 'def' },
      attributes: {
        'gen_ai.system': 'openai',
        'gen_ai.request.model': 'gpt-4o',
        'server.address': 'api.openai.com',
      },
      status: { status_code: 'OK' },
    });
    assert.equal(result.gen_ai_provider_name, 'openai');
    assert.equal(result.gen_ai_system, 'openai');
    assert.equal(result.cvs200, 'openAI_Traces');
  });

  it('keeps scalar input/output tokens when .cache_read or .reasoning sub-attributes exist', () => {
    const result = extractSpanInfo({
      name: 'openai.chat',
      context: { trace_id: 'abc', span_id: 'def' },
      attributes: {
        'gen_ai.usage.input_tokens': 94,
        'gen_ai.usage.input_tokens.cache_read': 64,
        'gen_ai.usage.output_tokens': 43,
        'gen_ai.usage.output_tokens.reasoning': 0,
      },
      status: { status_code: 'OK' },
    });
    assert.equal(result.gen_ai_usage_input_tokens, 94);
    assert.equal(result.gen_ai_usage_output_tokens, 43);
    assert.equal(result.gen_ai_usage_total_tokens, 137);
  });
});

describe('decorators.anosysLogger', () => {
  it('returns decorated function that runs the original', async () => {
    const fn = anosysLogger('test')(async (x) => x * 2);
    const result = await fn(5).catch(() => null); // may fail to POST in test — that's OK
    assert.equal(result, 10);
  });

  it('propagates errors from wrapped function', async () => {
    const fn = anosysLogger('test')(async () => { throw new Error('boom'); });
    await assert.rejects(fn(), /boom/);
  });
});

import {
  deriveKeys,
  encrypt,
  decrypt,
  encryptPayload,
  getEncryptionKey,
  getTargetColumns,
  ANOSYS_ENCRYPTION_PREFIX,
  DEFAULT_ENCRYPTED_COLUMNS,
} from '../src/encryption.js';

describe('encryption', () => {
  it('re-exports the enc2 implementation from anosys-sdk-core', () => {
    const keys = deriveKeys('YOUR_SECRET_KEY_HERE', 'workspace-123');
    const value = encrypt('Hello from AnoSys Technologies!', keys);
    assert.equal(value, 'enc2:QwYbSu12pZL4oSf17Bb5zJUkGjoRc3wL66HwlsbjlJ5sLJWIHWGlgz7f+PXh4yem/EvB20sQjSg+R4A=');
    assert.equal(decrypt(value, keys), 'Hello from AnoSys Technologies!');
    assert.equal(ANOSYS_ENCRYPTION_PREFIX, 'enc2:');
    assert.ok(DEFAULT_ENCRYPTED_COLUMNS.includes('cvs199'));
  });

  it('encrypts default columns when key is set and leaves others', () => {
    const prev = { key: process.env.ANOSYS_ENCRYPTION_KEY, salt: process.env.ANOSYS_ENCRYPTION_SALT };
    process.env.ANOSYS_ENCRYPTION_KEY = 'pass';
    process.env.ANOSYS_ENCRYPTION_SALT = 'ws';
    try {
      assert.ok(getEncryptionKey());
      const out = encryptPayload({ cvs199: 'raw', session_id: 'sess-1' });
      assert.ok(out.cvs199.startsWith('enc2:'));
      assert.equal(out.session_id, 'sess-1');
      assert.ok(getTargetColumns().has('cvs199'));
    } finally {
      if (prev.key === undefined) delete process.env.ANOSYS_ENCRYPTION_KEY; else process.env.ANOSYS_ENCRYPTION_KEY = prev.key;
      if (prev.salt === undefined) delete process.env.ANOSYS_ENCRYPTION_SALT; else process.env.ANOSYS_ENCRYPTION_SALT = prev.salt;
    }
  });
});

