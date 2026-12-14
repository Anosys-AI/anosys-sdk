'use strict';

/** The app map: a file that lists the app's steps and how they connect — JS port of Python `xray/_app_map.py`. */

const fs = require('node:fs');
const { randomBytes, randomUUID } = require('node:crypto');

const { EDGE_TYPES, LAYER_TYPES, NODE_TYPES, buildRecord, mask, stepAttributes } = require('./names.js');
const { maskKeyFor, serviceVersion } = require('./runtime.js');

const SHARING = ['full', 'structure', 'masked'];
// where outside input enters, what checks it, what it must not reach unchecked
const ROLES = ['source', 'guard', 'sink'];
const LIMITS = [['budget_ms', 86400000], ['complexity', 10000]];
// how web clicks and page views find a ui step: its data-anosys-id, section, route templates, page paths
const MATCH_TEXT = ['id', 'section'];
const MATCH_LISTS = ['routes', 'pages'];
const MATCH_MAX = 512; // characters of the JSON sent
const MAX_ROWS = 5000; // the console reads this many
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const APP_ID = /^[A-Za-z0-9_.:+/-]{1,128}$/;

class MapError extends Error {
  constructor(problems) { super(problems.join('; ')); this.problems = problems; }
}

const isId = (v) => typeof v === 'string' && ID.test(v);
/** `<layer>.<area>.<name>` with a known layer. */
const isStepId = (v) => isId(v) && v.includes('.') && Object.hasOwn(LAYER_TYPES, v.split('.', 1)[0]);
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const given = (v) => v !== null && v !== undefined;

const isText = (v) => typeof v === 'string' && v.length > 0 && v.length <= 128;

/** A step's match_keys as compact JSON with sorted keys, or null when they are not valid. */
function matchKeysOf(value) {
  if (!isObject(value) || !Object.keys(value).length) return null;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (MATCH_TEXT.includes(key) && isText(v)) out[key] = v;
    else if (MATCH_LISTS.includes(key) && Array.isArray(v) && v.length <= 20 && v.every(isText)) out[key] = v;
    else return null;
  }
  return JSON.stringify(out);
}

/** The map with defaults filled in and repeated links merged. Throws MapError. */
function validate(data) {
  if (!isObject(data)) throw new MapError(['the file must hold one JSON object']);
  const problems = [];
  if (data.version !== 1) problems.push('"version" must be 1');
  if (typeof data.app_id !== 'string' || !APP_ID.test(data.app_id)) problems.push('"app_id" is missing or not valid');
  const sharing = data.sharing || 'structure';
  if (!SHARING.includes(sharing)) problems.push(`"sharing" must be one of ${SHARING.join(', ')}`);
  if (!Array.isArray(data.steps) || !data.steps.length) throw new MapError([...problems, '"steps" must be a list with at least one step']);
  if (!Array.isArray(data.links || [])) throw new MapError([...problems, '"links" must be a list']);

  const steps = new Map();
  data.steps.forEach((step, i) => {
    const id = isObject(step) ? step.id : null;
    if (!isStepId(id)) {
      problems.push(`step ${i + 1}: "id" must look like <layer>.<area>.<name>, with layer ${Object.keys(LAYER_TYPES).join(', ')}`);
      return;
    }
    if (steps.has(id)) problems.push(`step ${i + 1}: ${id} is listed twice`);
    if (given(step.type) && !NODE_TYPES.has(step.type)) problems.push(`${id}: unknown type`);
    let workflows = step.workflows || [];
    if (!Array.isArray(workflows) || !workflows.every(isId)) {
      problems.push(`${id}: "workflows" must be a list of ids`);
      workflows = [];
    }
    for (const field of ['signature', 'code_ref']) {
      if (given(step[field]) && typeof step[field] !== 'string') problems.push(`${id}: "${field}" must be text`);
    }
    if (given(step.role) && !ROLES.includes(step.role)) problems.push(`${id}: "role" must be one of ${ROLES.join(', ')}`);
    for (const [field, most] of LIMITS) {
      const value = step[field];
      if (given(value) && !(typeof value === 'number' && value > 0 && value <= most)) {
        problems.push(`${id}: "${field}" must be a number above 0 and up to ${most}`);
      }
    }
    if (given(step.parallel_group) && !isId(step.parallel_group)) problems.push(`${id}: "parallel_group" must be an id`);
    let matchKeys = null;
    if (given(step.match_keys)) {
      matchKeys = matchKeysOf(step.match_keys);
      if (matchKeys === null) {
        problems.push(`${id}: "match_keys" must be an object with id and section (text) and routes and pages (lists of text)`);
      } else if (matchKeys.length > MATCH_MAX) {
        problems.push(`${id}: "match_keys" is too long (at most ${MATCH_MAX} characters)`);
      }
    }
    steps.set(id, { ...step, workflows: [...new Set(workflows)], match_keys: matchKeys });
  });

  const links = new Map();
  const notes = [];
  (data.links || []).forEach((link, i) => {
    const { from, to } = isObject(link) ? link : {};
    const missing = [from, to].filter((end) => !steps.has(end)).map((end) => (typeof end === 'string' ? end : '?'));
    const other = isObject(link) ? link.service : undefined;
    if (given(other) && (!isText(other) || other === data.service)) {
      problems.push(`link ${i + 1}: "service" must name another service`);
      return;
    }
    if (given(other) && missing.length === 1 && missing[0] === to && isStepId(to)) {
      // A call or handoff to another service: its step is in that service's map, not in this one
      notes.push(`link ${i + 1}: ${to} is a step of the ${other} service`);
    } else if (given(other) && !missing.length) {
      problems.push(`link ${i + 1}: ${to} is in steps; "service" is only for a step of another service`);
      return;
    } else if (missing.length === 1 && missing[0] === to && isStepId(to)) {
      problems.push(`link ${i + 1}: ${to} is not in steps (for a step of another service, add "service")`);
      return;
    } else if (missing.length) {
      problems.push(`link ${i + 1}: ${missing.join(', ').slice(0, 200)} is not in steps`);
      return;
    }
    if (given(link.type) && !EDGE_TYPES.has(link.type)) problems.push(`link ${i + 1}: unknown type`);
    if (given(link.condition) && typeof link.condition !== 'string') problems.push(`link ${i + 1}: "condition" must be text`);
    if (given(link.parallel_group) && !isId(link.parallel_group)) problems.push(`link ${i + 1}: "parallel_group" must be an id`);
    const key = `${from} ${to}`;
    if (from !== to && !links.has(key)) links.set(key, link);
  });
  if (problems.length) throw new MapError(problems);
  return { appId: data.app_id, service: data.service, sharing, steps, links, notes };
}

/**
 * The rows to send: one per step, one more for each further link into a step, and one more for
 * each further workflow a step starts. `parent` is the index of the row above.
 */
function plan({ steps, links }) {
  const ids = [...steps.keys()];
  const incoming = new Map(ids.map((id) => [id, []]));
  const outgoing = new Map(ids.map((id) => [id, []]));
  for (const { from, to } of links.values()) {
    if (!steps.has(to)) continue; // a step of another service is only a row under the step that calls it
    incoming.get(to).push(from);
    outgoing.get(from).push(to);
  }
  const members = new Map();
  for (const [id, step] of steps) {
    for (const workflow of step.workflows) members.set(workflow, [...(members.get(workflow) || []), id]);
  }
  const starts = new Map(); // step -> the workflows that begin there
  for (const [workflow, inside] of members) {
    const set = new Set(inside);
    const first = inside.filter((id) => !incoming.get(id).some((from) => set.has(from)));
    for (const id of first.length ? first : inside.slice(0, 1)) starts.set(id, [...(starts.get(id) || []), workflow]);
  }

  const rows = [];
  const index = new Map();
  const followed = new Set();
  const add = (id, { from = null, workflow = null, extra = true } = {}) => rows.push({
    id, workflow, extra, parent: from === null ? null : index.get(from), link: from === null ? {} : links.get(`${from} ${id}`),
  });

  const tops = new Set(ids.filter((id) => starts.has(id) || !incoming.get(id).length));
  for (const top of [...ids.filter((id) => tops.has(id)), ...ids.filter((id) => !tops.has(id))]) {
    const stack = [[top, null]];
    while (stack.length) {
      const [id, from] = stack.pop();
      if (index.has(id) || (from !== null && tops.has(id))) continue;
      if (from !== null) followed.add(`${from} ${id}`);
      add(id, { from, workflow: from === null ? (starts.get(id)?.[0] ?? null) : null, extra: false });
      index.set(id, rows.length - 1);
      for (const to of [...outgoing.get(id)].reverse()) stack.push([to, id]);
    }
  }
  for (const [key, { from, to }] of links) if (!followed.has(key)) add(to, { from });
  for (const [id, workflows] of starts) for (const workflow of workflows.slice(1)) add(id, { workflow });
  return rows;
}

/** Masked sharing: alias -> the real id (and code reference), for the local lookup file. */
function aliases({ appId, steps, links = new Map() }) {
  const key = maskKeyFor(appId) || '';
  const found = {};
  for (const [id, step] of steps) {
    found[mask(id, key)] = { id, ...(step.code_ref ? { code_ref: step.code_ref } : {}) };
    for (const workflow of step.workflows) found[mask(workflow, key, true)] = { id: workflow };
  }
  for (const { to } of links.values()) if (!steps.has(to)) found[mask(to, key)] = { id: to }; // another service's step
  return Object.fromEntries(Object.entries(found).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The map as AnoSys records (not filtered or encrypted yet). */
function records(app, runId = randomUUID()) {
  const masked = app.sharing === 'masked';
  const key = maskKeyFor(app.appId) || '';
  const rows = plan(app);
  const traceId = randomBytes(16).toString('hex');
  const spans = rows.map(() => randomBytes(8).toString('hex'));
  const now = Date.now();
  const identity = Object.fromEntries(Object.entries({
    'service.name': String(app.service || app.appId),
    'service.version': serviceVersion(),
    'anosys.env': 'discovery',
    'anosys.mode': 'discovery',
    'anosys.app_id': app.appId,
    'anosys.sharing_mode': app.sharing,
    'anosys.discovery_run_id': runId,
  }).filter(([, v]) => v));
  return rows.map((row, i) => {
    const step = app.steps.get(row.id) ?? {};
    const attributes = stepAttributes(row.id, { type: step.type, edge: row.link.type, workflow: row.workflow });
    if (masked) {
      attributes['anosys.node_id'] = mask(row.id, key);
      if (row.workflow) attributes['anosys.workflow_id'] = mask(row.workflow, key, true);
    } else {
      if (row.link.condition) attributes['anosys.condition'] = row.link.condition.slice(0, 200);
      if (step.signature && !row.extra) attributes['anosys.signature'] = step.signature.slice(0, 300);
      if (step.code_ref && !row.extra && app.sharing === 'full') attributes['anosys.code_ref'] = step.code_ref.slice(0, 300);
      if (step.match_keys && !row.extra) attributes['anosys.match_keys'] = step.match_keys;
      const group = row.link.parallel_group ?? (row.extra ? null : step.parallel_group);
      if (group) attributes['anosys.parallel_group'] = group;
    }
    if (!row.extra) { // what the code is for, never what it holds: sent in every sharing mode
      if (given(step.role)) attributes['anosys.security_role'] = step.role;
      if (given(step.budget_ms)) attributes['anosys.budget_ms'] = step.budget_ms;
      if (given(step.complexity)) attributes['anosys.complexity'] = step.complexity;
    }
    for (const [k, v] of Object.entries(identity)) if (k.startsWith('anosys.')) attributes[k] = v;
    attributes['anosys.discovery_seq'] = i + 1;
    return buildRecord({
      name: attributes['anosys.node_id'], traceId, spanId: spans[i], parentId: row.parent === null ? null : spans[row.parent],
      start: now + i, end: now + i + 1, attributes, resource: identity,
    });
  });
}

function load(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { throw new MapError([`can't read ${file} (${e.code || e.name})`]); }
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new MapError([`not valid JSON: ${e.message}`]); }
  return validate(data);
}

module.exports = { MAX_ROWS, MapError, aliases, load, plan, records, validate };
