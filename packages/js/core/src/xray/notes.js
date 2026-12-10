'use strict';

/** `caught`, `measure` and `loop`: facts about the step running now, as counts and class names only — JS port of Python `xray/_notes.py`. */

const { otelApi } = require('../suppress.js');
const { state } = require('./runtime.js');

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

/** The class name of an error (or of an error class), or null; never its message. */
function cleanType(error) {
  const name = typeof error === 'function' ? error.name : (error instanceof Error ? error.constructor?.name : null);
  return typeof name === 'string' && TYPE.test(name) ? name : null;
}

/**
 * The step caught an error and carried on (a fallback, a default value, an empty answer). Call it in
 * the `catch` block. The step still ends as OK, but is counted as having hidden an error. Only the
 * error's class name is kept, never its message.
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

/** A job, message or task id as a short keyed hash: the two ends match, the id itself never leaves. */
function handoffToken(id, span) {
  if (id === null || id === undefined || (typeof id !== 'string' && typeof id !== 'number' && typeof id !== 'bigint')) return null;
  const text = String(id);
  if (!text || text.length > 512) return null;
  const appId = String(span?.attributes?.['anosys.app_id'] || process.env.ANOSYS_APP_ID || '');
  return require('node:crypto').createHmac('sha256', appId).update(text).digest('hex').slice(0, 16);
}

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

module.exports = { caught, cleanType, handoff, handoffToken, loop, measure, pickup };
