import { setNested } from 'anosys-sdk-core';
import { assign, reassign, CACHE_READ_KEYS, OPENAI_KEY_MAPPING, OPENAI_STARTING_INDICES } from './mapping.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

function toTimestamp(dtStr) {
  if (!dtStr) return null;
  try { return Math.floor(new Date(dtStr).getTime()); } catch { return null; }
}


function deserializeAttributes(attributes) {
  const result = {};
  for (const [key, value] of Object.entries(attributes)) {
    setNested(result, key, value);
  }
  return result;
}

function toStrOrNull(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'object') {
    try { return JSON.stringify(val); } catch { return String(val); }
  }
  return String(val);
}

const HOST_PROVIDERS = {
  'api.openai.com': 'openai',
  'openrouter.ai': 'openrouter',
  'api.anthropic.com': 'anthropic',
  'generativelanguage.googleapis.com': 'google',
  'api.deepseek.com': 'deepseek',
  'api.mistral.ai': 'mistralai',
  'api.x.ai': 'xai',
  'api.groq.com': 'groq',
  'api.together.ai': 'together',
  'api.fireworks.ai': 'fireworks',
  'api.perplexity.ai': 'perplexity',
  'ollama.com': 'ollama',
  'ai-gateway.vercel.sh': 'vercel',
};

const PROVIDER_DEFAULT_HOSTS = Object.fromEntries(
  Object.entries(HOST_PROVIDERS).map(([host, provider]) => [provider, host]),
);

const HOST_SUFFIXES = [
  ['.openai.azure.com', 'azure'],
  ['.openai.azure.us', 'azure'],
  ['.services.ai.azure.com', 'azure'],
  ['.cognitiveservices.azure.com', 'azure'],
  ['-aiplatform.googleapis.com', 'vertexai'],
  ['.cloud.databricks.com', 'databricks'],
  ['.gcp.databricks.com', 'databricks'],
  ['.azuredatabricks.net', 'databricks'],
];

const MODEL_VENDOR_ALIASES = { 'meta-llama': 'meta', 'x-ai': 'xai', mistral: 'mistralai' };
const BARE_MODEL_PREFIXES = [
  ['claude-', 'anthropic'],
  ['gemini-', 'google'],
  ['deepseek-', 'deepseek'],
  ['grok-', 'xai'],
  ['mistral-', 'mistralai'],
  ['mixtral-', 'mistralai'],
  ['codestral-', 'mistralai'],
];

function providerFromHost(host) {
  if (typeof host !== 'string' || !host) return null;
  const clean = host.trim().toLowerCase().replace(/\.+$/, '');
  if (HOST_PROVIDERS[clean]) return HOST_PROVIDERS[clean];
  for (const [suffix, provider] of HOST_SUFFIXES) {
    if (clean.endsWith(suffix)) return provider;
  }
  return null;
}

function systemFromModel(model) {
  if (typeof model !== 'string' || !model) return null;
  let clean = model.trim().toLowerCase();
  // Fireworks ids look like accounts/<owner>/models/<name>: the family is in the last segment.
  if (clean.startsWith('accounts/')) clean = clean.split('/').pop();
  if (clean.includes('/')) {
    const prefix = clean.split('/', 1)[0];
    if (/^[a-z0-9][a-z0-9_-]*$/.test(prefix)) {
      return MODEL_VENDOR_ALIASES[prefix] ?? prefix;
    }
  }
  for (const [prefix, sys] of BARE_MODEL_PREFIXES) {
    if (clean.startsWith(prefix)) return sys;
  }
  return null;
}

/**
 * Derive accurate `gen_ai.provider.name` (gateway/host) and `gen_ai.system` (model family)
 * when an OpenAI-compatible client routes to OpenRouter, DeepSeek, Groq, Azure, etc.
 */
function resolveProviderAndSystem(rawProvider, rawSystem, serverAddress, modelName) {
  const hostProvider = providerFromHost(serverAddress);
  const provider = (rawProvider && String(rawProvider).toLowerCase() !== 'openai')
    ? String(rawProvider)
    : (hostProvider ?? rawProvider ?? rawSystem ?? 'openai');
  const modelSystem = systemFromModel(modelName);
  const system = (rawSystem && String(rawSystem).toLowerCase() !== 'openai')
    ? String(rawSystem)
    : (modelSystem ?? (String(provider).toLowerCase() !== 'openai' ? provider : (rawSystem ?? 'openai')));
  return { provider, system };
}

const PROVIDER_SOURCE_TAGS = {
  openrouter: 'OpenRouterTelemetry',
  anthropic: 'AnthropicTelemetry',
  azure: 'AzureOpenAITelemetry',
  deepseek: 'DeepSeekTelemetry',
  groq: 'GroqTelemetry',
  together: 'TogetherTelemetry',
  fireworks: 'FireworksTelemetry',
  mistralai: 'MistralTelemetry',
  xai: 'XAITelemetry',
  perplexity: 'PerplexityTelemetry',
  google: 'GoogleTelemetry',
  vertexai: 'VertexAITelemetry',
  ollama: 'OllamaTelemetry',
  databricks: 'DatabricksTelemetry',
  vercel: 'VercelAIGatewayTelemetry',
};

function resolveSourceTag(provider, system, serverAddress, defaultTag) {
  const p = String(provider || '').toLowerCase();
  const s = String(system || '').toLowerCase();
  if (PROVIDER_SOURCE_TAGS[p]) return PROVIDER_SOURCE_TAGS[p];
  const host = String(serverAddress || '').trim().toLowerCase();
  const isDefaultOpenAIHost = !host || host === 'api.openai.com';
  if (p === 'openai' && s === 'openai' && isDefaultOpenAIHost) return defaultTag;
  return 'OpenAICompatibleTelemetry';
}

// ── Main span extraction ──────────────────────────────────────────────────────

export function extractSpanInfo(span) {
  const variables = {};
  const keyToCvs = { ...OPENAI_KEY_MAPPING };

  assign(variables, 'otel_record_type', 'AnoSys Trace');
  assign(variables, 'custom_mapping', JSON.stringify(keyToCvs));

  // IDs and trace context
  const ctx = span.context ?? span.spanContext ?? {};
  assign(variables, 'trace_id', toStrOrNull(ctx.trace_id ?? ctx.traceId));
  assign(variables, 'span_id',  toStrOrNull(ctx.span_id  ?? ctx.spanId));
  assign(variables, 'kind', String(span.kind ?? 'INTERNAL').split('.').pop().toUpperCase());
  assign(variables, 'trace_state', toStrOrNull(ctx.trace_state ?? ctx.traceState));
  assign(variables, 'parent_id', toStrOrNull(span.parent_id ?? span.parentSpanId));
  assign(variables, 'name', toStrOrNull(span.name));

  // Timestamps
  const startMs = toTimestamp(span.start_time);
  const endMs   = toTimestamp(span.end_time);
  assign(variables, 'otel_observed_timestamp', new Date().toISOString());
  if (span.start_time) assign(variables, 'start_time', span.start_time);
  if (span.end_time)   assign(variables, 'end_time', span.end_time);
  assign(variables, 'cvn1', startMs);
  assign(variables, 'cvn2', endMs);
  if (startMs != null && endMs != null) assign(variables, 'otel_duration_ms', endMs - startMs);

  // Status
  const status = span.status ?? {};
  assign(variables, 'status_code', toStrOrNull(status.status_code ?? status.code));

  // Resource
  if (span.resource?.attributes) {
    assign(variables, 'otel_resource', JSON.stringify(span.resource.attributes));
  }

  // Attributes
  const raw = span.attributes ?? {};
  const attrs = deserializeAttributes(raw);

  const genAi  = attrs.gen_ai ?? {};
  const llm    = attrs.llm ?? {};
  const req    = genAi.request ?? {};
  const resp   = genAi.response ?? {};
  const usage  = genAi.usage ?? {};

  if (span.name) {
    const op = span.name.includes('.') ? span.name.split('.')[0] : span.name;
    assign(variables, 'gen_ai.operation.name', op);
  }

  const resAttrs = span.resource?.attributes ?? {};
  const explicitServerAddress = toStrOrNull(attrs.server?.address ?? resAttrs['server.address'] ?? raw['net.peer.name']);
  assign(variables, 'server.port',    toStrOrNull(attrs.server?.port ?? resAttrs['server.port'] ?? 443));

  // Request parameters
  const modelName = toStrOrNull(req.model ?? req.parameters?.model ?? llm.model_name);
  const { provider, system } = resolveProviderAndSystem(
    genAi.provider?.name,
    genAi.system ?? llm.vendor ?? llm.system,
    explicitServerAddress,
    modelName,
  );
  const serverAddress = explicitServerAddress ?? PROVIDER_DEFAULT_HOSTS[String(provider).toLowerCase()] ?? (
    String(provider).toLowerCase() === 'openai' ? 'api.openai.com' : null
  );
  assign(variables, 'server.address', serverAddress);
  assign(variables, 'gen_ai.system',        toStrOrNull(system));
  assign(variables, 'gen_ai.provider.name', toStrOrNull(provider));
  assign(variables, 'gen_ai.request.model', modelName);
  assign(variables, 'gen_ai.request.temperature',        toStrOrNull(req.temperature ?? llm.invocation_parameters?.temperature));
  assign(variables, 'gen_ai.request.top_p',              toStrOrNull(req.top_p));
  assign(variables, 'gen_ai.request.top_k',              toStrOrNull(req.top_k));
  assign(variables, 'gen_ai.request.max_tokens',         toStrOrNull(req.max_tokens ?? llm.invocation_parameters?.max_tokens));
  assign(variables, 'gen_ai.request.frequency_penalty',  toStrOrNull(req.frequency_penalty));
  assign(variables, 'gen_ai.request.presence_penalty',   toStrOrNull(req.presence_penalty));
  assign(variables, 'gen_ai.request.stop_sequences',     toStrOrNull(req.stop_sequences));
  assign(variables, 'gen_ai.request.seed',               toStrOrNull(req.seed));
  assign(variables, 'gen_ai.request.choice.count',       toStrOrNull(req.choice?.count));
  assign(variables, 'gen_ai.request.encoding_formats',   toStrOrNull(req.encoding_formats));
  assign(variables, 'gen_ai.request.tool_choice',        toStrOrNull(req.tool_choice ?? req.parameters?.tool_choice));

  // Response
  assign(variables, 'gen_ai.response.model',          toStrOrNull(resp.model));
  assign(variables, 'gen_ai.response.id',             toStrOrNull(resp.id));
  assign(variables, 'gen_ai.response.finish_reasons', toStrOrNull(resp.finish_reasons));
  assign(variables, 'gen_ai.output.type',             toStrOrNull(genAi.output?.type));

  // Usage / tokens
  function pickTokenCount(...candidates) {
    for (const val of candidates) {
      if (typeof val === 'number' && Number.isFinite(val)) return val;
    }
    return null;
  }
  const tokenCount = pickTokenCount(llm.token_count?.total_tokens, llm.usage?.total_tokens);
  const inputTokens = pickTokenCount(
    raw['gen_ai.usage.input_tokens'],
    usage.input_tokens,
    llm.token_count?.prompt_tokens,
    llm.token_count?.input_tokens,
    llm.usage?.input_tokens,
  );
  const outputTokens = pickTokenCount(
    raw['gen_ai.usage.output_tokens'],
    usage.output_tokens,
    llm.token_count?.completion_tokens,
    llm.token_count?.output_tokens,
    llm.usage?.output_tokens,
  );
  const totalTokens = pickTokenCount(
    raw['gen_ai.usage.total_tokens'],
    usage.total_tokens,
    llm.token_count?.total_tokens,
    llm.usage?.total_tokens,
  ) ?? (inputTokens != null && outputTokens != null ? inputTokens + outputTokens : null);
  assign(variables, 'gen_ai.usage.input_tokens',  inputTokens);
  assign(variables, 'gen_ai.usage.output_tokens', outputTokens);
  assign(variables, 'gen_ai.usage.total_tokens',  totalTokens);

  // Prompt-cache read tokens: from the span, else from the response's usage
  let outputValue = attrs.output?.value;
  if (typeof outputValue === 'string') {
    try { outputValue = JSON.parse(outputValue); } catch { outputValue = null; }
  }
  const responseUsage = (outputValue && typeof outputValue === 'object' && outputValue.usage) || {};
  const cacheRead = pickTokenCount(
    ...CACHE_READ_KEYS.map((key) => raw[key]),
    responseUsage.prompt_tokens_details?.cached_tokens,
    responseUsage.input_tokens_details?.cached_tokens,
  );
  assign(variables, 'gen_ai.usage.cache_read.input_tokens', cacheRead);

  // Messages and content
  function flattenMessages(msgs) {
    if (!msgs) return null;
    const messages = Array.isArray(msgs) ? msgs : (msgs.messages || null);
    if (Array.isArray(messages)) {
      return messages.map(m => {
        const content = m.message?.content || m.content;
        if (content) return content;
        const toolCalls = m.tool_calls || m.message?.tool_calls;
        if (toolCalls) return typeof toolCalls === 'string' ? toolCalls : JSON.stringify(toolCalls);
        return JSON.stringify(m);
      }).filter(Boolean).join('\n---\n');
    }
    return msgs;
  }

  // gen_ai_*_messages are JSON columns: the message arrays as JSON; llm_input / llm_output: the text
  let inputMessages  = genAi.input?.messages ?? llm.input_messages;
  let outputMessages = genAi.output?.messages ?? llm.output_messages;

  if (typeof inputMessages === 'string') {
    try {
      const parsed = JSON.parse(inputMessages);
      if (Array.isArray(parsed) || (parsed && typeof parsed === 'object')) inputMessages = parsed;
    } catch { /* keep as string */ }
  }
  if (typeof outputMessages === 'string') {
    try {
      const parsed = JSON.parse(outputMessages);
      if (Array.isArray(parsed) || (parsed && typeof parsed === 'object')) outputMessages = parsed;
    } catch { /* keep as string */ }
  }

  // Fallback to span events if instrumentation recorded messages as events
  if ((!inputMessages || !outputMessages) && Array.isArray(span.events)) {
    const extractedInputs = [];
    const extractedOutputs = [];
    for (const ev of span.events) {
      const name = ev.name || ev.attributes?.['event.name'];
      const body = ev.body || ev.attributes || {};
      const content = body.content || ev.attributes?.['gen_ai.prompt'] || ev.attributes?.['gen_ai.completion'];
      if (name === 'gen_ai.system.message' || name === 'gen_ai.user.message') {
        const role = name.includes('system') ? 'system' : 'user';
        if (content) extractedInputs.push({ role, content });
      } else if (name === 'gen_ai.assistant.message' || name === 'gen_ai.choice') {
        const msg = body.message || {};
        const outContent = msg.content || content;
        if (outContent) extractedOutputs.push({ role: 'assistant', content: outContent });
      }
    }
    if (!inputMessages && extractedInputs.length > 0) inputMessages = extractedInputs;
    if (!outputMessages && extractedOutputs.length > 0) outputMessages = extractedOutputs;
  }

  if (inputMessages)  assign(variables, 'gen_ai.input.messages',  JSON.stringify(inputMessages));
  if (outputMessages) assign(variables, 'gen_ai.output.messages', JSON.stringify(outputMessages));
  const toolInput = raw['gen_ai.tool.call.arguments'] ?? genAi.tool?.call?.arguments;
  const toolOutput = raw['gen_ai.tool.call.result'] ?? genAi.tool?.call?.result;
  const rawLlmInput = (raw['llm_input'] ?? attrs['llm_input']) || null;
  const rawLlmOutput = (raw['llm_output'] ?? attrs['llm_output']) || null;
  assign(variables, 'llm_input',  toStrOrNull(rawLlmInput ?? attrs.input?.value ?? flattenMessages(inputMessages) ?? toolInput));
  assign(variables, 'llm_output', toStrOrNull(rawLlmOutput ?? attrs.output?.value ?? flattenMessages(outputMessages) ?? toolOutput));
  assign(variables, 'gen_ai.system_instructions', toStrOrNull(genAi.system_instructions ?? llm.system));
  assign(variables, 'gen_ai.tool.definitions',    toStrOrNull(genAi.tool?.definitions ?? llm.tools));

  // Kind information
  const spanKind = raw['gen_ai.span.kind'] ?? genAi.span?.kind ?? raw['span.kind'] ?? attrs.span?.kind ?? (raw['gen_ai.operation.name'] === 'execute_tool' || span.name?.startsWith('execute_tool') ? 'TOOL' : null);
  if (spanKind) {
    assign(variables, 'gen_ai.span.kind', toStrOrNull(spanKind));
  }

  // User context and Model Config
  const userCtx = attrs.user_context ?? attrs.anosys?.user_context;
  if (userCtx) assign(variables, 'user_context', userCtx);

  const modelConfig = req.parameters ?? llm.invocation_parameters;
  if (modelConfig) assign(variables, 'llm_invocation_parameters', modelConfig);

  // Streaming
  let parsedConfig = modelConfig;
  if (typeof parsedConfig === 'string') {
    try { parsedConfig = JSON.parse(parsedConfig); } catch { /* ignore */ }
  }
  const isStreaming = !!(
    raw['llm.is_streaming'] ??
    raw['gen_ai.is_streaming'] ??
    req.parameters?.stream ??
    (typeof parsedConfig === 'object' && parsedConfig?.stream)
  );
  assign(variables, 'is_streaming', isStreaming);

  // Source tag (specific for known gateways/providers, generic for custom endpoints, legacy default for OpenAI)
  assign(variables, 'from_source', resolveSourceTag(provider, system, serverAddress, 'openAI_Traces'));

  // Events
  if (span.events && span.events.length > 0) {
    assign(variables, 'events', JSON.stringify(span.events));
  }
  
  // Backwards compatibility for old names
  assign(variables, 'llm_model_name', toStrOrNull(req.model ?? llm.model_name));
  // llm_token_count is a JSON column
  const tokenCounts = llm.token_count ?? (usage.total_tokens ?? tokenCount) ?? null;
  if (tokenCounts !== null) {
    assign(variables, 'llm_token_count', JSON.stringify(typeof tokenCounts === 'object' ? tokenCounts : { total: tokenCounts }));
  }

  // Raw data capture - ALWAYS mandatory
  assign(variables, 'raw', JSON.stringify(span));

  return reassign(variables, keyToCvs, { ...OPENAI_STARTING_INDICES });
}
