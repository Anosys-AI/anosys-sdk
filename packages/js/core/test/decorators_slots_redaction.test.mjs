import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import core from '../src/index.js';
import redaction from '../src/redaction.js';

const {
  allocateSlot,
  warnDropped,
  SLOT_LIMITS,
  RESERVED_SLOTS,
  redactPii,
  createDecorators,
  FULL,
  METADATA,
  OFF,
  setSenderPostForTests,
  flushAppRecords,
} = core;
const { REDACTED } = redaction;

describe('slots allocation & exhaustion warnings', () => {
  it('exhausts slots safely and skips reserved slots', () => {
    const used = new Set();
    for (let i = 1; i <= 100; i++) used.add(`cvb${i}`);
    assert.equal(allocateSlot('cvb', 1, used), null);

    // Exhaust cvs up to 197 (198-200 are reserved)
    const cvsUsed = new Set();
    for (let i = 1; i <= 197; i++) cvsUsed.add(`cvs${i}`);
    assert.equal(RESERVED_SLOTS.has('cvs198'), true);
    assert.equal(SLOT_LIMITS.cvs, 200);
    assert.equal(allocateSlot('cvs', 197, cvsUsed), null);

    const prevLog = process.env.ANOSYS_LOG_LEVEL;
    const origWarn = console.warn;
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      process.env.ANOSYS_LOG_LEVEL = 'warn';
      warnDropped('exhausted_test_key_unique', 'cvs');
      warnDropped('exhausted_test_key_unique', 'cvs'); // logged only once
      assert.equal(warnings.length, 1);
    } finally {
      console.warn = origWarn;
      if (prevLog === undefined) delete process.env.ANOSYS_LOG_LEVEL; else process.env.ANOSYS_LOG_LEVEL = prevLog;
    }
  });
});

describe('redaction.redactPii', () => {
  it('redacts emails, phones, SSNs and leaves non-strings untouched', () => {
    assert.equal(redactPii(123), 123);
    const masked = redactPii('Mail me at dev@example.com or 555-234-5678, SSN 123-45-6789');
    assert.ok(!masked.includes('dev@example.com'));
    assert.ok(!masked.includes('555-234-5678'));
    assert.ok(!masked.includes('123-45-6789'));
    assert.ok(masked.includes(REDACTED));

    const onlyEmail = redactPii('dev@example.com 123-45-6789', ['email']);
    assert.ok(!onlyEmail.includes('dev@example.com'));
    assert.ok(onlyEmail.includes('123-45-6789'));
  });
});

describe('decorators full matrix (sync/async/generators/errors/raw)', () => {
  let posted;
  let prevLevel;

  beforeEach(() => {
    prevLevel = process.env.ANOSYS_COLLECTION_LEVEL;
    process.env.ANOSYS_COLLECTION_LEVEL = FULL;
    posted = [];
    setSenderPostForTests(async (url, payload) => {
      posted.push({ url, payload });
      return { status: 200 };
    });
  });

  afterEach(async () => {
    await flushAppRecords();
    setSenderPostForTests(null);
    if (prevLevel === undefined) delete process.env.ANOSYS_COLLECTION_LEVEL; else process.env.ANOSYS_COLLECTION_LEVEL = prevLevel;
  });

  it('logs sync errors, generators, async generators, and anosysRawLogger', async () => {
    const dec = createDecorators();
    await dec.setupApi({ path: 'https://example.invalid/ingest', startingIndices: { string: 50 } });
    assert.equal(dec.getLogApiUrl(), 'https://example.invalid/ingest');

    // Sync error
    const failSync = dec.anosysLogger('sync.err')(() => { throw new Error('sync boom'); });
    assert.throws(() => failSync(), /sync boom/);

    // Function passed directly without source string
    const direct = dec.anosysLogger(function namedDirect(x) { return x + 1; });
    assert.equal(direct(3), 4);

    // Sync generator (string join + error)
    const syncGen = dec.anosysLogger('sync.gen')(function* () { yield 'hi '; yield 'js'; });
    assert.deepEqual([...syncGen()], ['hi ', 'js']);

    const syncGenErr = dec.anosysLogger('sync.genErr')(function* () { yield 1; throw new Error('sgen'); });
    assert.throws(() => [...syncGenErr()], /sgen/);

    // Async generator (string join + error)
    const asyncGen = dec.anosysLogger('async.gen')(async function* () { yield 'a'; yield 'b'; });
    const items = [];
    for await (const x of asyncGen()) items.push(x);
    assert.deepEqual(items, ['a', 'b']);

    const asyncGenErr = dec.anosysLogger('async.genErr')(async function* () { yield 1; throw new Error('agen'); });
    await assert.rejects(async () => {
      for await (const _x of asyncGenErr()) { /* noop */ }
    }, /agen/);

    // Circular raw object error path in anosysRawLogger & logPayload
    const circular = {};
    circular.self = circular;
    const ident = dec.anosysLogger(function ident(x) { return x; });
    await dec.anosysRawLogger(circular);
    assert.equal(ident(circular), circular);

    // Raw logger normal + OFF level
    await dec.anosysRawLogger({ event: 'clicked', count: 1 });
    process.env.ANOSYS_COLLECTION_LEVEL = OFF;
    const beforeOff = posted.length;
    await dec.anosysRawLogger({ event: 'ignored' });
    await flushAppRecords();
    assert.equal(posted.length, beforeOff);

    // Metadata strips output/input
    process.env.ANOSYS_COLLECTION_LEVEL = METADATA;
    assert.equal(direct(5), 6);
    await flushAppRecords();
    const metaPayload = posted[posted.length - 1].payload;
    assert.equal(metaPayload.llm_output, undefined);
  });
});
