'use strict';

/** What xRay sends, and how — JS port of Python `xray/_export.py`. */

const {
  CHECKPOINT_KEY, STRUCTURAL_COLUMN, currentAppLevel, isSkipped, ownsSpan, prepareAppRecord, skipSpan, structuralValue,
} = require('../capture.js');
const { createLogger, resolveApiKey } = require('../config.js');
const { appSwitch } = require('../privacy.js');
const { keepQuiet, propagates } = require('../propagation.js');
const { withoutSession } = require('../session.js');
const { SPAN_KINDS, STATUS_CODES, scopeName } = require('../spans.js');
const { optional, otelApi } = require('../suppress.js');
const { sendRecords } = require('../transport.js');
const { buildRecord } = require('./names.js');

// A random id for this process, so traffic from several processes or hosts counts apart
const INSTANCE_ID = require('node:crypto').randomUUID().replace(/-/g, '');

const log = createLogger('xray');
const TRACER_NAME = 'anosys.xray';
const QUEUE_SIZE = 20000; // records waiting to be sent; the oldest go first when it is full
const SPAN_QUEUE_SIZE = 8192; // spans waiting to become records (released every 2 s or 512 spans)
const BATCH_SIZE = 512;
const PARALLEL = 4; // requests at once while the queue drains
const TIMEOUT = 4; // seconds for one request to AnoSys
const EXIT_SECONDS = 3; // at most this long to send what is queued when the process ends
const SPOOL_MAX_BYTES = 5 * 1024 * 1024; // what is kept on disk for the next start, at most
const SPOOL_MAX_AGE_MS = 24 * 3600 * 1000;
const SERVER = 1; // OpenTelemetry SpanKind
const CLIENT = 2;
const CONSUMER = 4;

// Client libraries whose standard instrumentation is turned on when it is installed
const CLIENT_INSTRUMENTATIONS = [
  'http', 'undici', 'pg', 'mysql', 'mysql2', 'mongodb', 'mongoose', 'redis', 'redis-4', 'ioredis', 'memcached',
  'knex', 'tedious', 'cassandra-driver', 'aws-sdk', 'kafkajs', 'amqplib', 'grpc',
];
// Of those, the ones that add headers to outgoing calls (or attributes to messages)
const PROPAGATING = new Set(['http', 'undici', 'aws-sdk', 'kafkajs', 'amqplib', 'grpc']);
const CONTRIB = '@opentelemetry/instrumentation-';

// The only attributes of other libraries' spans that are sent: never URLs, queries, SQL, keys or headers
const SAFE_ATTRIBUTES = new Set([
  'http.method', 'http.request.method', 'http.status_code', 'http.response.status_code', 'http.route',
  'server.address', 'server.port', 'net.peer.name', 'net.peer.port', 'network.protocol.version',
  'db.system', 'db.system.name', 'db.name', 'db.namespace', 'db.operation', 'db.operation.name',
  'db.sql.table', 'db.collection.name', 'db.mongodb.collection', 'messaging.system', 'messaging.operation',
  'messaging.destination.name', 'rpc.system', 'rpc.service', 'rpc.method', 'rpc.grpc.status_code', 'error.type',
]);
// Of those, the ones that name things of the app: left out in masked sharing
const NAMING_ATTRIBUTES = new Set([
  'http.route', 'db.name', 'db.namespace', 'db.sql.table', 'db.collection.name', 'db.mongodb.collection',
  'messaging.destination.name', 'rpc.service', 'rpc.method',
]);
// The resource keys that are sent: what the service is and where it runs, never addresses (not host.ip or host.mac)
const SAFE_RESOURCE = /^(service\.|telemetry\.sdk\.|deployment\.environment|cloud\.|k8s\.|faas\.)|^host\.(name|id|arch|type)$/;
// In masked sharing, where the service runs is kept only as coarse facts: no host, pod, namespace,
// account, resource or function names
const INFRASTRUCTURE = /^(cloud|k8s|faas|host)\./;
const MASKED_INFRASTRUCTURE = new Set(['cloud.provider', 'cloud.platform', 'cloud.region', 'host.arch', 'host.type']);
const isSafeResource = (key, masked = false) => SAFE_RESOURCE.test(key)
  && (!masked || !INFRASTRUCTURE.test(key) || MASKED_INFRASTRUCTURE.has(key));

// Spans of AI libraries: the provider loggers send them
const AI_SCOPE = /openai|anthropic|claude|traceai|openinference|gen_?ai|langchain|llama/i;
const AI_KEYS = ['gen_ai.system', 'gen_ai.provider.name', 'gen_ai.operation.name', 'llm.system', 'fi.span.kind', 'openinference.span.kind'];

const KIND_KEYS = ['gen_ai.span.kind', 'fi.span.kind', 'openinference.span.kind'];
const HTTP_SCOPES = new Set([`${CONTRIB}http`, `${CONTRIB}undici`]);

const attributesOf = (span) => span?.attributes ?? {};
const parentOf = (span) => span?.parentSpanContext?.spanId ?? span?.parentSpanId ?? null;
const ms = ([seconds, nanos]) => seconds * 1e3 + nanos / 1e6;
const isAi = (span) => AI_SCOPE.test(scopeName(span)) || AI_KEYS.some((k) => attributesOf(span)[k]);

/** One call to a model, as opposed to an agent or a tool. */
function isAiCall(span) {
  const a = attributesOf(span);
  const kind = KIND_KEYS.map((k) => a[k]).find(Boolean);
  if (kind) return ['LLM', 'EMBEDDING'].includes(String(kind).toUpperCase());
  return ['chat', 'text_completion', 'generate_content', 'embeddings', 'rerank'].includes(a['gen_ai.operation.name']);
}

function failed(span) {
  const a = attributesOf(span);
  return span.status?.code === 2 || Boolean(a['error.type']) || (a['http.response.status_code'] || a['http.status_code']) >= 400;
}

/** Whether xRay (or a provider logger) sends this span: its children may name it as their parent. */
function isSent(span) {
  const scope = scopeName(span);
  if (scope === TRACER_NAME || attributesOf(span)[CHECKPOINT_KEY] || isAi(span)) return true;
  // the app's own spans for another tool, and noise such as one span per middleware
  if (!CLIENT_INSTRUMENTATIONS.some((name) => scope === CONTRIB + name)) return false;
  // a client call outside any request or step is background polling, not work to show
  return Boolean(parentOf(span)) || span.kind === SERVER || span.kind === CONSUMER;
}

function libraryName(span, attributes, masked) {
  if (span.kind === SERVER) { // the span's own name can hold a real path
    const verb = attributes['http.request.method'] || attributes['http.method'] || 'request';
    return `${verb} ${attributes['http.route'] || ''}`.trim();
  }
  const name = String(span.name || '').split('?', 1)[0];
  return masked ? (name.match(/[A-Za-z]+/)?.[0] ?? 'call') : name; // "SELECT shop" -> "SELECT"
}

function hostOf(url) {
  try { return new URL(String(url)).hostname; } catch { return ''; }
}

/**
 * Where records this app could not send before exiting wait for its next start: one private
 * file per process, named after the app and the key, so another app or key never sends them.
 * Off unless ANOSYS_SPOOL=1 (the SDK writes nothing to disk by default); ANOSYS_SPOOL_DIR moves it.
 */
function spoolFile(resource) {
  try {
    if (!/^(1|true|on|yes)$/i.test(process.env.ANOSYS_SPOOL || '')) return null;
    const crypto = require('node:crypto');
    const path = require('node:path');
    const dir = process.env.ANOSYS_SPOOL_DIR || path.join(require('node:os').homedir(), '.anosys', 'xray-spool');
    const owner = crypto.createHash('sha256').update(`${resource['anosys.app_id'] || ''}|${process.env.ANOSYS_API_KEY || ''}`).digest('hex').slice(0, 16);
    return path.join(dir, `${owner}-${process.pid}.jsonl`);
  } catch { return null; }
}

/** Sends steps, requests and client calls in batches. */
class XrayExporter {
  constructor(resource) {
    this._resource = resource;
    this._masked = String(resource['anosys.sharing_mode'] || '').toLowerCase() === 'masked';
    this._waiting = [];
    this._url = null;
    this._retryAt = 0;
    this._wait = 30000;
    this._deadline = null;
    this._sending = Promise.resolve();
    this._pumping = false;
    this.dropped = 0; // records left out because the queue was full
    this._toldAt = 0;
    this._inflight = [];
    this._spool = spoolFile(resource);
    this._takeSpool();
  }

  /** Records an earlier run of this app kept on disk because it exited before sending them. */
  _takeSpool() {
    if (!this._spool) return;
    const fs = require('node:fs');
    try {
      const dir = require('node:path').dirname(this._spool);
      const prefix = require('node:path').basename(this._spool).replace(/-\d+\.jsonl$/, '-');
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith(prefix) || !name.endsWith('.jsonl')) continue;
        const file = require('node:path').join(dir, name);
        try {
          if (Date.now() - fs.statSync(file).mtimeMs < SPOOL_MAX_AGE_MS) {
            for (const line of fs.readFileSync(file, 'utf8').split('\n')) if (line) this._waiting.push(JSON.parse(line));
          }
        } catch { /* a damaged file is dropped */ }
        try { fs.unlinkSync(file); } catch { /* another process took it */ }
      }
      this._trim();
    } catch { /* no spool yet */ }
  }

  /**
   * The process is exiting now (process.exit, or the end of the event loop): nothing async can run.
   * Spans still open end here, marked as cut off by the exit, and every record not sent yet is
   * written to a private file that the next start of the same app sends.
   */
  exitNow(pending = []) {
    try {
      if (pending.length) withoutSession(() => this._queue(pending));
      if (this._inflight?.length) { this._waiting = this._inflight.concat(this._waiting); this._inflight = []; }
      if (!this._spool || !this._waiting.length) return;
      const fs = require('node:fs');
      let size = 0;
      const lines = [];
      for (let i = this._waiting.length - 1; i >= 0 && size < SPOOL_MAX_BYTES; i--) { // newest first
        const line = JSON.stringify(this._waiting[i]);
        size += line.length + 1;
        lines.push(line);
      }
      fs.mkdirSync(require('node:path').dirname(this._spool), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this._spool, lines.reverse().join('\n') + '\n', { mode: 0o600 });
      this._waiting = [];
    } catch { /* telemetry only */ }
  }

  export(spans, done) {
    // Records are made now and the batch is released at once: a slow ingestion must never hold
    // the span queue, or spans are dropped there while the app is busiest.
    try {
      withoutSession(() => this._queue(spans)); // outside any request: nothing of the one that woke this timer leaks into records
    } catch (e) { log.debug(`Export failed (${e?.name})`); }
    done?.({ code: 0 });
    this._pump();
  }

  _queue(spans) {
    const { level } = currentAppLevel();
    for (const span of spans) {
      try { // one odd span must not lose the batch
        const record = this._record(span, level);
        if (record) this._waiting.push(record);
      } catch (e) { log.debug(`Skipped a span (${e?.name})`); }
    }
    if (appSwitch()) this._waiting = [];
    this._trim();
  }

  /** Keep the newest records within the limit, and say how many were dropped. */
  _trim() {
    const over = this._waiting.length - QUEUE_SIZE;
    if (over <= 0) return;
    this._waiting = this._waiting.slice(over);
    this.dropped += over;
    const now = Date.now();
    if (now - this._toldAt > 60000) {
      this._toldAt = now;
      log.warn(`xRay dropped ${this.dropped} record(s) so far: ingestion is slower than the app makes spans`);
    }
  }

  /** One sender at a time; it drains the queue in parallel requests and stops when it is empty. */
  _pump() {
    if (this._pumping) return this._sending;
    this._pumping = true;
    this._sending = this._drain().catch((e) => log.debug(`Export failed (${e?.name})`)).finally(() => { this._pumping = false; });
    return this._sending;
  }

  async _drain() {
    while (this._waiting.length) {
      const now = Date.now();
      if (now < this._retryAt || (this._deadline && now >= this._deadline)) return;
      const timeout = this._deadline ? Math.min(TIMEOUT, Math.max(0.5, (this._deadline - now) / 1000)) : TIMEOUT;
      this._url = this._url || await resolveApiKey(null, timeout * 1000);
      const records = this._waiting.splice(0, BATCH_SIZE * PARALLEL);
      this._inflight = records; // kept for the exit spool until the answer comes
      const parts = [];
      for (let i = 0; i < records.length; i += BATCH_SIZE) parts.push(records.slice(i, i + BATCH_SIZE));
      const results = this._url
        ? await Promise.all(parts.map((part) => sendRecords(this._url, part, { timeout, deadline: this._deadline })))
        : [{ retryable: records, pause: null }];
      this._inflight = [];
      const retryable = results.flatMap((r) => r.retryable);
      if (retryable.length || results.some((r) => r.pause)) { // ingestion is down, or refuses the key: ask less and less often
        this._waiting = retryable.concat(this._waiting); // records made meanwhile stay too
        this._trim();
        this._retryAt = Date.now() + this._wait;
        this._wait = Math.min(this._wait * 2, 3600000);
        return;
      }
      this._wait = 30000;
    }
  }

  _record(span, level) {
    const own = scopeName(span) === TRACER_NAME;
    const { traceId, spanId } = span.spanContext();
    let attributes = { ...attributesOf(span) };
    let name = span.name;
    if (!own && !attributes[CHECKPOINT_KEY]) {
      if (isAi(span) || !isSent(span) || isSkipped(spanId)) return null;
      const url = attributes['url.full'] || attributes['http.url'];
      attributes = Object.fromEntries(Object.entries(attributes).filter(([k]) => (
        (SAFE_ATTRIBUTES.has(k) || k.startsWith('anosys.')) && !(this._masked && NAMING_ATTRIBUTES.has(k)))));
      if (url && span.kind === CLIENT && !attributes['server.address']) attributes['server.address'] = hostOf(url);
      name = libraryName(span, attributes, this._masked);
    } else if (!ownsSpan(span, own, this)) {
      return null;
    }
    const resource = {
      ...Object.fromEntries(Object.entries(span.resource?.attributes ?? {}).filter(([k]) => isSafeResource(k, this._masked))),
      ...this._resource,
    };
    resource['service.instance.id'] = INSTANCE_ID; // the same in every AnoSys SDK: 32 hex, one per process
    const record = buildRecord({
      name, traceId, spanId, parentId: parentOf(span), start: ms(span.startTime), end: ms(span.endTime), attributes, resource,
      status: STATUS_CODES[span.status?.code ?? 0], kind: SPAN_KINDS[span.kind] ?? 'INTERNAL',
    });
    const structural = structuralValue({ attributes, otel_resource: resource });
    if (structural) record[STRUCTURAL_COLUMN] = structural;
    return prepareAppRecord(record, level);
  }

  /** The process is ending: one last, short attempt. */
  closing() { this._deadline = Date.now() + EXIT_SECONDS * 1000; }
  reopen() { this._deadline = null; }
  forceFlush() { return this._pump(); }
  shutdown() { return this._pump(); }
}

/** Batches spans in a bounded queue and adds the app's identity to spans that lack it. */
class XrayProcessor {
  constructor(exporter, identity, BatchSpanProcessor) {
    this._xray = exporter;
    this._identity = identity;
    this._modelRequests = new WeakSet(); // HTTP spans inside an AI call
    this._unsent = new Set(); // ended spans the batch has not handed to the exporter yet
    const exportBatch = exporter.export.bind(exporter);
    exporter.export = (spans, done) => { for (const span of spans) this._unsent.delete(span); exportBatch(spans, done); };
    this._batch = new BatchSpanProcessor(exporter, {
      maxQueueSize: SPAN_QUEUE_SIZE, scheduledDelayMillis: 2000, maxExportBatchSize: BATCH_SIZE,
    });
  }

  onStart(span, parentContext) {
    try { this._start(span, parentContext); } catch { /* never break span creation */ }
    this._batch.onStart(span, parentContext);
  }

  _start(span, parentContext) {
    const { spanId } = span.spanContext();
    if (appSwitch() || !isSent(span)) { skipSpan(spanId, parentOf(span)); return; }
    if (HTTP_SCOPES.has(scopeName(span)) && isAiCall(otelApi().trace.getSpan(parentContext))) this._modelRequests.add(span);
    const own = scopeName(span) === TRACER_NAME;
    if (own) {
      ownsSpan(span, true, this._xray); // claimed now, so no provider logger sends it as an AI call
      const outer = otelApi().trace.getSpan(parentContext);
      if (span.kind === SERVER && outer?.kind === SERVER) {
        // the app's server instrumentation already has a span for this request: ours stands for both
        skipSpan(outer.spanContext().spanId, parentOf(outer));
      }
    }
    if (own || isAi(span) || attributesOf(span)[CHECKPOINT_KEY]) {
      const known = span.resource?.attributes ?? {};
      for (const [key, value] of Object.entries(this._identity)) {
        if ((!known[key] || String(known[key]).startsWith('unknown_service')) && !attributesOf(span)[key]) span.setAttribute(key, value);
      }
    }
  }

  onEnding() {}
  onEnd(span) {
    try {
      // the AI call itself is recorded; a failure may be a retry it hides
      if (this._modelRequests.has(span) && !failed(span)) skipSpan(span.spanContext().spanId, parentOf(span));
      else { this._unsent.add(span); this._batch.onEnd(span); }
    } catch { /* never break the app */ }
  }
  /** Synchronous last step at process exit: see XrayExporter.exitNow. */
  exitNow() { const pending = [...this._unsent]; this._unsent.clear(); this._xray.exitNow(pending); }
  // the batch hands spans over at once; sending is done when the exporter's queue is
  forceFlush() { return this._batch.forceFlush().then(() => this._xray.forceFlush()); }
  shutdown() { return this._batch.shutdown().then(() => this._xray.shutdown()); }
}

/** The standard client instrumentations that are installed, turned on: [name, instrumentation or null if it fails]. */
function loadInstrumentations(headers = true) {
  const found = [];
  for (const name of CLIENT_INSTRUMENTATIONS) {
    if (!headers && PROPAGATING.has(name)) {
      log.info(`Left ${name} to the app's own OpenTelemetry setup`);
      continue;
    }
    try {
      const exported = optional(CONTRIB + name);
      const Instrumentation = exported && Object.entries(exported).find(([key, value]) => (
        /Instrumentation$/.test(key) && typeof value === 'function'))?.[1];
      if (!Instrumentation) continue;
      // incoming requests stay off: xray.middleware() makes the one request span, and continues the
      // caller's trace from its traceparent; a second server span here would count every request twice
      found.push([name, new Instrumentation(name === 'http' ? { disableIncomingRequestInstrumentation: true } : {})]);
    } catch (e) { // made for another OpenTelemetry release
      log.debug(`Left ${name} off (${e?.name})`);
      found.push([name, null]);
    }
  }
  return found;
}

/**
 * Turn client instrumentations on, unless the app runs its own. Where the app chose its own
 * propagation, those that would add headers to outgoing calls stay off.
 */
function enableInstrumentations(provider) {
  const http = require('node:http');
  if (http.request.__wrapped || http.get.__wrapped) return; // a second patch would record every call twice
  for (const [, instrumentation] of loadInstrumentations(propagates() || keepQuiet(provider))) instrumentation?.setTracerProvider(provider);
  // built-in modules are patched when they are next required
  try { require('node:http'); require('node:https'); require('node:module').syncBuiltinESMExports(); } catch { /* not patched */ }
}

module.exports = { CONTRIB, TRACER_NAME, XrayExporter, XrayProcessor, enableInstrumentations, loadInstrumentations };
