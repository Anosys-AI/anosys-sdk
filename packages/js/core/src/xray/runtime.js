'use strict';

/** Start-up, kill switch and spans — JS port of Python `xray/_runtime.py`. */

const { randomBytes } = require('node:crypto');

const { currentAppLevel } = require('../capture.js');
const { createLogger, isDryRun } = require('../config.js');
const { activeProvider, propagates, setPropagation } = require('../propagation.js');
const { appSwitch } = require('../privacy.js');
const { AnosysSessionSpanProcessor } = require('../session.js');
const { optional, otelApi } = require('../suppress.js');
const { errorCode, mask } = require('./names.js');

const log = createLogger('xray');
const ENVS = { production: 'prod', development: 'dev', stage: 'staging' };
const VERSION_VARS = ['ANOSYS_SERVICE_VERSION', 'GIT_SHA', 'GIT_COMMIT', 'SOURCE_VERSION', 'HEROKU_SLUG_COMMIT',
  'RENDER_GIT_COMMIT', 'RAILWAY_GIT_COMMIT_SHA', 'VERCEL_GIT_COMMIT_SHA', 'K_REVISION'];
// These OpenTelemetry releases work together; the newest ones of each package do not
const INSTALL = 'npm install @opentelemetry/api@1.9 @opentelemetry/sdk-trace-node@2';
const INSTALL_CLIENTS = 'npm install @opentelemetry/instrumentation-http@0.223 @opentelemetry/instrumentation-undici@0.33';

const state = { tracer: null, processor: null, maskKey: null, open: new Set() }; // open: steps not ended yet
const told = new Set();

const env = (name) => String(process.env[name] || '').trim();

/** ANOSYS_ENABLED=false, ANOSYS_DISABLE=1, or collection level off. */
function switchedOff() {
  try { return currentAppLevel().level === 'off'; } catch { return false; }
}

const hasKey = () => isDryRun() || Boolean(env('ANOSYS_API_KEY') || env('ANOSYS_API_URL'));

/** Log one line, once per process. */
function tell(message, level = 'warn') {
  if (told.has(message)) return;
  told.add(message);
  log[level](message);
}

function serviceVersion() {
  for (const name of VERSION_VARS) if (env(name)) return env(name).slice(0, 64);
  return null;
}

function environment(value) {
  const text = String(value || env('ANOSYS_ENV') || 'dev').trim().toLowerCase();
  return (Object.hasOwn(ENVS, text) ? ENVS[text] : text).slice(0, 32);
}

const maskKeyFor = (appId) => env('ANOSYS_MASK_KEY') || (appId ? String(appId) : null);

/** `realId` as it is sent: itself, or its alias in masked sharing. */
const shown = (realId, workflow = false) => (state.maskKey === null ? realId : mask(realId, state.maskKey, workflow));

function resourceOf({ appId, service, env: name, sharing = 'structure', level = 'minimal' }) {
  const values = {
    'service.name': service || env('OTEL_SERVICE_NAME'),
    'service.version': serviceVersion(),
    'anosys.env': environment(name),
    'anosys.app_id': appId || env('ANOSYS_APP_ID'),
    'anosys.mode': 'live',
    'anosys.instrumentation_level': level,
    'anosys.sharing_mode': sharing,
    'anosys.fault_test': faultTest() ? 'true' : null,
  };
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v).map(([k, v]) => [k, String(v).slice(0, 128)]));
}

/** ANOSYS_FAULT_TEST=1: failures in this run are forced on purpose; kept out of error rates and latency. */
const faultTest = () => ['1', 'true', 'yes', 'on'].includes(env('ANOSYS_FAULT_TEST').toLowerCase());

/** The worker thread that runs a step (0: the main thread). */
const lane = () => ({ 'thread.id': require('node:worker_threads').threadId });

function start(options) {
  if (switchedOff()) { tell('xRay is switched off', 'info'); return false; }
  if (!hasKey()) { tell('xRay is off: ANOSYS_API_KEY is not set', 'info'); return false; }
  return state.tracer ? true : setUp(resourceOf(options), options.propagate);
}

function setUp(resource, propagate) {
  const api = otelApi();
  const base = optional('@opentelemetry/sdk-trace-base');
  const node = optional('@opentelemetry/sdk-trace-node');
  if (!api || !(base || node)) { tell(`xRay is off: run ${INSTALL}`); return false; }
  if (!resource['anosys.app_id']) tell('xRay: no appId given; spans are not tied to an app');
  const { XrayExporter, XrayProcessor, TRACER_NAME, enableInstrumentations } = require('./export.js');
  const exporter = new XrayExporter(resource);
  const processor = new XrayProcessor(exporter, resource, (base || node).BatchSpanProcessor);
  // the session first: its attribute is on the span before anything reads it
  const processors = [new AnosysSessionSpanProcessor(), processor];

  setPropagation(propagate);
  let provider = activeProvider();
  const attached = provider?._activeSpanProcessor?._spanProcessors;
  if (typeof provider?.addSpanProcessor === 'function') {
    processors.forEach((p) => provider.addSpanProcessor(p));
  } else if (Array.isArray(attached)) {
    attached.push(...processors);
  } else {
    if (!node) { tell(`xRay is off: run ${INSTALL}`); return false; }
    const isFree = !provider;
    const resources = optional('@opentelemetry/resources');
    const made = resources?.resourceFromAttributes?.(resource) ?? (resources?.Resource ? new resources.Resource(resource) : undefined);
    provider = new node.NodeTracerProvider({ spanProcessors: processors, ...(made ? { resource: (resources.defaultResource?.() ?? resources.Resource.default()).merge(made) } : {}) });
    if (isFree) provider.register(propagates() ? {} : { propagator: null }); // another vendor's provider stays in place; ours is then used for steps only
  }
  if ((resource['anosys.sharing_mode'] || '').toLowerCase() === 'masked') {
    // with no key at all, ids change with every start but real ones still never leave
    state.maskKey = maskKeyFor(resource['anosys.app_id']) || randomBytes(16).toString('hex');
  }
  state.processor = processor;
  state.tracer = provider.getTracer(TRACER_NAME);
  process.once('beforeExit', () => {
    exporter.closing();
    processor.forceFlush().catch(() => {}).then(() => exporter.reopen()); // something else may keep the process going
  });
  process.once('exit', (code) => { // process.exit() skips beforeExit: the run's own steps would be lost
    for (const scope of [...state.open]) endScope(scope, { failed: code !== 0, attributes: { 'anosys.ended_by': 'process_exit' } });
    processor.exitNow?.();
  });
  enableInstrumentations(provider);
  // model calls over plain HTTP, and every outgoing call where fetch is not undici (Bun, Deno)
  const { instrumentFetch } = require('./fetchCalls.js');
  instrumentFetch(state.tracer, { allCalls: !fetchIsUndici() });
  return true;
}

/** Whether this runtime's fetch is undici, which the undici instrumentation records (Node.js only). */
function fetchIsUndici() {
  return !process.versions.bun && !process.versions.deno && Boolean(optional('@opentelemetry/instrumentation-undici'));
}

/** Send what is queued now (short-lived scripts, serverless handlers). Never rejects. */
async function flush(ms = 5000) {
  if (!state.processor) return true;
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([state.processor.forceFlush().then(() => true, () => false), late]); } finally { clearTimeout(timer); }
}

/** A new span and the context to run its code in, or null when xRay is off or anything goes wrong. */
function openScope(name, attributes, server = false) {
  if (!state.tracer || appSwitch()) return null;
  try {
    const api = otelApi();
    attributes = { ...attributes, ...lane() };
    if (state.maskKey !== null) {
      name = shown(name);
      attributes = { ...attributes, 'anosys.node_id': name };
      if (attributes['anosys.workflow_id']) attributes['anosys.workflow_id'] = shown(attributes['anosys.workflow_id'], true);
    }
    const span = state.tracer.startSpan(name, { attributes, kind: server ? 1 : 0 });
    const scope = { span, run: api.context.with.bind(api.context, api.trace.setSpan(api.context.active(), span)) };
    state.open.add(scope);
    return scope;
  } catch { return null; }
}

/** Close the span. Only the class of `error` is kept, never its message. */
function endScope(scope, { error = null, failed = false, attributes = {} } = {}) {
  try {
    if (!state.open.delete(scope)) return; // ended already (at exit, or twice)
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== null && value !== undefined) scope.span.setAttribute(key, value);
    }
    if (!failed && !error && scope.span.attributes?.['anosys.verdict'] === 'bad') { // xray.outcome({ ok: false })
      failed = true;
      scope.span.setAttribute('error.type', 'BadOutcome');
      scope.span.setAttribute('anosys.reported_failure', true);
    }
    if (error && !failed) {
      const name = error.thrown?.constructor?.name;
      scope.span.setAttribute('error.type', typeof name === 'string' && name ? name.slice(0, 128) : 'Error');
      const code = errorCode(error.thrown);
      if (code) scope.span.setAttribute('error.code', code);
    }
    scope.span.setStatus({ code: failed || error ? 2 : 1 });
    scope.span.end();
  } catch { /* telemetry only */ }
}

module.exports = { INSTALL, INSTALL_CLIENTS, endScope, faultTest, flush, maskKeyFor, openScope, resourceOf, serviceVersion, shown, start, state, switchedOff, tell };
