import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ownsSpan } from '../src/capture.js';

let n = 0;
const span = (attributes) => { const id = String(++n); return { attributes, spanContext: () => ({ traceId: 't1', spanId: id }) }; };

describe('App Graph checkpoints (anosys.node_id)', () => {
  it('are claimed by one exporter and stay with it', () => {
    const s = span({ 'anosys.node_id': 'api.orders.create' });
    const a = {};
    const b = {};
    assert.equal(ownsSpan(s, false, a), true);
    assert.equal(ownsSpan(s, false, b), false);
    assert.equal(ownsSpan(s, true, b), false);
    assert.equal(ownsSpan(s, false, a), true);
  });

  it('leave every other span to the integration rule; a session alone never selects one', () => {
    for (const attrs of [{}, { 'anosys.app_session': '093a21d9-f8cc' }, { 'anosys.node_id': 'llm.x', 'gen_ai.system': 'openai' }]) {
      assert.equal(ownsSpan(span(attrs), false, {}), false);
      assert.equal(ownsSpan(span(attrs), true, {}), true);
    }
  });
});
