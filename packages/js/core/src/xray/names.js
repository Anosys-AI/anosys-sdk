'use strict';

/** Ids, labels and records shared by live tracing and the app map — JS port of Python `xray/_names.py`. */

const { createHmac } = require('node:crypto');
const { BASE_KEY_MAPPING, reassign } = require('../mapping.js');

// Layer of a step (the prefix of its id) and the type a step has when none is given
const LAYER_TYPES = Object.freeze({
  ui: 'ui_action', api: 'endpoint', fn: 'function', agent: 'agent', data: 'db', ext: 'external_api',
});
const NODE_TYPES = new Set([
  'ui_action', 'endpoint', 'function', 'workflow_cluster', 'agent', 'llm_call', 'tool_call', 'decision',
  'parallel_fork', 'parallel_join', 'retry_wrapper', 'external_api', 'db', 'cache', 'queue', 'storage', 'terminal',
]);
const EDGE_TYPES = new Set([
  'invokes', 'awaits', 'spawns_parallel', 'spawns_async', 'joins', 'reads', 'writes', 'retries', 'falls_back_to', 'on_error',
  'conditional', 'delegates', 'selects_tool', 'navigates',
]);
const MAX_ID = 128;
const SOURCE = 'xRay_JS_Telemetry';
const LABEL = /^(?:[a-z][a-z0-9_-]{0,31}|[A-Z][A-Z0-9_]{0,31})$/;

const trim = (s) => s.replace(/^_+|_+$/g, '');

/** `value` as a step or workflow id: letters, digits and `_ . : -` only. */
const cleanId = (value) => trim(String(value).replace(/[^A-Za-z0-9_.:-]+/g, '_')).slice(0, MAX_ID) || 'fn.unnamed';

function layerOf(nodeId) {
  const prefix = nodeId.split('.', 1)[0];
  return Object.hasOwn(LAYER_TYPES, prefix) ? prefix : 'fn';
}

/** The alias sent for `realId` in masked sharing: `agent.1f0c2a9b7d`. Same in every AnoSys SDK. */
function mask(realId, key, workflow = false) {
  const digest = createHmac('sha256', key).update(realId, 'utf8').digest('hex').slice(0, 10);
  return `${workflow ? 'wf' : layerOf(realId)}.${digest}`;
}

/** The attributes that place a step in the app graph. Unknown types fall back to the layer's. */
function stepAttributes(nodeId, { type, edge, workflow } = {}) {
  const layer = layerOf(nodeId);
  return {
    'anosys.node_id': nodeId,
    'anosys.layer': layer,
    'anosys.node_type': NODE_TYPES.has(type) ? type : LAYER_TYPES[layer],
    'anosys.edge_type': EDGE_TYPES.has(edge) ? edge : 'invokes',
    ...(workflow ? { 'anosys.workflow_id': cleanId(workflow) } : {}),
  };
}

/** A decision's outcome as a short code-level label; anything that could be data is "other". */
function outcomeLabel(value) {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'string' && LABEL.test(value) && value.replace(/[^0-9]/g, '').length <= 3) return value;
  return 'other';
}

/** A short code-level error code such as `ECONNRESET` or `revision_conflict`: never a message. */
const CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/** The error's own short code (`error.code`), or null: libraries set one (ECONNRESET, rate_limit_exceeded); it carries no message text. */
function errorCode(thrown) {
  try {
    const code = thrown && typeof thrown === 'object' ? thrown.code : null;
    return typeof code === 'string' && CODE.test(code) ? code : null;
  } catch { return null; }
}

const FAILED_STATUS = new Set(['fail', 'failed', 'failure', 'error', 'errored']);

/**
 * A result that says it failed without throwing: a plain object with `ok: false`,
 * `success: false` or a `status` of fail/failed/failure/error. Returns the attributes to add
 * (a class name only, from `error.code`/`error.class`/`error.name` or `code`), or null.
 */
function reportedFailure(value) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const status = typeof value.status === 'string' ? value.status.toLowerCase() : '';
    if (value.ok !== false && value.success !== false && !FAILED_STATUS.has(status)) return null;
    const e = value.error && typeof value.error === 'object' ? value.error : {};
    const named = [e.code, e.class, e.name, value.code].find((v) => typeof v === 'string' && CODE.test(v));
    const code = [e.code, value.code].find((v) => typeof v === 'string' && CODE.test(v));
    return { 'error.type': named || 'ReportedFailure', 'error.code': code || null, 'anosys.reported_failure': true };
  } catch { return null; }
}

/** One part of a route template: `{order_id:int}`, `<int:order_id>` and `:order_id(\d+)` are `order_id`. */
function segment(part) {
  return trim(part
    .replace(/:(\w+)\([^)]*\)/g, '$1')
    .replace(/\{([^}:]+)[^}]*\}/g, '$1')
    .replace(/<(?:[^>:]*:)?([^>]+)>/g, '$1')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2') // orderId is order_id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_'));
}

/**
 * `POST /orders/:order_id/items` -> `api.orders.post_order_id_items`. A leading `api`, `v1`...
 * joins the next part that has a name: `GET /api/v1/orders/:id` -> `api.api_v1_orders.get_id`.
 */
function routeId(method, template) {
  const verb = segment(String(method || 'get')) || 'get';
  if (template === null || template === undefined) return `api.unmatched.${verb}`;
  const found = String(template).split('/').filter(segment);
  const parts = found.map(segment);
  const named = (i) => !':{<'.includes(found[i][0]);
  let n = 1;
  while (n < parts.length && /^(?:api|v\d+)$/.test(parts[n - 1]) && named(n - 1) && named(n)) n += 1;
  return [`api.${parts.slice(0, n).join('_') || 'root'}.${verb}`, ...parts.slice(n)].join('_').slice(0, MAX_ID);
}

/** One span as an AnoSys record (the same columns every AnoSys exporter writes). Times in ms, ids in hex. */
const AI_CALL_KEYS = [
  'gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.system', 'gen_ai.request.model', 'gen_ai.response.model',
  'gen_ai.response.finish_reasons', 'gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens',
];

function buildRecord({ name, traceId, spanId, parentId, start, end, attributes, resource, status = 'OK', kind = 'INTERNAL' }) {
  const data = {
    otel_record_type: 'AnoSys Trace',
    otel_observed_timestamp: new Date(end).toISOString(),
    name: String(name).slice(0, MAX_ID),
    trace_id: `0x${traceId}`,
    span_id: `0x${spanId}`,
    parent_id: parentId ? `0x${parentId}` : null,
    start_time: new Date(start).toISOString(),
    end_time: new Date(end).toISOString(),
    cvn1: Math.floor(start),
    cvn2: Math.floor(end),
    otel_duration_ms: end - start,
    kind,
    status_code: status,
    'server.address': attributes['server.address'] || attributes['net.peer.name'],
    'error.type': attributes['error.type'],
    // an AI call's operation, provider, model and token counts have columns of their own, so they
    // stay at the metadata level, where the attributes (content) are left out
    ...Object.fromEntries(AI_CALL_KEYS.filter((k) => attributes[k] !== undefined && attributes[k] !== null)
      .map((k) => [k, Array.isArray(attributes[k]) ? JSON.stringify(attributes[k]) : attributes[k]])),
    'service.name': resource['service.name'] || 'unknown_service',
    attributes: JSON.stringify(attributes),
    otel_resource: JSON.stringify(resource),
    from_source: SOURCE,
  };
  const mapping = { custom_mapping: BASE_KEY_MAPPING.custom_mapping };
  for (const key of Object.keys(data)) {
    if (data[key] === null || data[key] === undefined) delete data[key];
    else if (BASE_KEY_MAPPING[key]) mapping[key] = BASE_KEY_MAPPING[key];
  }
  return reassign({ ...data, custom_mapping: '{}' }, mapping); // reassign writes the mapping itself there
}

module.exports = {
  EDGE_TYPES, LAYER_TYPES, NODE_TYPES, buildRecord, cleanId, errorCode, layerOf, mask, outcomeLabel, reportedFailure, routeId, stepAttributes,
};
