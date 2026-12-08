"""
Span extraction hooks for AnoSys OpenAI SDK.

Provides functions to extract and transform OpenAI span information
into the format expected by the AnoSys API.
"""

import json
import re
from datetime import datetime
from typing import Any, Dict, Optional, Tuple

from anosys_sdk_core.util.json import dig, set_nested, to_str_or_none
from anosys_sdk_core.util.batching import assign, reassign
from anosys_sdk_openai.mapping import CACHE_READ_KEYS, OPENAI_KEY_MAPPING, OPENAI_STARTING_INDICES

_HOST_PROVIDERS = {
    "api.openai.com": "openai",
    "openrouter.ai": "openrouter",
    "api.anthropic.com": "anthropic",
    "generativelanguage.googleapis.com": "google",
    "api.deepseek.com": "deepseek",
    "api.mistral.ai": "mistralai",
    "api.x.ai": "xai",
    "api.groq.com": "groq",
    "api.together.ai": "together",
    "api.fireworks.ai": "fireworks",
    "api.perplexity.ai": "perplexity",
    "ollama.com": "ollama",
    "ai-gateway.vercel.sh": "vercel",
}

_PROVIDER_DEFAULT_HOSTS = {v: k for k, v in _HOST_PROVIDERS.items()}

_HOST_SUFFIXES = (
    (".openai.azure.com", "azure"),
    (".openai.azure.us", "azure"),
    (".services.ai.azure.com", "azure"),
    (".cognitiveservices.azure.com", "azure"),
    ("-aiplatform.googleapis.com", "vertexai"),
    (".cloud.databricks.com", "databricks"),
    (".gcp.databricks.com", "databricks"),
    (".azuredatabricks.net", "databricks"),
)

_MODEL_VENDOR_ALIASES = {"meta-llama": "meta", "x-ai": "xai", "mistral": "mistralai"}
_BARE_MODEL_PREFIXES = (
    ("claude-", "anthropic"),
    ("gemini-", "google"),
    ("deepseek-", "deepseek"),
    ("grok-", "xai"),
    ("mistral-", "mistralai"),
    ("mixtral-", "mistralai"),
    ("codestral-", "mistralai"),
)


def _provider_from_host(host: Optional[str]) -> Optional[str]:
    if not isinstance(host, str) or not host:
        return None
    clean = host.strip().lower().rstrip(".")
    if clean in _HOST_PROVIDERS:
        return _HOST_PROVIDERS[clean]
    for suffix, provider in _HOST_SUFFIXES:
        if clean.endswith(suffix):
            return provider
    return None


def _system_from_model(model: Optional[str]) -> Optional[str]:
    if not isinstance(model, str) or not model:
        return None
    clean = model.strip().lower()
    # Fireworks ids look like accounts/<owner>/models/<name>: the family is in the last segment.
    if clean.startswith("accounts/"):
        clean = clean.rsplit("/", 1)[-1]
    if "/" in clean:
        prefix = clean.split("/", 1)[0]
        if re.fullmatch(r"[a-z0-9][a-z0-9_-]*", prefix):
            return _MODEL_VENDOR_ALIASES.get(prefix, prefix)
    for prefix, sys_name in _BARE_MODEL_PREFIXES:
        if clean.startswith(prefix):
            return sys_name
    return None


def _resolve_provider_and_system(
    raw_provider: Optional[str],
    raw_system: Optional[str],
    server_address: Optional[str],
    model_name: Optional[str],
) -> Tuple[str, str]:
    """Derive accurate ``gen_ai.provider.name`` (gateway/host) and ``gen_ai.system``
    (model family) when an OpenAI-compatible client routes to OpenRouter, DeepSeek, etc."""
    host_provider = _provider_from_host(server_address)
    if raw_provider and str(raw_provider).lower() != "openai":
        provider = str(raw_provider)
    else:
        provider = host_provider or raw_provider or raw_system or "openai"

    model_system = _system_from_model(model_name)
    if raw_system and str(raw_system).lower() != "openai":
        system = str(raw_system)
    elif model_system:
        system = model_system
    elif str(provider).lower() != "openai":
        system = str(provider)
    else:
        system = raw_system or "openai"
    return str(provider), str(system)


_PROVIDER_SOURCE_TAGS = {
    "openrouter": "OpenRouterTelemetry",
    "anthropic": "AnthropicTelemetry",
    "azure": "AzureOpenAITelemetry",
    "deepseek": "DeepSeekTelemetry",
    "groq": "GroqTelemetry",
    "together": "TogetherTelemetry",
    "fireworks": "FireworksTelemetry",
    "mistralai": "MistralTelemetry",
    "xai": "XAITelemetry",
    "perplexity": "PerplexityTelemetry",
    "google": "GoogleTelemetry",
    "vertexai": "VertexAITelemetry",
    "ollama": "OllamaTelemetry",
    "databricks": "DatabricksTelemetry",
    "vercel": "VercelAIGatewayTelemetry",
}


def _resolve_source_tag(provider: str, system: str, server_address: Optional[str], default_tag: str) -> str:
    p = str(provider or "").lower()
    s = str(system or "").lower()
    if p in _PROVIDER_SOURCE_TAGS:
        return _PROVIDER_SOURCE_TAGS[p]
    host = str(server_address or "").strip().lower()
    is_default_openai_host = not host or host == "api.openai.com"
    if p == "openai" and s == "openai" and is_default_openai_host:
        return default_tag
    return "OpenAICompatibleTelemetry"


def flatten_messages(msgs):
    """
    Flatten message arrays into readable newline-separated strings.
    
    Extracts message content from various message formats (dicts with 'content',
    nested 'message' dicts, tool_calls) and joins them with '\\n---\\n'.
    
    Args:
        msgs: List of message dicts, dict with 'messages' key, or string
        
    Returns:
        Flattened string or None if no content found
    """
    if not msgs:
        return None
    messages = msgs if isinstance(msgs, list) else msgs.get("messages") if isinstance(msgs, dict) else None
    if isinstance(messages, list):
        parts = []
        for m in messages:
            if not isinstance(m, dict):
                continue
            role = (m.get("message", {}) or {}).get("role") or m.get("role")
            content = (m.get("message", {}) or {}).get("content") or m.get("content")
            if content:
                label = f"{role.capitalize()}: " if role else ""
                parts.append(f"{label}{content}")
            elif (m.get("message", {}) or {}).get("tool_calls"):
                label = f"{role.capitalize()}: " if role else "Assistant: "
                parts.append(f"{label}[Tool Calls]")
        return "\n\n".join(parts) if parts else None
    return str(msgs)


def _to_timestamp(dt_str: Optional[str]) -> Optional[int]:
    """Convert ISO datetime string to milliseconds timestamp."""
    if not dt_str:
        return None
    try:
        return int(datetime.fromisoformat(dt_str.replace('Z', '+00:00')).timestamp() * 1000)
    except (ValueError, AttributeError):
        return None


def _pick_token_count(*candidates: Any) -> Optional[Any]:
    """Return the first numeric token count, ignoring bools or nested dicts."""
    for val in candidates:
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return val
    return None


def deserialize_attributes(obj: Dict) -> Dict:
    """Deserialize flattened attributes into nested structure."""
    flat_attrs = obj.get("attributes", {})
    new_attrs = {}
    for key, value in flat_attrs.items():
        set_nested(new_attrs, key, value)
    obj["attributes"] = new_attrs
    return obj


def extract_span_info(span: Dict) -> Dict[str, Any]:
    """
    Extract and transform span information into AnoSys format.
    
    Includes OpenTelemetry semantic conventions for Gen AI.
    
    Args:
        span: Span dictionary from to_json()
        
    Returns:
        Transformed dictionary ready for AnoSys API
    """
    raw_attributes = span.get("attributes") or {}
    if not isinstance(raw_attributes, dict):
        raw_attributes = {}
    # Make a copy and deserialize nested attributes
    span = deserialize_attributes(span.copy())
    
    variables: Dict[str, Any] = {}
    key_to_cvs = OPENAI_KEY_MAPPING.copy()
    
    # Top-level metadata
    assign(variables, 'otel_record_type', 'AnoSys Trace')
    assign(variables, 'custom_mapping', json.dumps(key_to_cvs, indent=4))
    assign(variables, 'otel_observed_timestamp', datetime.utcnow().isoformat() + "Z")
    assign(variables, 'name', to_str_or_none(span.get('name')))
    assign(variables, 'trace_id', to_str_or_none(dig(span, 'context', 'trace_id')))
    assign(variables, 'span_id', to_str_or_none(dig(span, 'context', 'span_id')))
    assign(variables, 'trace_state', to_str_or_none(dig(span, 'context', 'trace_state')))
    assign(variables, 'parent_id', to_str_or_none(span.get('parent_id')))
    assign(variables, 'start_time', to_str_or_none(span.get('start_time')))
    assign(variables, 'cvn1', _to_timestamp(span.get('start_time')))
    assign(variables, 'end_time', to_str_or_none(span.get('end_time')))
    assign(variables, 'cvn2', _to_timestamp(span.get('end_time')))
    
    # Duration calculation
    start_ts = _to_timestamp(span.get('start_time'))
    end_ts = _to_timestamp(span.get('end_time'))
    if start_ts and end_ts:
        assign(variables, 'otel_duration_ms', end_ts - start_ts)
    
    # Status information
    status = span.get('status', {})
    if status:
        assign(variables, 'status', to_str_or_none(status))
        status_code = status.get('status_code')
        if status_code:
            status_map = {0: 'UNSET', 1: 'OK', 2: 'ERROR'}
            assign(variables, 'status_code', status_map.get(status_code, str(status_code)))
    
    # Attributes
    attributes = span.get('attributes', {})
    gen_ai = attributes.get('gen_ai', {})
    request_attrs = gen_ai.get('request', {})
    
    # Operation name from span name
    span_name = span.get('name', '')
    if span_name:
        operation = span_name.split('.')[0] if '.' in span_name else span_name
        assign(variables, 'gen_ai.operation.name', operation)
    
    # Server address (only default to api.openai.com when provider is openai)
    resource_attrs = (dig(span, 'resource', 'attributes') or {})
    explicit_server_addr = (
        resource_attrs.get('server.address') or
        dig(attributes, 'server', 'address') or
        attributes.get('server.address') or
        attributes.get('net.peer.name')
    )
    server_port = (
        resource_attrs.get('server.port') or 
        dig(attributes, 'server', 'port') or
        attributes.get('server.port') or 
        attributes.get('net.peer.port') or 
        443
    )
    assign(variables, 'server.port', server_port)
    assign(variables, 'service.name', resource_attrs.get('service.name') or 'unknown_service')
    assign(variables, 'attributes', attributes)
    
    # Extract model and parameters
    llm_attrs = attributes.get('llm', {})
    invocation_params = llm_attrs.get('invocation_parameters')
    
    if not invocation_params:
        invocation_params = request_attrs.get('parameters')
    
    if isinstance(invocation_params, str):
        try:
            invocation_params = json.loads(invocation_params)
        except json.JSONDecodeError:
            invocation_params = {}
    
    # Request configuration
    model_name = llm_attrs.get('model_name')
    if not model_name:
        model_name = request_attrs.get('model')
    if not model_name:
        model_name = dig(request_attrs, 'parameters', 'model')
    
    provider_name, system_name = _resolve_provider_and_system(
        dig(gen_ai, 'provider', 'name'),
        gen_ai.get('system') or llm_attrs.get('vendor') or llm_attrs.get('system'),
        explicit_server_addr,
        to_str_or_none(model_name),
    )
    server_addr = explicit_server_addr or _PROVIDER_DEFAULT_HOSTS.get(provider_name.lower()) or (
        'api.openai.com' if provider_name.lower() == 'openai' else None
    )
    if server_addr:
        assign(variables, 'server.address', server_addr)
    assign(variables, 'gen_ai.system', system_name)
    assign(variables, 'gen_ai.provider.name', provider_name)

    if model_name:
        assign(variables, 'gen_ai.request.model', to_str_or_none(model_name))
    
    if isinstance(invocation_params, dict):
        temperature = invocation_params.get('temperature')
        max_tokens = invocation_params.get('max_tokens')
        top_p = invocation_params.get('top_p')
        top_k = invocation_params.get('top_k')
        frequency_penalty = invocation_params.get('frequency_penalty')
        presence_penalty = invocation_params.get('presence_penalty')
        stop_sequences = invocation_params.get('stop')
        seed = invocation_params.get('seed')
        n = invocation_params.get('n')
        
        if temperature is not None:
            assign(variables, 'gen_ai.request.temperature', temperature)
        if max_tokens is not None:
            assign(variables, 'gen_ai.request.max_tokens', max_tokens)
        if top_p is not None:
            assign(variables, 'gen_ai.request.top_p', top_p)
        if top_k is not None:
            assign(variables, 'gen_ai.request.top_k', top_k)
        if frequency_penalty is not None:
            assign(variables, 'gen_ai.request.frequency_penalty', frequency_penalty)
        if presence_penalty is not None:
            assign(variables, 'gen_ai.request.presence_penalty', presence_penalty)
        if stop_sequences is not None:
            assign(variables, 'gen_ai.request.stop_sequences', stop_sequences)
        if seed is not None:
            assign(variables, 'gen_ai.request.seed', seed)
        if n is not None:
            assign(variables, 'gen_ai.request.choice.count', n)
        
        # Fallback for other gen_ai parameters if not already assigned
        for key, val in invocation_params.items():
            if key in ['temperature', 'top_p', 'top_k', 'max_tokens', 'presence_penalty', 'frequency_penalty', 'seed']:
                if variables.get(f'gen_ai.request.{key}') is None:
                    assign(variables, f'gen_ai.request.{key}', val)
        
        # Tool choice
        tool_choice = invocation_params.get('tool_choice')
        if tool_choice is not None:
            assign(variables, 'gen_ai.request.tool_choice', to_str_or_none(tool_choice))
    
    # Extract output information
    output_attr = attributes.get('output', {})
    response_model = None
    response_id = None
    finish_reasons = []
    output_type = None
    output_value = {}
    
    if isinstance(output_attr, dict):
        output_value = output_attr.get('value') or {}
        if isinstance(output_value, str):
            try:
                output_value = json.loads(output_value)
            except json.JSONDecodeError:
                pass
        
        if isinstance(output_value, dict):
            response_id = output_value.get('id')
            response_model = output_value.get('model')
            object_type = output_value.get('object')
            
            if object_type:
                if 'chat' in object_type:
                    output_type = 'text'
                elif 'embedding' in object_type:
                    output_type = 'embedding'
                elif 'image' in object_type:
                    output_type = 'image'
            
            # JSON mode check (invocation_params is None for non-LLM spans,
            # e.g. custom tool/agent spans emitted by user code)
            if isinstance(invocation_params, dict) and \
                    dig(invocation_params, 'response_format', 'type') == 'json_object':
                output_type = 'json'
            
            # Finish reasons
            choices = output_value.get('choices', [])
            if isinstance(choices, list):
                for choice in choices:
                    if isinstance(choice, dict):
                        finish_reason = choice.get('finish_reason')
                        if finish_reason:
                            finish_reasons.append(finish_reason)
                            
    # Fallback to gen_ai structure for response info
    gen_ai_resp = gen_ai.get('response', {})
    if not response_id:
        response_id = gen_ai_resp.get('id')
    if not response_model:
        response_model = gen_ai_resp.get('model')
    if not finish_reasons:
        finish_reasons = gen_ai_resp.get('finish_reasons')
    if not output_type:
        output_type = dig(gen_ai, 'output', 'type')
    
    # Response & Usage
    if response_model:
        assign(variables, 'gen_ai.response.model', to_str_or_none(response_model))
    if response_id:
        assign(variables, 'gen_ai.response.id', to_str_or_none(response_id))
    if finish_reasons:
        assign(variables, 'gen_ai.response.finish_reasons', finish_reasons)
    if output_type:
        assign(variables, 'gen_ai.output.type', output_type)
    
    # Token usage - check both gen_ai.usage.* attributes and legacy llm.token_count
    usage_attr = gen_ai.get('usage', {})
    if isinstance(usage_attr, str):
        try:
            usage_attr = json.loads(usage_attr)
        except json.JSONDecodeError:
            usage_attr = {}
    
    token_count = llm_attrs.get('token_count', {})
    if isinstance(token_count, str):
        try:
            token_count = json.loads(token_count)
        except json.JSONDecodeError:
            token_count = {}
    
    if isinstance(token_count, dict) or isinstance(usage_attr, dict):
        if not isinstance(token_count, dict):
            token_count = {}
        if not isinstance(usage_attr, dict):
            usage_attr = {}
        
        input_tokens = _pick_token_count(
            raw_attributes.get('gen_ai.usage.input_tokens'),
            usage_attr.get('input_tokens'),
            token_count.get('prompt_tokens'),
            token_count.get('input_tokens'),
        )
        output_tokens = _pick_token_count(
            raw_attributes.get('gen_ai.usage.output_tokens'),
            usage_attr.get('output_tokens'),
            token_count.get('completion_tokens'),
            token_count.get('output_tokens'),
        )
        total_tokens = _pick_token_count(
            raw_attributes.get('gen_ai.usage.total_tokens'),
            usage_attr.get('total_tokens'),
            token_count.get('total_tokens'),
        )
        
        if input_tokens is not None:
            assign(variables, 'gen_ai.usage.input_tokens', input_tokens)
        if output_tokens is not None:
            assign(variables, 'gen_ai.usage.output_tokens', output_tokens)
        if total_tokens is not None:
            assign(variables, 'gen_ai.usage.total_tokens', total_tokens)
        elif input_tokens is not None and output_tokens is not None:
            assign(variables, 'gen_ai.usage.total_tokens', input_tokens + output_tokens)

    # Prompt-cache read tokens: from the span, else from the response's usage
    response_usage = output_value.get('usage') if isinstance(output_value, dict) else None
    if not isinstance(response_usage, dict):
        response_usage = {}
    cache_read = _pick_token_count(
        *(raw_attributes.get(key) for key in CACHE_READ_KEYS),
        dig(response_usage, 'prompt_tokens_details', 'cached_tokens'),
        dig(response_usage, 'input_tokens_details', 'cached_tokens'),
    )
    if cache_read is not None:
        assign(variables, 'gen_ai.usage.cache_read.input_tokens', cache_read)
    
    # Input messages
    input_messages = None
    input_msg_attr = llm_attrs.get('input_messages', {})
    if isinstance(input_msg_attr, dict):
        input_messages = input_msg_attr.get('input_messages')
    elif isinstance(input_msg_attr, list):
        input_messages = input_msg_attr
    
    # Fallback to gen_ai structure
    if not input_messages:
        input_messages = dig(gen_ai, 'input', 'messages')
        if isinstance(input_messages, dict):
            input_messages = input_messages.get('messages')
            
    if not input_messages and isinstance(invocation_params, dict):
        input_messages = invocation_params.get('messages')
        
    if input_messages:
        assign(variables, 'gen_ai.input.messages', to_str_or_none(input_messages))
    
    # Output messages
    output_messages = None
    output_msg_attr = llm_attrs.get('output_messages', {})
    if isinstance(output_msg_attr, dict):
        output_messages = output_msg_attr.get('output_messages')
    elif isinstance(output_msg_attr, list):
        output_messages = output_msg_attr
    
    # Fallback to gen_ai structure
    if not output_messages:
        output_messages = dig(gen_ai, 'output', 'messages')
        if isinstance(output_messages, dict):
            output_messages = output_messages.get('messages')
            
    if not output_messages and isinstance(output_value, dict):
        choices = output_value.get('choices', [])
        if choices:
            messages = [choice.get('message') for choice in choices if choice.get('message')]
            if messages:
                output_messages = messages
                
    if output_messages:
        assign(variables, 'gen_ai.output.messages', to_str_or_none(output_messages))
    
    # System instructions
    system_content = gen_ai.get('system_instructions') or llm_attrs.get('system')
    
    # Try to find system role in input messages
    if not system_content and input_messages:
        if isinstance(input_messages, list):
            for msg in input_messages:
                if isinstance(msg, dict):
                    inner = msg.get('message') if isinstance(msg.get('message'), dict) else msg
                    if inner.get('role') == 'system':
                        system_content = inner.get('content')
                        break
        elif isinstance(input_messages, str):
            try:
                parsed_messages = json.loads(input_messages)
                if isinstance(parsed_messages, list):
                    for msg in parsed_messages:
                        if isinstance(msg, dict):
                            inner = msg.get('message') if isinstance(msg.get('message'), dict) else msg
                            if inner.get('role') == 'system':
                                system_content = inner.get('content')
                                break
            except json.JSONDecodeError:
                pass
    if system_content:
        assign(variables, 'gen_ai.system_instructions', to_str_or_none(system_content))
    
    # Tools
    tools = llm_attrs.get('tools')
    if not tools:
        tools = dig(gen_ai, 'tool', 'definitions')
        
    if not tools and isinstance(invocation_params, dict):
        tools = invocation_params.get('tools')
    if tools:
        assign(variables, 'gen_ai.tool.definitions', to_str_or_none(tools))
    
    # Legacy LLM fields
    assign(variables, 'llm_tools', to_str_or_none(llm_attrs.get('tools')))
    assign(variables, 'llm_token_count', to_str_or_none(llm_attrs.get('token_count')))
    assign(variables, 'llm_output_messages', to_str_or_none(
        llm_attrs.get('output_messages')))
    assign(variables, 'llm_input_messages', to_str_or_none(
        llm_attrs.get('input_messages')))
    assign(variables, 'llm_model', to_str_or_none(model_name))
    assign(variables, 'llm_invocation_parameters', to_str_or_none(invocation_params))
    assign(variables, 'llm_system', to_str_or_none(llm_attrs.get('system')))
    
    # Input/Output with fallbacks
    # Prioritize flattened messages for llm_input to catch the actual user query
    # If we have both system instructions and messages, combine them nicely
    input_parts = []
    if system_content:
        input_parts.append(f"System: {system_content}")
    
    flattened_input = flatten_messages(input_messages)
    if flattened_input:
        input_parts.append(flattened_input)
        
    input_val = "\n\n".join(input_parts) if input_parts else (
        dig(attributes, 'input', 'value') or 
        dig(attributes, 'raw', 'input')
    )
    
    # Prioritize flattened messages for llm_output
    output_val = (
        flatten_messages(output_messages) or 
        output_attr.get('value') or 
        dig(attributes, 'raw', 'output')
    )
    
    assign(variables, 'llm_input', to_str_or_none(input_val))
    assign(variables, 'llm_output', to_str_or_none(output_val))
    
    # Kind information
    kind_val = (
        dig(gen_ai, 'span', 'kind') or 
        dig(attributes, 'fi', 'span', 'kind') or 
        dig(attributes, 'span', 'kind')
    )
    assign(variables, 'gen_ai.span.kind', to_str_or_none(kind_val))
    assign(variables, 'kind', to_str_or_none(kind_val))
    
    # Resource
    assign(variables, 'otel_resource', json.dumps(dig(span, 'resource', 'attributes'), default=str))
    assign(variables, 'from_source', _resolve_source_tag(provider_name, system_name, server_addr, "openAI_Python_Telemetry"))
    
    # Streaming
    is_streaming = invocation_params.get('stream', False) if isinstance(invocation_params, dict) else False
    if is_streaming:
        assign(variables, 'is_streaming', True)
    
    # Events
    if span.get('events'):
        assign(variables, 'events', json.dumps(span['events'], default=str))
    
    # Raw data
    assign(variables, "raw", json.dumps(span, default=str))
    
    return reassign(variables, key_to_cvs, OPENAI_STARTING_INDICES.copy())
