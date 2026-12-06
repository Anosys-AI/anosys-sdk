'use strict';

/**
 * Unified capture control for the application SDKs — JS port of Python
 * `anosys_sdk_core/capture.py`.
 *
 * Application SDKs (OpenAI, OpenAI Agents, Anthropic, Claude Agent SDK) are code a
 * developer adds to their own app, so they default to `full` and never read the
 * per-user consent file; their records say `<level>;app` in cvs198 and never claim
 * a policy acceptance. The coding-agent hooks keep `privacy.effectiveLevel`.
 *
 * Precedence (strongest first): ANOSYS_DISABLE=1 or ANOSYS_ENABLED=false -> off; project `.anosys` file
 * (ceiling, only lowers); explicit argument; ANOSYS_COLLECTION_LEVEL; default full.
 *
 * At `metadata` only numbers, booleans and an allowlist of descriptive string
 * columns are sent; every other string, array or object is dropped.
 */

const { CONSENT_COLUMN, FULL, METADATA, OFF, RANK, appSwitch, normalize, projectLevel } = require('./privacy.js');
const { encryptPayload } = require('./encryption.js');

const APP_SOURCE = 'app';

const APP_METADATA_STRING_COLUMNS = new Set([
  'timestamp', 'otel_observed_timestamp', 'otel_record_type', 'otel_schema_url',
  'otel_name', 'otel_trace_id', 'otel_span_id', 'otel_trace_flags',
  'otel_parent_span_id', 'otel_start_time', 'otel_end_time', 'otel_kind',
  'otel_status_code',
  'gen_ai_system', 'gen_ai_provider_name', 'gen_ai_operation_name',
  'gen_ai_request_model', 'gen_ai_response_model', 'gen_ai_response_id',
  'gen_ai_response_finish_reasons', 'gen_ai_output_type',
  'gen_ai_agent_id', 'gen_ai_agent_name', 'gen_ai_conversation_id',
  'gen_ai_data_source_id', 'llm_model', 'llm_token_count',
  'cvs10', 'cvs14', 'cvs16', 'cvs17', 'cvs19',
  CONSENT_COLUMN, 'cvs200',
  // structural ids (anosys.app_id, anosys.app_session, ...): see structuralValue
  'cvs197',
]);

/**
 * Structural attributes: ids and labels that place a span in the customer's app (which app,
 * which web session, which node of the App Graph). Never content, so they are kept at every
 * level in their own column; the attribute blob (cvs18) and otel_resource are content and are
 * dropped at `metadata`.
 */
const STRUCTURAL_COLUMN = 'cvs197';
const STRUCTURAL_KEYS = [
  'anosys.app_id',
  'anosys.app_session',
  'anosys.node_id',
  'anosys.workflow_id',
  'anosys.layer',
  'anosys.node_type',
  'anosys.edge_type',
  'anosys.parallel_group',
  'anosys.discovery_run_id',
  'anosys.discovery_seq',
  'anosys.mode',
  'anosys.env',
  'service.version',
  'service.instance.id',
];
const STRUCTURAL_MAX = 128;

function asObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string' && value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) { return {}; }
  }
  return {};
}

/** `key` as a flat dotted key, or as a nested path (integrations nest dotted keys). */
function lookup(attrs, key) {
  if (Object.prototype.hasOwnProperty.call(attrs, key)) return attrs[key];
  let node = attrs;
  for (const part of key.split('.')) {
    if (!node || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, part)) return undefined;
    node = node[part];
  }
  return node;
}

/**
 * The compact JSON of the structural attributes on a record (span attributes in cvs18 /
 * `attributes`, then the resource), plus the request's web session when the span itself
 * lacks it. null when there are none.
 */
function structuralValue(record) {
  const sources = [
    asObject('cvs18' in record ? record.cvs18 : record.attributes),
    asObject(record.otel_resource),
  ];
  const found = {};
  for (const key of STRUCTURAL_KEYS) {
    for (const attrs of sources) {
      const v = lookup(attrs, key);
      if ((typeof v === 'string' || typeof v === 'number') && String(v).trim()) {
        found[key] = String(v).trim().slice(0, STRUCTURAL_MAX);
        break;
      }
    }
  }
  if (!found['anosys.app_session']) {
    try {
      const sid = require('./session.js').currentSession();
      if (sid) found['anosys.app_session'] = sid;
    } catch (e) { /* no session */ }
  }
  const keys = Object.keys(found).sort();
  if (!keys.length) return null;
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, found[k]])));
}

function normalizeExplicit(level) {
  if (level === null || level === undefined) return null;
  if (typeof level === 'boolean') return level ? FULL : METADATA;
  return normalize(level);
}

/** The level an application SDK collects at, and where it came from. */
function resolveAppLevel(explicit = null, cwd = null) {
  const off = appSwitch();
  if (off) return { level: OFF, source: off };
  let level = null;
  let source = null;
  for (const [candidate, name] of [
    [normalizeExplicit(explicit), 'argument'],
    [normalize(process.env.ANOSYS_COLLECTION_LEVEL), 'ANOSYS_COLLECTION_LEVEL'],
  ]) {
    if (candidate) { level = candidate; source = name; break; }
  }
  if (!level) { level = FULL; source = 'default'; }
  const project = projectLevel(cwd);
  if (project && RANK[project] < RANK[level]) { level = project; source = '.anosys'; }
  return { level, source };
}

const appConsentValue = (level) => `${level};${APP_SOURCE}`;

/** Keep numbers, booleans and allow-listed string columns; drop everything else. */
function stripContent(record, allowed = APP_METADATA_STRING_COLUMNS) {
  const result = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'number' || typeof value === 'boolean') result[key] = value;
    else if (allowed.has(key) && (typeof value === 'string' || Array.isArray(value))) result[key] = value;
  }
  return result;
}

/**
 * Set the structural column from the span itself. Not every integration stores span
 * attributes in a column of their own, so the record alone may not hold them.
 */
function addStructural(record, span) {
  try {
    const value = structuralValue({ attributes: span.attributes ?? {}, otel_resource: span.resource?.attributes ?? {} });
    if (value) record[STRUCTURAL_COLUMN] = value;
  } catch { /* a malformed span keeps its record */ }
  return record;
}

/**
 * Spans nobody sends (another tool's span around our work) -> their parent. A record whose
 * parent is one of them joins the nearest span that is sent, so traces keep their shape.
 */
const unsent = new Map();

/** Note a span that is not sent; its children will join `parentId`. */
function skipSpan(spanId, parentId) {
  unsent.set(`0x${spanId}`, parentId ? `0x${parentId}` : null);
  if (unsent.size > CLAIM_LIMIT) unsent.delete(unsent.keys().next().value);
}

const isSkipped = (spanId) => unsent.has(`0x${spanId}`);

function joinSentParent(record) {
  let parent = record.otel_parent_span_id;
  if (!unsent.has(parent)) return record;
  for (let i = 0; i < 100 && unsent.has(parent); i++) parent = unsent.get(parent);
  const { otel_parent_span_id: _, ...rest } = record;
  return parent ? { ...rest, otel_parent_span_id: parent } : rest;
}

/** Apply `level` to one outgoing app record: null at off, content-free at metadata. */
function finalizeAppRecord(record, level, extraAllowed = []) {
  if (level === OFF || appSwitch()) return null; // the caller's level may date from when the app started
  record = joinSentParent(record);
  const structural = record[STRUCTURAL_COLUMN] ? null : structuralValue(record);
  if (structural) record = { ...record, [STRUCTURAL_COLUMN]: structural };
  let result;
  if (level === METADATA) {
    result = stripContent(record, new Set([...APP_METADATA_STRING_COLUMNS, ...extraAllowed]));
  } else {
    result = { ...record };
  }
  delete result.consent;
  result[CONSENT_COLUMN] = appConsentValue(level);
  return result;
}

/** finalizeAppRecord, secret scrubbing, then encryption: the last step before posting an app record. */
function prepareAppRecord(record, level, extraAllowed = []) {
  const result = finalizeAppRecord(record, level, extraAllowed);
  if (result === null) return null;
  const keep = new Set([...APP_METADATA_STRING_COLUMNS, ...extraAllowed]);
  if (level === FULL) {
    const { scrubSecrets } = require('./redaction.js');
    for (const [k, v] of Object.entries(result)) {
      if (!keep.has(k)) {
        result[k] = scrubSecrets(v);
      }
    }
  }
  // content = every column outside the metadata allowlist (descriptive, cvs*, dynamic)
  return encryptPayload(result, keep);
}

let cached = null;
/** resolveAppLevel() for code without an explicit setting, cached per environment and folder. */
function currentAppLevel(cwd = null) {
  const folder = cwd || process.cwd();
  const key = `${appSwitch()}|${process.env.ANOSYS_COLLECTION_LEVEL || ''}|${folder}`;
  if (!cached || cached.key !== key) cached = { key, value: resolveAppLevel(null, folder) };
  return cached.value;
}

/**
 * Whether an exporter owns `span`: it comes from one of the integration's instrumentation
 * scopes, or it is a GenAI span the application made for that provider. Every other span on
 * a shared tracer provider (HTTP, database, other vendors) is left alone.
 */
function acceptsSpan(span, scopePrefixes, systems) {
  const name = span?.instrumentationScope?.name ?? span?.instrumentationLibrary?.name ?? '';
  if (scopePrefixes.some((p) => name.startsWith(p))) return true;
  const a = span?.attributes ?? {};
  const system = String(a['gen_ai.system'] ?? a['llm.system'] ?? a['gen_ai.provider.name'] ?? '').toLowerCase();
  return systems.includes(system);
}

const USER_CONTEXT_COLUMN = 'cvs5';

/**
 * The cvs5 value for a developer-supplied user context ({ session_id, token }), shared by
 * every application exporter. cvs5 is content: dropped at metadata, encrypted at full.
 */
function userContextValue(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  return JSON.stringify({ session_id: ctx.session_id ?? 'unknown_session', token: ctx.token ?? null });
}

/**
 * The attribute that marks a span the app's developer created for Anosys (an App Graph
 * checkpoint). Only the app sets it; `anosys.app_session` is stamped on every span of a
 * request and must never select a span.
 */
const CHECKPOINT_KEY = 'anosys.node_id';
const CLAIM_LIMIT = 10000;
const claims = new Map();

/** A developer's App Graph checkpoint that no provider's integration owns. */
function isCheckpoint(span) {
  const a = span?.attributes ?? {};
  return Boolean(a[CHECKPOINT_KEY]) && !(a['gen_ai.system'] || a['llm.system'] || a['gen_ai.provider.name']);
}

/**
 * Whether exporter `owner` sends `span`; `native` is the integration's own rule. Checkpoints
 * belong to the app, so any exporter may send them: with several AnoSys loggers on one
 * provider the first to see a checkpoint claims it, so it is sent exactly once.
 */
function ownsSpan(span, native, owner) {
  try {
    if (!isCheckpoint(span)) return native;
    const ctx = span.spanContext();
    const key = `${ctx.traceId}:${ctx.spanId}`;
    if (!claims.has(key)) {
      claims.set(key, owner);
      if (claims.size > CLAIM_LIMIT) claims.delete(claims.keys().next().value);
    }
    return claims.get(key) === owner;
  } catch {
    return native; // a malformed span must not stop the rest of the batch
  }
}

module.exports = {
  CHECKPOINT_KEY,
  skipSpan,
  isSkipped,
  acceptsSpan,
  ownsSpan,
  USER_CONTEXT_COLUMN,
  userContextValue,
  APP_SOURCE,
  APP_METADATA_STRING_COLUMNS,
  resolveAppLevel,
  appConsentValue,
  stripContent,
  finalizeAppRecord,
  prepareAppRecord,
  currentAppLevel,
  STRUCTURAL_COLUMN,
  STRUCTURAL_KEYS,
  structuralValue,
  addStructural,
};
