import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { contentFingerprint, finalizeAppRecord, prepareAppRecord, resolveAppLevel, appConsentValue } from '../src/capture.js';

const SPAN = {
  otel_trace_id: 't1', otel_name: 'chat', gen_ai_request_model: 'gpt-5',
  gen_ai_usage_input_tokens: 12, cvb2: false,
  llm_input: 'my secret prompt', llm_output: 'answer',
  gen_ai_input_messages: [{ role: 'user', content: 'hi' }],
  cvs199: '{raw}', cvs105: 'dynamic text', cvs200: 'openAI_Traces', consent: 'stale',
};

describe('unified capture control', () => {
  let dir;
  beforeEach(() => {
    for (const v of ['ANOSYS_DISABLE', 'ANOSYS_COLLECTION_LEVEL', 'ANOSYS_ENCRYPTION_KEY']) delete process.env[v];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anosys-capture-'));
  });

  it('defaults to full and follows the precedence', () => {
    assert.deepEqual(resolveAppLevel(null, dir), { level: 'full', source: 'default' });
    process.env.ANOSYS_COLLECTION_LEVEL = 'metadata';
    assert.deepEqual(resolveAppLevel(null, dir), { level: 'metadata', source: 'ANOSYS_COLLECTION_LEVEL' });
    assert.deepEqual(resolveAppLevel(true, dir), { level: 'full', source: 'argument' });
    fs.writeFileSync(path.join(dir, '.anosys'), 'level=metadata\n');
    assert.deepEqual(resolveAppLevel(true, dir), { level: 'metadata', source: '.anosys' });
    process.env.ANOSYS_DISABLE = '1';
    assert.equal(resolveAppLevel(true, dir).level, 'off');
  });

  it('metadata keeps numbers, flags and allow-listed strings only', () => {
    assert.deepEqual(finalizeAppRecord(SPAN, 'metadata'), {
      otel_trace_id: 't1', otel_name: 'chat', gen_ai_request_model: 'gpt-5',
      gen_ai_usage_input_tokens: 12, cvb2: false, cvs200: 'openAI_Traces', cvs198: 'metadata;app',
      // fingerprints of the prompt: sha256('[{"content":"hi","role":"user"}]')[:32] and its length
      cvs197: '{"anosys.input_chars":"32","anosys.prompt_hash":"4e79873118cd9be7a1f0308b9cd77295"}',
    });
    assert.deepEqual(finalizeAppRecord({ cvs78: 'triage', llm_input: 'x' }, 'metadata', ['cvs78']),
      { cvs78: 'triage', cvs198: 'metadata;app' });
  });

  it('prompt fingerprints are hashes, of model calls only', () => {
    const found = contentFingerprint({
      gen_ai_request_model: 'gpt-5', llm_input: 'summarize the ticket', gen_ai_system_instructions: 'You are a support agent.',
    });
    assert.deepEqual(Object.keys(found).sort(), ['anosys.input_chars', 'anosys.prompt_hash', 'anosys.system_hash']);
    assert.equal(found['anosys.input_chars'], '20');
    assert.equal(found['anosys.prompt_hash'].length, 32);
    assert.doesNotMatch(JSON.stringify(found), /ticket|support/);
    // the same prompt, however its JSON is spaced or ordered, has the same hash
    assert.deepEqual(
      contentFingerprint({ llm_model: 'm', gen_ai_input_messages: '[{"role": "user", "content": "hi"}]' }),
      contentFingerprint({ llm_model: 'm', gen_ai_input_messages: [{ content: 'hi', role: 'user' }] }),
    );
    assert.deepEqual(contentFingerprint({ llm_input: 'jane@example.com' }), {}); // function arguments, not a prompt
  });

  it('structural keys survive metadata within their rules', () => {
    const attributes = {
      'anosys.node_id': 'api.orders.post_pay', 'anosys.sharing_mode': 'structure',
      'anosys.signature': `(order_id: str, ${'x'.repeat(300)})`, 'anosys.code_ref': 'app/orders.py:12',
      'anosys.condition': 'c'.repeat(250), 'anosys.fault_test': true, 'http.status_code': 404,
      'gen_ai.prompt.name': 'a prompt with spaces',
    };
    const out = finalizeAppRecord({ cvs18: JSON.stringify(attributes), llm_input: 'x' }, 'metadata');
    const structural = JSON.parse(out.cvs197);
    assert.equal(structural['anosys.signature'].length, 300);
    assert.equal(structural['anosys.condition'].length, 200);
    assert.equal(structural['anosys.fault_test'], 'true');
    assert.equal(structural['http.status_code'], '404');
    assert.equal(structural['anosys.code_ref'], undefined); // structure sharing: file paths stay home
    assert.equal(structural['gen_ai.prompt.name'], undefined); // not a code-level name
    const full = finalizeAppRecord({ cvs18: JSON.stringify({ ...attributes, 'anosys.sharing_mode': 'full' }) }, 'metadata');
    assert.equal(JSON.parse(full.cvs197)['anosys.code_ref'], 'app/orders.py:12');
  });

  it('full keeps content, off sends nothing, labels never claim policy acceptance', () => {
    const full = finalizeAppRecord(SPAN, 'full');
    assert.equal(full.llm_input, 'my secret prompt');
    assert.equal(full.cvs198, 'full;app');
    assert.equal(full.consent, undefined);
    assert.equal(finalizeAppRecord(SPAN, 'off'), null);
    assert.equal(prepareAppRecord(SPAN, 'off'), null);
    assert.ok(appConsentValue('full').endsWith(';app'));
  });

  it('encrypts after filtering', () => {
    process.env.ANOSYS_ENCRYPTION_KEY = 'pass';
    process.env.ANOSYS_ENCRYPTION_SALT = 'ws';
    const out = prepareAppRecord(SPAN, 'full');
    assert.ok(out.llm_input.startsWith('enc2:'));
    assert.equal(out.cvs198, 'full;app');
    delete process.env.ANOSYS_ENCRYPTION_SALT;
  });
});

describe('prompt fingerprints with field encryption', () => {
  it('use the workspace keys when ANOSYS_ENCRYPTION_KEY is set (same values as Python)', () => {
    const call = { llm_model: 'm', gen_ai_input_messages: [{ content: 'hi', role: 'user' }], gen_ai_system_instructions: 'Be brief.' };
    const saved = { key: process.env.ANOSYS_ENCRYPTION_KEY, salt: process.env.ANOSYS_ENCRYPTION_SALT };
    try {
      delete process.env.ANOSYS_ENCRYPTION_KEY;
      const plain = contentFingerprint(call);
      assert.equal(plain['anosys.prompt_hash'], '4e79873118cd9be7a1f0308b9cd77295');
      process.env.ANOSYS_ENCRYPTION_KEY = 'test-passphrase';
      process.env.ANOSYS_ENCRYPTION_SALT = 'ws-salt';
      const keyed = contentFingerprint(call);
      assert.equal(keyed['anosys.prompt_hash'], '98e3cbcc3e4d355e7adde7afb4f6a12d');
      assert.equal(keyed['anosys.system_hash'], 'd1b089010029a37cd525596c37894c2c');
      assert.equal(keyed['anosys.input_chars'], plain['anosys.input_chars']);
      assert.deepEqual(contentFingerprint(call), keyed);
      process.env.ANOSYS_ENCRYPTION_SALT = 'other-workspace';
      assert.ok(![keyed['anosys.prompt_hash'], plain['anosys.prompt_hash']].includes(contentFingerprint(call)['anosys.prompt_hash']));
    } finally {
      if (saved.key === undefined) delete process.env.ANOSYS_ENCRYPTION_KEY; else process.env.ANOSYS_ENCRYPTION_KEY = saved.key;
      if (saved.salt === undefined) delete process.env.ANOSYS_ENCRYPTION_SALT; else process.env.ANOSYS_ENCRYPTION_SALT = saved.salt;
    }
  });
});
