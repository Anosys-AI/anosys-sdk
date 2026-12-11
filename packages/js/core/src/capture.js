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
  // xRay 2.4: counts and class names only
  'anosys.swallowed_count',
  'anosys.swallowed_type',
  'anosys.reported_failure',
  'anosys.ended_by',
  'anosys.handoff_out',
  'anosys.handoff_in',
  // xRay 2.5: verdicts on results, labels and keyed hashes only
  'anosys.verdict',
  'anosys.verdict_reason',
  'anosys.result_ref',
  'anosys.feedback_for',
  'anosys.feedback',
  'anosys.feedback_reason',
  // xRay 2.5: an error's own short code (ECONNRESET, revision_conflict), never its message
  'error.code',
  'anosys.size',
  'anosys.iterations',
  'anosys.fault_test',
  'anosys.security_role',
  'anosys.budget_ms',
  'anosys.complexity',
  // the app map and decisions: the map already applies the sharing mode, and these are
  // checked against it again below (signature, match_keys, code_ref)
  'anosys.condition',
  'anosys.signature',
  'anosys.code_ref',
  'anosys.match_keys',
  'anosys.outcome',
  // status and task: a number and short names, never content
  'http.response.status_code',
  'http.status_code',
  'gen_ai.prompt.name',
  'gen_ai.request.parameters.text.format.name',
  'gen_ai.request.parameters.response_format.json_schema.name',
  // xRay 2.4: which thread or task ran a step
  'thread.id',
  'anosys.task',
];
// Also in the structural column, from contentFingerprint: anosys.prompt_hash,
// anosys.system_hash and anosys.input_chars (hashes and a length, never the text).
const STRUCTURAL_MAX = 128;
// Map fields the app map cuts to a longer length itself; every other key is cut to 128.
const STRUCTURAL_LONG = { 'anosys.condition': 200, 'anosys.signature': 300, 'anosys.code_ref': 300, 'anosys.match_keys': 512 };
// Map fields that depend on the sharing mode of the record: sent only when it allows them.
const SHARING_GATED = {
  'anosys.signature': ['full', 'structure'],
  'anosys.match_keys': ['full', 'structure'],
  'anosys.code_ref': ['full'],
};
// Values that must be a short code-level name (OpenAI requires ^[a-zA-Z0-9_-]{1,64}$ for
// schema names) or an HTTP status; anything else could be data and is left out.
const NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const isName = (v) => NAME.test(v);
const isStatus = (v) => /^[0-9]{3}$/.test(v) && Number(v) >= 100 && Number(v) <= 599;
const STRUCTURAL_RULES = {
  'gen_ai.prompt.name': isName,
  'gen_ai.request.parameters.text.format.name': isName,
  'gen_ai.request.parameters.response_format.json_schema.name': isName,
  'http.response.status_code': isStatus,
  'http.status_code': isStatus,
  'error.code': (v) => /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(v),
};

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

/**
 * `key` as a flat dotted key, or as a nested path (integrations nest dotted keys), where any
 * part of the path may also be a flat key or a JSON object kept as a string.
 */
function lookup(attrs, key) {
  if (Object.prototype.hasOwnProperty.call(attrs, key)) return attrs[key];
  const parts = key.split('.');
  for (let i = parts.length - 1; i > 0; i--) {
    const head = parts.slice(0, i).join('.');
    if (!Object.prototype.hasOwnProperty.call(attrs, head)) continue;
    const child = asObject(attrs[head]);
    const found = Object.keys(child).length ? lookup(child, parts.slice(i).join('.')) : undefined;
    if (found !== undefined && found !== null) return found;
  }
  return undefined;
}

/** A string, number or boolean as the text stored in the structural column. */
function scalar(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) return String(value).trim() || null;
  return null;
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
  const mode = sources.map((attrs) => lookup(attrs, 'anosys.sharing_mode')).find((v) => typeof v === 'string');
  const sharing = mode === undefined ? null : mode.toLowerCase();
  const found = {};
  for (const key of STRUCTURAL_KEYS) {
    if (SHARING_GATED[key] && !SHARING_GATED[key].includes(sharing)) continue;
    for (const attrs of sources) {
      const v = scalar(lookup(attrs, key));
      if (v !== null) {
        const rule = STRUCTURAL_RULES[key];
        if (!rule || rule(v)) found[key] = v.slice(0, STRUCTURAL_LONG[key] ?? STRUCTURAL_MAX);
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
  return Object.keys(found).length ? structuralJson(found) : null;
}

const structuralJson = (found) => JSON.stringify(Object.fromEntries(Object.keys(found).sort().map((k) => [k, found[k]])));

// Content columns (after key mapping) a fingerprint is taken of: the prompt (messages first,
// then the flat text) and the system instructions. Only on model calls (a model column is
// set): elsewhere llm_input holds function arguments, short values whose hash could be guessed.
const MODEL_COLUMNS = ['gen_ai_request_model', 'gen_ai_response_model', 'llm_model'];
const PROMPT_COLUMNS = ['gen_ai_input_messages', 'llm_input'];
const SYSTEM_COLUMNS = ['gen_ai_system_instructions'];

/** JSON with sorted keys and no spaces: the same text Python's json.dumps(sort_keys=True) gives. */
function sortedJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : sortedJson(v))).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${sortedJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Content as one canonical string: JSON with sorted keys and no spaces, or the text itself. */
function canonical(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text.startsWith('{') && !text.startsWith('[')) return text || null;
    try { value = JSON.parse(text); } catch { return text || null; }
  }
  if (typeof value !== 'object') return String(value).trim() || null;
  if (Array.isArray(value) ? !value.length : !Object.keys(value).length) return null;
  return sortedJson(value);
}

const FINGERPRINT_LABEL = 'anosys-fingerprint-v1';

/**
 * The key for prompt fingerprints when field encryption is on (ANOSYS_ENCRYPTION_KEY), from the
 * same passphrase and workspace salt as the encryption keys; null when it is off. With a key the
 * fingerprints are HMAC-SHA256, so only holders of the workspace keys can test a guessed prompt.
 */
function fingerprintKey() {
  const { deriveKeys, getEncryptionKey } = require('./encryption.js');
  const passphrase = getEncryptionKey();
  if (!passphrase) return null;
  return require('node:crypto').createHmac('sha256', deriveKeys(passphrase).kEnc).update(FINGERPRINT_LABEL, 'utf8').digest();
}

const digest = (text, key = null) => {
  const crypto = require('node:crypto');
  const h = key ? crypto.createHmac('sha256', key) : crypto.createHash('sha256');
  return h.update(text, 'utf8').digest('hex').slice(0, 32);
};

/**
 * One-way fingerprints of a model call's prompt, for every level including `metadata`:
 * `anosys.prompt_hash` (SHA-256 of the canonical prompt, first 32 hex; HMAC-SHA256 with the
 * workspace keys when field encryption is on, see `fingerprintKey`), `anosys.input_chars`
 * (its length in characters) and `anosys.system_hash` (the same for the system
 * instructions). They tell a repeated prompt from a new one and show prompt size; the text
 * itself is never sent with them. Same values in every AnoSys SDK.
 */
function contentFingerprint(record) {
  const out = {};
  if (!MODEL_COLUMNS.some((k) => typeof record[k] === 'string' && record[k].trim())) return out;
  const key = fingerprintKey();
  const prompt = PROMPT_COLUMNS.map((k) => canonical(record[k])).find(Boolean);
  if (prompt) {
    out['anosys.prompt_hash'] = digest(prompt, key);
    out['anosys.input_chars'] = String([...prompt].length); // characters, as Python counts them
  }
  const system = SYSTEM_COLUMNS.map((k) => canonical(record[k])).find(Boolean);
  if (system) out['anosys.system_hash'] = digest(system, key);
  return out;
}

/** The record with its prompt fingerprints added to the structural column. */
function withFingerprint(record) {
  let fingerprint;
  try { fingerprint = contentFingerprint(record); } catch { return record; } // an odd value must not cost the record
  if (!Object.keys(fingerprint).length) return record;
  return { ...record, [STRUCTURAL_COLUMN]: structuralJson({ ...asObject(record[STRUCTURAL_COLUMN]), ...fingerprint }) };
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
  record = withFingerprint(record); // before the text is dropped at metadata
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
  contentFingerprint,
};
