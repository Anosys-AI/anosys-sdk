'use strict';
/**
 * Outgoing fetch() calls, for what the standard instrumentations miss:
 * - model calls made over plain HTTP (a provider's REST API, an app's own gateway): recorded as AI
 *   calls with the operation, provider, model and the token counts the provider reported;
 * - every outgoing call on runtimes whose fetch is not undici (Bun, Deno), where the undici
 *   instrumentation sees nothing.
 * Only names and counts leave: the host, the method, the status, the model and token counts. Never
 * the URL path or query, headers, request or response text. Never changes the call or its result.
 */
const { otelApi } = require('../suppress.js');

const WRAPPED = Symbol.for('anosys.xray.fetch');
const MAX_JSON_BYTES = 8 * 1024 * 1024; // larger responses are not read for token counts

// Hosts of model providers: host suffix -> provider name (gen_ai.provider.name)
const AI_HOSTS = [
  ['api.openai.com', 'openai'], ['openai.azure.com', 'azure.ai.openai'], ['api.anthropic.com', 'anthropic'],
  ['api.voyageai.com', 'voyage'], ['api.cohere.com', 'cohere'], ['api.cohere.ai', 'cohere'], ['api.mistral.ai', 'mistral_ai'],
  ['generativelanguage.googleapis.com', 'gcp.gemini'], ['aiplatform.googleapis.com', 'gcp.vertex_ai'], ['api.groq.com', 'groq'],
  ['api.together.xyz', 'together'], ['api.fireworks.ai', 'fireworks'], ['openrouter.ai', 'openrouter'], ['api.deepseek.com', 'deepseek'],
  ['api.perplexity.ai', 'perplexity'], ['api.x.ai', 'xai'], ['bedrock-runtime.amazonaws.com', 'aws.bedrock'],
];
// The kind of model call, from the path (gen_ai.operation.name)
const OPERATIONS = [
  [/embed/i, 'embeddings'], [/rerank/i, 'rerank'], [/chat\/completions|\/messages\b|\/responses\b|converse|:generateContent|:streamGenerateContent|\/chat\b|invoke/i, 'chat'],
  [/completions/i, 'text_completion'],
];

/** Extra model hosts from ANOSYS_AI_HOSTS ("gateway.internal=litellm,llm.example.com=openai"): an app's own AI gateway. */
function extraHosts() {
  return String(process.env.ANOSYS_AI_HOSTS || '').split(',').map((e) => e.trim().split('='))
    .filter(([host, name]) => host && name && /^[a-z0-9_.]{1,40}$/i.test(name)).map(([host, name]) => [host.trim().toLowerCase(), name.trim()]);
}

function providerOf(host) {
  for (const [suffix, name] of [...extraHosts(), ...AI_HOSTS]) if (host === suffix || host.endsWith(`.${suffix}`)) return name;
  return null;
}

function operationOf(path) {
  for (const [pattern, name] of OPERATIONS) if (pattern.test(path)) return name;
  return 'chat';
}

const finite = (n) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined);

/** Token counts and the answering model from a provider's JSON response, in gen_ai terms. Counts only. */
function usageAttributes(json) {
  if (!json || typeof json !== 'object') return {};
  const u = json.usage ?? json.usageMetadata ?? json.meta?.billed_units ?? {};
  const input = finite(u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount ?? u.inputTokens ?? u.total_tokens);
  const output = finite(u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount ?? u.outputTokens
    ?? (u.total_tokens !== undefined && u.prompt_tokens === undefined && u.input_tokens === undefined ? 0 : undefined));
  const cached = finite(u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.cachedContentTokenCount);
  const out = {};
  if (input !== undefined) out['gen_ai.usage.input_tokens'] = input;
  if (output !== undefined) out['gen_ai.usage.output_tokens'] = output;
  if (cached) out['gen_ai.usage.cache_read.input_tokens'] = cached;
  if (typeof json.model === 'string' && json.model.length <= 200) out['gen_ai.response.model'] = json.model;
  const reasons = Array.isArray(json.choices) ? json.choices.map((c) => c?.finish_reason).filter((r) => typeof r === 'string')
    : typeof json.stop_reason === 'string' ? [json.stop_reason] : [];
  if (reasons.length) out['gen_ai.response.finish_reasons'] = reasons.slice(0, 8);
  return out;
}

/** The model named in a JSON request body, or null. Reads nothing else. */
function requestModel(body) {
  if (typeof body !== 'string' || body.length > MAX_JSON_BYTES || !body.includes('"model"')) return null;
  try {
    const model = JSON.parse(body)?.model;
    return typeof model === 'string' && model.length <= 200 ? model : null;
  } catch { return null; }
}

function describe(input, init) {
  const req = typeof Request !== 'undefined' && input instanceof Request ? input : null;
  const url = new URL(req ? req.url : String(input?.href ?? input));
  return { url, method: String(init?.method ?? req?.method ?? 'GET').toUpperCase(), body: init?.body };
}

/** Whether the span running now already describes a model call (an AI library's own instrumentation). */
function insideAiCall(span) {
  const a = span?.attributes ?? {};
  return Boolean(a['gen_ai.operation.name'] || a['gen_ai.system'] || a['gen_ai.provider.name'] || a['llm.system']);
}

/**
 * Wrap globalThis.fetch once. `allCalls`: record every outgoing call (no undici instrumentation sees
 * this runtime's fetch); otherwise only model calls. Calls outside any request or step are left alone.
 */
function instrumentFetch(tracer, { allCalls }) {
  const original = globalThis.fetch;
  if (typeof original !== 'function' || original[WRAPPED] || !tracer) return false;
  const api = otelApi();
  if (!api) return false;

  async function fetch(input, init) {
    let span = null;
    let provider = null;
    try {
      const active = api.trace.getActiveSpan();
      if (active && !insideAiCall(active)) {
        const { url, method, body } = describe(input, init);
        provider = providerOf(url.hostname);
        if (provider || allCalls) {
          const attributes = {
            'http.request.method': method, 'server.address': url.hostname,
            ...(url.port ? { 'server.port': Number(url.port) } : {}),
          };
          let name = method;
          if (provider) {
            const operation = operationOf(url.pathname);
            const model = requestModel(body);
            Object.assign(attributes, { 'gen_ai.operation.name': operation, 'gen_ai.provider.name': provider, ...(model ? { 'gen_ai.request.model': model } : {}) });
            name = `${operation} ${model ?? provider}`;
          }
          span = tracer.startSpan(name, { kind: api.SpanKind.CLIENT, attributes });
        }
      }
    } catch { span = null; }
    if (!span) return original.call(this, input, init);

    let response;
    try {
      response = await api.context.with(api.trace.setSpan(api.context.active(), span), () => original.call(this, input, init));
    } catch (error) {
      try {
        span.setAttribute('error.type', String(error?.name || 'Error').slice(0, 80));
        span.setStatus({ code: api.SpanStatusCode.ERROR });
        span.end();
      } catch { /* never break the call */ }
      throw error;
    }
    try {
      span.setAttribute('http.response.status_code', response.status);
      if (response.status >= 400) {
        span.setAttribute('error.type', String(response.status));
        span.setStatus({ code: api.SpanStatusCode.ERROR });
      }
      const type = response.headers?.get?.('content-type') ?? '';
      const size = Number(response.headers?.get?.('content-length') ?? 0);
      if (provider && response.ok && type.includes('json') && size <= MAX_JSON_BYTES) {
        // read a copy in the background; the app reads the response as before
        response.clone().json()
          .then((json) => { try { span.setAttributes(usageAttributes(json)); } catch { /* counts only */ } })
          .catch(() => {})
          .finally(() => { try { span.end(); } catch { /* ended */ } });
      } else {
        span.end();
      }
    } catch { try { span.end(); } catch { /* ended */ } }
    return response;
  }
  Object.defineProperty(fetch, WRAPPED, { value: original });
  globalThis.fetch = fetch;
  return true;
}

/** Undo instrumentFetch (tests). */
function restoreFetch() {
  if (globalThis.fetch?.[WRAPPED]) globalThis.fetch = globalThis.fetch[WRAPPED];
}

module.exports = { AI_HOSTS, instrumentFetch, operationOf, providerOf, requestModel, restoreFetch, usageAttributes };
