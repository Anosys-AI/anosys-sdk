'use strict';

/**
 * xRay: see how an app works, with a few lines in its code — JS port of Python `anosys_sdk_core.xray`.
 *
 *   const { xray } = require('anosys-sdk-core');
 *   xray.init({ appId: '...', service: 'shop' });   // once, before other imports
 *   app.use(xray.middleware());                     // Express, before the routes
 *   const plan = xray.step('agent.support.planner', async (question) => { ... });
 *   xray.decision('fn.refund.check', 'approved');
 *   try { ... } catch (e) { xray.caught(e); ... }  // an error the step hid behind a fallback
 *   for (const page of xray.loop(pages)) { ... }   // counts turns; or xray.measure({ size: rows.length })
 *   xray.outcome({ ok: false, reason: 'wrong_answer' })  // the work was wrong though nothing threw
 *
 * `init` never throws and never changes what the app does. Without an API key, or with
 * ANOSYS_ENABLED=false, everything here does nothing. Only ids, types, statuses and timings are
 * recorded: never arguments, return values, messages, bodies, headers or query strings.
 *
 * Command line: `npx --no-install anosys-xray doctor` and `npx anosys-xray map [file]`.
 */

const { anosysSessionMiddleware } = require('../session.js');
const { routeTemplate } = require('./express.js');
const { cleanId, outcomeLabel, reportedFailure, routeId, stepAttributes } = require('./names.js');
const { caught, handoff, pickup, loop, measure, outcome, result } = require('./notes.js');
const { endScope, flush, openScope, remoteLink, remoteParent, shown, start, state, tell } = require('./runtime.js');

/** Start xRay. Call it once, when the app starts; calling it again changes nothing. True when tracing is on. */
function init(options) {
  try {
    return start(options && typeof options === 'object' ? options : {});
  } catch (e) {
    tell(`xRay is off (${e?.name || 'Error'})`);
    return false;
  }
}

// ── steps ─────────────────────────────────────────────────────────────────────

const isGenerator = (fn) => /GeneratorFunction$/.test(Object.prototype.toString.call(fn).slice(8, -1));

/** A generator whose code runs inside the span, which ends with it. */
function followGenerator(generator, scope) {
  let open = true;
  const end = (options) => { if (open) { open = false; endScope(scope, options); } };
  const note = (result) => { if (result?.done) end(); return result; };
  const fail = (thrown) => { end({ error: { thrown } }); throw thrown; };
  const advance = (method) => (...args) => {
    let result;
    try { result = scope.run(() => generator[method](...args)); } catch (e) { return fail(e); }
    return result instanceof Promise ? result.then(note, fail) : note(result);
  };
  const own = { next: advance('next'), return: advance('return'), throw: advance('throw') };
  return new Proxy(generator, { get: (target, key) => (Object.hasOwn(own, key) ? own[key] : Reflect.get(target, key)) });
}

/**
 * `fn` as one step of the app: a function that works exactly like `fn`.
 * `nodeId` starts with its layer (ui, api, fn, agent, data or ext): `agent.support.planner`.
 *
 * @param {string} nodeId
 * @param {Function} fn sync, async, generator or async generator function
 * @param {{ type?: string, edge?: string, workflow?: string }} [options]
 */
function step(nodeId, fn, options) {
  if (typeof fn !== 'function') return fn;
  let name;
  let attributes;
  try {
    name = cleanId(nodeId);
    attributes = stepAttributes(name, options || {});
  } catch { return fn; }
  return new Proxy(fn, { // keeps the function's name, length and own properties
    apply(target, thisArg, args) {
      const scope = openScope(name, attributes);
      if (!scope) return Reflect.apply(target, thisArg, args);
      let result;
      try {
        result = scope.run(() => Reflect.apply(target, thisArg, args));
      } catch (thrown) {
        endScope(scope, { error: { thrown } });
        throw thrown;
      }
      if (isGenerator(target)) return followGenerator(result, scope);
      // A plain promise only: a query builder or a client library's own promise runs or changes
      // when someone awaits it, so those go back untouched.
      if (result instanceof Promise && result.constructor === Promise && !Reflect.ownKeys(result).some((k) => typeof k === 'string')) {
        return result.then(
          (value) => { endWith(scope, value); return value; },
          (thrown) => { endScope(scope, { error: { thrown } }); throw thrown; },
        );
      }
      endWith(scope, result);
      return result;
    },
  });
}

/** Ends a step that returned: as failed when its result says so (see reportedFailure). */
function endWith(scope, value) {
  const failure = reportedFailure(value);
  endScope(scope, failure ? { failed: true, attributes: failure } : undefined);
}

/** Which way the code went: a short label such as `'approved'`, never data. */
function decision(nodeId, outcome) {
  try {
    const name = cleanId(nodeId);
    const scope = openScope(name, {
      ...stepAttributes(name, { type: 'decision', edge: 'conditional' }), 'anosys.condition': outcomeLabel(outcome),
    });
    if (scope) endScope(scope);
  } catch { /* telemetry only */ }
}

// ── requests ──────────────────────────────────────────────────────────────────

/** Express / Connect: `app.use(xray.middleware())` before the routes. Also links the web session. */
function middleware() {
  const session = anosysSessionMiddleware();
  return function anosysXray(req, res, next) {
    return session(req, res, () => {
      // a request that carries a W3C traceparent continues the caller's trace (see remoteParent)
      // (a caller that did not sample its trace: a trace of its own, linked to the caller's span)
      const header = req?.headers?.traceparent;
      const parent = header ? remoteParent(header, req.headers.tracestate) : null;
      const link = header && !parent ? remoteLink(header, req.headers.tracestate) : null;
      const scope = openScope('api.request', { ...stepAttributes('api.request', { type: 'endpoint' }), 'http.request.method': String(req?.method || 'GET').slice(0, 16) }, true, parent, link ? [link] : null);
      if (!scope) return next();
      let open = true;
      const end = () => {
        if (!open) return;
        open = false;
        let attributes = {};
        let failed = false;
        try {
          const template = routeTemplate(req);
          const name = shown(routeId(req.method, template));
          const status = res.headersSent ? res.statusCode : null; // null: the client left first
          failed = status >= 500;
          scope.span.updateName(name);
          attributes = {
            'anosys.node_id': name,
            'http.route': state.maskKey === null ? template : null,
            'http.response.status_code': status,
            'error.type': failed ? String(status) : null,
          };
        } catch { /* keep the span without its route */ }
        endScope(scope, { failed, attributes });
      };
      try { res.once('finish', end); res.once('close', end); } catch { end(); }
      return scope.run(() => next());
    });
  };
}

module.exports = { init, step, decision, caught, measure, loop, handoff, pickup, result, outcome, middleware, flush };
