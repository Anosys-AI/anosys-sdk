// Key-to-column mapping for the OpenAI package. The tables and the assign /
// reassign helpers live in anosys-sdk-core (one implementation for every package,
// kept equal to the Python tables by the shared fixture); this module re-exports them.
import {
  BASE_KEY_MAPPING,
  CLAUDE_VALID_TYPES,
  DEFAULT_STARTING_INDICES,
  OTEL_AI_VALID_TYPES,
  assign,
  getTypeKey,
  reassign as coreReassign,
} from 'anosys-sdk-core';

export { BASE_KEY_MAPPING, CLAUDE_VALID_TYPES, DEFAULT_STARTING_INDICES, OTEL_AI_VALID_TYPES, assign, getTypeKey };

// Prompt-cache read tokens use the fixed slot of the Claude SDKs and the Claude Code hook, so the
// column means the same for every provider.
export const OPENAI_KEY_MAPPING = { ...BASE_KEY_MAPPING, 'gen_ai.usage.cache_read.input_tokens': 'cvn4' };

// Span attributes that carry prompt-cache read tokens, first found wins: the GenAI convention,
// traceAI, older GenAI names, and OpenInference.
export const CACHE_READ_KEYS = [
  'gen_ai.usage.cache_read.input_tokens',
  'gen_ai.usage.input_tokens.cache_read',
  'gen_ai.usage.cache_read_input_tokens',
  'gen_ai.usage.cache_read_tokens',
  'llm.token_count.prompt_details.cache_read',
];
export const OPENAI_STARTING_INDICES = { ...DEFAULT_STARTING_INDICES };

export function reassign(data, keyToCvs = OPENAI_KEY_MAPPING, startingIndices = null, validTypes = null) {
  return coreReassign(data, keyToCvs, startingIndices ?? OPENAI_STARTING_INDICES, validTypes);
}
