'use strict';

/**
 * Headers on the app's outgoing calls. AnoSys adds none unless asked to (`xray.init({ propagate: true })`
 * or ANOSYS_PROPAGATE=true), and never changes a propagator the app chose itself.
 */

const { channel } = require('node:diagnostics_channel');
const { otelApi } = require('./suppress.js');

const W3C = 'baggage,traceparent,tracestate';
const created = new WeakSet(); // providers an AnoSys logger registered together with the standard propagator

let asked = null;
/** true, false, or null: as ANOSYS_PROPAGATE says. */
const setPropagation = (on) => { asked = on ?? null; };
const propagates = () => asked ?? ['1', 'true', 'yes', 'on'].includes(String(process.env.ANOSYS_PROPAGATE || '').trim().toLowerCase());

const fields = () => otelApi().propagation.fields().sort().join();

/** The tracer provider in use, or null when there is none yet. */
function activeProvider() {
  const active = otelApi().trace.getTracerProvider();
  const provider = typeof active.getDelegate === 'function' ? active.getDelegate() : active;
  return provider.constructor?.name === 'NoopTracerProvider' ? null : provider;
}

/** `provider.register()`, which leaves propagation alone when there is a provider or propagator already. */
function registerTracerProvider(provider) {
  if (!otelApi()) return provider.register();
  if (activeProvider() || fields()) return provider.register({ propagator: null });
  created.add(provider);
  return provider.register();
}

/** Keep headers off outgoing calls. False when the app propagates on its own; that stays as it is. */
function keepQuiet(provider) {
  if (!fields()) return true; // nothing propagates
  if (!created.has(provider) || fields() !== W3C || channel('undici:request:create').hasSubscribers) return false;
  otelApi().propagation.disable();
  return true;
}

module.exports = { activeProvider, keepQuiet, propagates, registerTracerProvider, setPropagation };
