'use strict';

/**
 * Claude model pricing for cost estimates (USD).
 *
 * Source: https://platform.claude.com/docs/en/about-claude/pricing, checked
 * 2026-11-29. The table lives in pricing.json, which is kept byte-identical to
 * the Python package's copy (a test checks this).
 *
 * Models are matched by family id, so dated and platform variants resolve
 * (`claude-opus-4-5-20251101`, `anthropic.claude-sonnet-4-5-20250929-v1:0`,
 * `claude-sonnet-4-5@20250929`, `claude-opus-4-6[1m]`), but a new minor
 * version (`claude-opus-4-9`) does not silently take another model's price:
 * an id that matches no family has no price, and the cost is null.
 */

const TABLE = require('./pricing.json');

const PER_TOKEN = 1 / 1000000;
// What may follow a family id: a date snapshot, a Bedrock version, an alias, or Claude Code's `[1m]`.
const SUFFIX = /^(?:$|[-@]\d{8}|-v\d|-latest|:|\[)/;

function normalizeModelId(model) {
  if (typeof model !== 'string') return null;
  const id = model.trim().toLowerCase();
  if (!id) return null;
  const at = id.indexOf('claude-');
  return at > 0 ? id.slice(at) : id; // drop `us.anthropic.` / `anthropic.` / `global.anthropic.` prefixes
}

/** The pricing family for a model id, or null when it has no known price. */
function findFamily(model) {
  const id = normalizeModelId(model);
  if (!id) return null;
  for (const family of TABLE.families) {
    for (const key of family.ids) {
      if (id.startsWith(key) && SUFFIX.test(id.slice(key.length))) return family;
    }
  }
  return null;
}

/** Cache-creation tokens split by TTL. Without a split, writes are 5-minute (the API default). */
function splitCacheCreation(usage) {
  const u = usage || {};
  const raw = u.cache_creation;
  if (raw && typeof raw === 'object') {
    const w5m = Number(raw.ephemeral_5m_input_tokens) || 0;
    const w1h = Number(raw.ephemeral_1h_input_tokens) || 0;
    return { w5m, w1h, total: w5m + w1h };
  }
  const flat = typeof raw === 'number' ? raw : (Number(u.cache_creation_input_tokens) || 0);
  return { w5m: flat, w1h: 0, total: flat };
}

/**
 * Per-token rates for a model at a prompt size (input + cache read + cache
 * write tokens of the request) and speed. Null when the price is unknown,
 * including fast mode on a model without published fast-mode prices.
 */
function resolveRates(model, { promptTokens = 0, speed = null } = {}) {
  const family = findFamily(model);
  if (!family) return null;
  let inRate = family.in;
  let outRate = family.out;
  if (speed === 'fast') {
    if (!family.fast) return null;
    inRate = family.fast.in;
    outRate = family.fast.out;
  } else if (family.longContext && promptTokens > family.longContext.above) {
    inRate = family.longContext.in;
    outRate = family.longContext.out;
  }
  return {
    input: inRate * PER_TOKEN,
    output: outRate * PER_TOKEN,
    cacheWrite5m: inRate * TABLE.cacheWrite5mMultiplier * PER_TOKEN,
    cacheWrite1h: inRate * TABLE.cacheWrite1hMultiplier * PER_TOKEN,
    cacheRead: inRate * family.cacheReadMultiplier * PER_TOKEN,
  };
}

/** Cost of token counts at the given rates. */
function priceTokens(rates, { input = 0, output = 0, cacheRead = 0, cacheWrite5m = 0, cacheWrite1h = 0 }) {
  return (input * rates.input)
    + (output * rates.output)
    + (cacheRead * rates.cacheRead)
    + (cacheWrite5m * rates.cacheWrite5m)
    + (cacheWrite1h * rates.cacheWrite1h);
}

/**
 * Cost of one API response's `usage`. Null when the model or usage is
 * missing or the model has no known price.
 */
function calculateCost(model, usage) {
  if (!model || !usage) return null;
  const input = Number(usage.input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const cacheRead = Number(usage.cache_read_input_tokens) || 0;
  const write = splitCacheCreation(usage);
  const rates = resolveRates(model, { promptTokens: input + cacheRead + write.total, speed: usage.speed || null });
  if (!rates) return null;
  return priceTokens(rates, { input, output, cacheRead, cacheWrite5m: write.w5m, cacheWrite1h: write.w1h });
}

module.exports = {
  PRICING_TABLE: TABLE,
  normalizeModelId,
  findFamily,
  splitCacheCreation,
  resolveRates,
  priceTokens,
  calculateCost,
};
