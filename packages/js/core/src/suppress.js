'use strict';

/**
 * Run the SDK's own network calls with OpenTelemetry tracing off — JS port of Python
 * `util/suppress.py`. An application that instruments its HTTP client would otherwise
 * record every upload to AnoSys as a span, and then upload that span too.
 */

const { createRequire } = require('node:module');
const path = require('node:path');

const here = createRequire(__filename);

/** An optional package: ours, or the app's own copy. null when it is not installed. */
function optional(name) {
  for (const from of [() => here, () => createRequire(path.join(process.cwd(), 'package.json'))]) {
    try { return from()(name); } catch { /* next */ }
  }
  return null;
}

let api;
function otelApi() {
  if (api === undefined) api = optional('@opentelemetry/api');
  return api;
}

/** Run `fn` (sync or async); no OpenTelemetry instrumentation records a span for it. */
function suppressed(fn) {
  const otel = otelApi();
  if (!otel) return fn();
  let context;
  try {
    // the key @opentelemetry/core's suppressTracing sets
    const key = otel.createContextKey('OpenTelemetry SDK Context Key SUPPRESS_TRACING');
    context = otel.context.active().setValue(key, true);
  } catch { return fn(); }
  return otel.context.with(context, fn);
}

module.exports = { optional, otelApi, suppressed };
