'use strict';

/**
 * Session propagation: link a web session to the backend work it triggers — JS port of
 * Python `anosys_sdk_core/session.py`.
 *
 * The Anosys web pixel (1.0.5+) adds `baggage: anosys.app_session=<sid>` to the app's own
 * requests. This module carries that session id from the request to every span it produces:
 *
 * - `anosysSessionMiddleware()` (Express / Connect style) or `withSession(sid, fn)` puts the
 *   session in the request's async context. Apps with OpenTelemetry HTTP instrumentation get
 *   the baggage extracted by OTel itself; the middleware is still safe to add.
 * - `AnosysSessionSpanProcessor` sets `anosys.app_session` on every span started while a
 *   session is in context. Every Anosys logger registers it.
 *
 * The id is the pixel's random, rotating session id: an identifier, never content. Values
 * that are not `[A-Za-z0-9-]{8,64}` are ignored.
 */

const { AsyncLocalStorage } = require('node:async_hooks');

const { propagates } = require('./propagation.js');

const SESSION_KEY = 'anosys.app_session';
const BAGGAGE_HEADER = 'baggage';
const LEGACY_HEADER = 'x-anosys-session';
const SESSION_RE = /^[A-Za-z0-9-]{8,64}$/;

const _store = new AsyncLocalStorage();

let _otelApi;
function otelApi() {
  if (_otelApi === undefined) {
    try { _otelApi = require('@opentelemetry/api'); } catch (e) { _otelApi = null; }
  }
  return _otelApi;
}

/** `value` when it is a well-formed session id, else null. */
function validSession(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return SESSION_RE.test(v) ? v : null;
}

/** The `anosys.app_session` entry of a W3C Baggage header, validated, or null. */
function parseBaggage(header) {
  if (!header) return null;
  const text = Array.isArray(header) ? header.join(',') : String(header);
  for (const member of text.split(',')) {
    const eq = member.indexOf('=');
    if (eq < 0) continue;
    if (member.slice(0, eq).trim() === SESSION_KEY) return validSession(member.slice(eq + 1).split(';')[0]);
  }
  return null;
}

/** The session carried by a request: the baggage entry first, then `X-Anosys-Session`. */
function sessionFromHeaders(baggage = null, legacy = null) {
  return parseBaggage(baggage) || validSession(Array.isArray(legacy) ? legacy[0] : legacy);
}

const contextKey = (api) => api.createContextKey(SESSION_KEY); // the same key for every call

function otelBaggageSession(ctx) {
  const api = otelApi();
  if (!api) return null;
  try {
    const context = ctx || api.context.active();
    const own = validSession(context.getValue(contextKey(api)));
    if (own) return own;
    const bag = api.propagation.getBaggage(context);
    const entry = bag && bag.getEntry(SESSION_KEY);
    return entry ? validSession(entry.value) : null;
  } catch (e) { return null; }
}

/** The session in the current async context (ours, or OTel baggage), or null. */
function currentSession(ctx = null) {
  return _store.getStore() || otelBaggageSession(ctx);
}

/** Run `fn` with `sessionId` in context: spans started inside carry it. */
function withSession(sessionId, fn) {
  const sid = validSession(sessionId);
  if (!sid) return fn();
  const api = otelApi();
  const run = () => _store.run(sid, fn);
  if (!api) return run();
  let context;
  try {
    context = api.context.active().setValue(contextKey(api), sid);
    const bag = api.propagation.getBaggage(context);
    if (propagates()) { // other services get the session too
      context = api.propagation.setBaggage(context, (bag || api.propagation.createBaggage()).setEntry(SESSION_KEY, { value: sid }));
    } else if (bag?.getEntry(SESSION_KEY)) { // put there by OTel HTTP instrumentation
      context = api.propagation.setBaggage(context, bag.removeEntry(SESSION_KEY));
    }
  } catch (e) { return run(); }
  return api.context.with(context, run);
}

/** Run `fn` outside any request: background work must not inherit the session of whoever woke it. */
function withoutSession(fn) {
  const api = otelApi();
  const run = () => _store.run(undefined, fn);
  return api ? api.context.with(api.ROOT_CONTEXT, run) : run();
}

/**
 * Express / Connect middleware: `app.use(anosysSessionMiddleware())`.
 * For other servers call `withSession(sessionFromHeaders(baggage, legacy), handler)`.
 */
function anosysSessionMiddleware() {
  return function anosysSession(req, res, next) {
    let sid = null;
    try {
      const h = (req && req.headers) || {};
      sid = sessionFromHeaders(h[BAGGAGE_HEADER], h[LEGACY_HEADER]);
    } catch (e) { sid = null; }
    return withSession(sid, () => next());
  };
}

/** Sets `anosys.app_session` on every span started while a session is in context. */
class AnosysSessionSpanProcessor {
  onStart(span, parentContext) {
    try {
      const attrs = (span && span.attributes) || {};
      if (attrs[SESSION_KEY]) return;
      const sid = currentSession(parentContext);
      if (sid && typeof span.setAttribute === 'function') span.setAttribute(SESSION_KEY, sid);
    } catch (e) { /* never break span creation */ }
  }
  onEnding() {}
  onEnd() {}
  forceFlush() { return Promise.resolve(); }
  shutdown() { return Promise.resolve(); }
}

module.exports = {
  SESSION_KEY,
  AnosysSessionSpanProcessor,
  anosysSessionMiddleware,
  currentSession,
  parseBaggage,
  sessionFromHeaders,
  validSession,
  withSession,
  withoutSession,
};
