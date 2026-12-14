'use strict';

/** `caught`, `measure` and `loop`: facts about the step running now, as counts and class names only — JS port of Python `xray/_notes.py`. */

const { otelApi } = require('../suppress.js');
const { state } = require('./runtime.js');
const { outcomeLabel } = require('./names.js');

const TYPE = /^[A-Za-z_$][A-Za-z0-9_$]{0,99}$/;

/** The open span to add to, or null when xRay is off or no span is open. */
function current() {
  if (!state.tracer) return null;
  try {
    const span = otelApi().trace.getActiveSpan();
    return span && span.isRecording() ? span : null;
  } catch { return null; }
}

const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0
  ? Math.floor(Math.min(value, Number.MAX_SAFE_INTEGER)) : null);

function add(span, key, amount) {
  const before = Number(span.attributes?.[key]) || 0;
  span.setAttribute(key, Math.min(before + amount, Number.MAX_SAFE_INTEGER));
}

/**
 * The class name of an error (or of an error class), or a type name given as text such as
 * `'EmbedTimeout'`, or null; never a message (text that is not a plain name is left out).
 */
function cleanType(error) {
  let name = null;
  if (typeof error === 'string') name = error;
  else if (typeof error === 'function') name = error.name;
  else if (error instanceof Error) name = error.constructor?.name;
  return typeof name === 'string' && TYPE.test(name) ? name : null;
}

/**
 * The step caught an error and carried on (a fallback, a default value, an empty answer). Call it in
 * the `catch` block. The step still ends as OK, but is counted as having hidden an error. Only the
 * error's class name is kept, never its message. A type name given as text,
 * `xray.caught('EmbedTimeout')`, is kept the same way when it is a plain name: pass only a type
 * name, never a value such as a user or order id, which would be kept as the type.
 */
function caught(error) {
  try {
    const span = current();
    if (!span) return;
    add(span, 'anosys.swallowed_count', 1);
    const name = cleanType(error);
    if (name) span.setAttribute('anosys.swallowed_type', name);
  } catch { /* telemetry only */ }
}

/**
 * How much the step worked on: `size` (items, rows, characters) and `iterations` (loop turns,
 * retries). Counts only; repeated `iterations` add up, the last `size` wins.
 */
function measure({ size, iterations } = {}) {
  try {
    const span = current();
    if (!span) return;
    if (count(size) !== null) span.setAttribute('anosys.size', count(size));
    if (count(iterations) !== null) add(span, 'anosys.iterations', count(iterations));
  } catch { /* telemetry only */ }
}

/**
 * `for (const item of xray.loop(items))` counts the turns on the step running now, as one number,
 * and records the length of an array (or size of a Map or Set) as its size. Yields the items unchanged.
 */
function* loop(items) {
  const span = current();
  if (!span) { yield* items; return; }
  const size = Array.isArray(items) ? items.length : (items instanceof Map || items instanceof Set ? items.size : null);
  let turns = 0;
  try {
    for (const item of items) {
      turns += 1;
      yield item;
    }
  } finally {
    try {
      if (size !== null) span.setAttribute('anosys.size', size);
      add(span, 'anosys.iterations', turns);
    } catch { /* telemetry only */ }
  }
}

/**
 * The key of handoff and result hashes: ANOSYS_MASK_KEY when set (a secret, so the hash of a short
 * or guessable id can't be reversed by whoever sees the app id), else the app id given to
 * `xray.init` (or ANOSYS_APP_ID), else the app id on the app's own OpenTelemetry resource. The same
 * whichever tracer provider is in use, so both ends of a handoff, and both languages, make the same
 * hash; services that hand work to each other need the same ANOSYS_MASK_KEY.
 */
function hashKey(span) {
  const secret = String(process.env.ANOSYS_MASK_KEY || '').trim();
  return String(secret || state.appId || span?.resource?.attributes?.['anosys.app_id'] || process.env.ANOSYS_APP_ID || '');
}

/** HMAC-SHA256 of the id, keyed with `key`, as its first 16 hex digits; null for an id that can't be one. */
function keyedToken(key, id) {
  if (id === null || id === undefined || (typeof id !== 'string' && typeof id !== 'number' && typeof id !== 'bigint')) return null;
  const text = String(id);
  if (!text || text.length > 512) return null;
  return require('node:crypto').createHmac('sha256', String(key)).update(text).digest('hex').slice(0, 16);
}

/** A job, message or task id as a short keyed hash: the two ends match, the id itself never leaves. */
const handoffToken = (id, span) => keyedToken(hashKey(span), id);

/**
 * The step hands work to something that runs it later (a job queue, a message, a scheduled task).
 * Call `xray.handoff(jobId)` where the work is queued and `xray.pickup(jobId)` in the step that runs
 * it: xRay then shows work that was queued and never started, and how long it waited. The id is
 * kept only as a keyed hash.
 */
function handoff(id) {
  try {
    const span = current();
    const token = span && handoffToken(id, span);
    if (token) span.setAttribute('anosys.handoff_out', token);
  } catch { /* telemetry only */ }
}

/** The step runs work that `xray.handoff(id)` queued earlier (see handoff). */
function pickup(id) {
  try {
    const span = current();
    const token = span && handoffToken(id, span);
    if (token) span.setAttribute('anosys.handoff_in', token);
  } catch { /* telemetry only */ }
}

/** A short reason label such as `'wrong_answer'`, or null; anything that could be data is left out. */
function reasonLabel(reason) {
  if (reason === null || reason === undefined) return null;
  const label = outcomeLabel(reason);
  return label === 'other' || label === 'none' ? null : label;
}

/**
 * The step produced a result (an answer, a saved record, a generated file) that may be judged
 * later: `xray.result(answerId)`. Pair it with `xray.outcome({ ok: false, of: answerId })` where
 * the verdict arrives. The id is kept only as a keyed hash.
 */
function result(id) {
  try {
    const span = current();
    const token = span && handoffToken(id, span);
    if (token) span.setAttribute('anosys.result_ref', token);
  } catch { /* telemetry only */ }
}

/**
 * Whether the work was right, which a step can know without anything throwing: a check found
 * the answer wrong or out of date, a user corrected it, an evaluation rejected it.
 *
 *   xray.outcome({ ok: false, reason: 'wrong_answer' })        // about the step running now: it ends as failed
 *   xray.outcome({ ok: false, reason: 'corrected', of: id })   // about an earlier xray.result(id), maybe in another request
 *
 * `reason` is a short code-level label; `ok` defaults to false. Only labels and keyed hashes are kept.
 */
function outcome({ ok = false, reason = null, of = undefined } = {}) {
  try {
    const span = current();
    if (!span) return;
    const verdict = ok === true ? 'good' : 'bad';
    const label = reasonLabel(reason);
    if (of !== undefined) {
      const token = handoffToken(of, span);
      if (!token) return;
      span.setAttribute('anosys.feedback_for', token);
      span.setAttribute('anosys.feedback', verdict);
      if (label) span.setAttribute('anosys.feedback_reason', label);
      return;
    }
    if (span.attributes?.['anosys.verdict'] === 'bad' && verdict === 'good') return; // a bad verdict stays
    span.setAttribute('anosys.verdict', verdict);
    if (label) span.setAttribute('anosys.verdict_reason', label);
  } catch { /* telemetry only */ }
}

module.exports = { caught, cleanType, handoff, handoffToken, hashKey, keyedToken, loop, measure, outcome, pickup, result };
