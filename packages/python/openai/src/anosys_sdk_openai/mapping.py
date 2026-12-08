"""
Key mapping configuration for OpenAI spans.

Extends the core mapping with OpenAI-specific field mappings.
"""

from anosys_sdk_core.models import BASE_KEY_MAPPING, DEFAULT_STARTING_INDICES

# OpenAI-specific key mapping (extends core). Prompt-cache read tokens use the fixed slot of
# the Claude SDKs and the Claude Code hook, so the column means the same for every provider.
OPENAI_KEY_MAPPING = {
    **BASE_KEY_MAPPING,
    "gen_ai.usage.cache_read.input_tokens": "cvn4",
}

# Span attributes that carry prompt-cache read tokens, first found wins: the GenAI convention,
# traceAI, older GenAI names, and OpenInference.
CACHE_READ_KEYS = (
    "gen_ai.usage.cache_read.input_tokens",
    "gen_ai.usage.input_tokens.cache_read",
    "gen_ai.usage.cache_read_input_tokens",
    "gen_ai.usage.cache_read_tokens",
    "llm.token_count.prompt_details.cache_read",
)

# OpenAI starting indices (copy to avoid mutation)
OPENAI_STARTING_INDICES = DEFAULT_STARTING_INDICES.copy()
