"""
AnoSys SDK Core - Shared utilities for AnoSys integrations.

This package provides core functionality shared across all AnoSys SDK packages:
- Configuration and API key management
- HTTP client for Anosys API
- Function decorators for logging
- Data transformation utilities
"""

from anosys_sdk_core.config import get_api_url, get_env_bool, resolve_api_key
from anosys_sdk_core.client import AnosysClient
from anosys_sdk_core.decorators import anosys_logger, anosys_raw_logger, setup_api
from anosys_sdk_core.context import get_user_context, set_user_context
from anosys_sdk_core.session import (
    SESSION_KEY,
    AnosysSessionMiddleware,
    AnosysSessionSpanProcessor,
    current_session,
    install_session_processor,
    session_scope,
)
from anosys_sdk_core.models import BASE_KEY_MAPPING, CLAUDE_KEY_MAPPING
from anosys_sdk_core.genai import extract_genai_span_info
from anosys_sdk_core.encryption import (
    ANOSYS_ENCRYPTION_PREFIX,
    DEFAULT_ENCRYPTED_COLUMNS,
    derive_256_bit_key,
    derive_keys,
    encrypt_value,
    JSON_COLUMNS,
    encrypt,
    decrypt,
    get_encryption_key,
    get_target_columns,
    encrypt_payload,
)

from anosys_sdk_core.capture import (
    APP_METADATA_STRING_COLUMNS,
    app_consent_value,
    current_app_level,
    finalize_app_record,
    prepare_app_record,
    resolve_app_level,
    strip_content,
    accepts_span,
    owns_span,
    user_context_value,
)
from anosys_sdk_core.privacy import (
    OFF,
    METADATA,
    FULL,
    POLICY_VERSION,
    CONSENT_FIELD,
    CONSENT_COLUMN,
    consent_value,
    effective_level,
    filter_fields,
    prepare_hook_record,
    read_consent,
    write_consent,
)
from anosys_sdk_core.redaction import scrub_secrets
from anosys_sdk_core.transport import (
    PendingQueue,
    chunk_records,
    deliver,
    fit_record,
    max_batch_bytes,
    max_batch_records,
    flush_app_records,
    post_record,
    send_app_record,
    send_records,
)
from anosys_sdk_core.mcp_installer import (
    DEFAULT_MCP_URL,
    MCP_KEY_ENV,
    MCP_SERVER_NAME,
    PLATFORM_INTELLIGENCE_SKILL_MD,
    SKILL_NAME,
    add_mcp_install_flags,
    add_mcp_subparser,
    apply_install_mcp_flags,
    get_mcp_client_status,
    install_mcp_client,
    mcp_install_notes,
    is_uuid_like_key,
    prompt_hidden_mcp_key,
    resolve_mcp_key_from_env,
    resolve_mcp_targets,
    supported_mcp_harnesses,
    uninstall_mcp_client,
    validate_mcp_key_format,
    validate_mcp_url,
)

from anosys_sdk_core import xray

from importlib.metadata import version, PackageNotFoundError

try:
    __version__ = version("anosys-sdk-core")
except PackageNotFoundError:
    __version__ = "0.0.0"

# Backward-compat alias for users migrating from anosys-logger-4-openai
setup_decorator = setup_api

__all__ = [
    # App tracing (init, step, decision)
    "xray",
    # Config
    "get_api_url",
    "get_env_bool",
    "resolve_api_key",
    # Client
    "AnosysClient",
    # Decorators
    "anosys_logger",
    "anosys_raw_logger",
    "setup_api",
    "setup_decorator",
    # Context
    "get_user_context",
    "SESSION_KEY",
    "AnosysSessionMiddleware",
    "AnosysSessionSpanProcessor",
    "current_session",
    "install_session_processor",
    "session_scope",
    "set_user_context",
    # Models
    "BASE_KEY_MAPPING",
    "CLAUDE_KEY_MAPPING",
    # GenAI semantic conventions
    "extract_genai_span_info",
    # Encryption
    "ANOSYS_ENCRYPTION_PREFIX",
    "DEFAULT_ENCRYPTED_COLUMNS",
    "derive_256_bit_key",
    "derive_keys",
    "encrypt_value",
    "JSON_COLUMNS",
    # Privacy levels and consent
    "OFF",
    "METADATA",
    "FULL",
    "POLICY_VERSION",
    "APP_METADATA_STRING_COLUMNS",
    "app_consent_value",
    "current_app_level",
    "finalize_app_record",
    "prepare_app_record",
    "resolve_app_level",
    "strip_content",
    "user_context_value",
    "accepts_span",
    "owns_span",
    "CONSENT_FIELD",
    "CONSENT_COLUMN",
    "consent_value",
    "effective_level",
    "filter_fields",
    "prepare_hook_record",
    "read_consent",
    "write_consent",
    "scrub_secrets",
    # Size-limited delivery
    "PendingQueue",
    "chunk_records",
    "deliver",
    "fit_record",
    "max_batch_bytes",
    "max_batch_records",
    "send_records",
    "post_record",
    "send_app_record",
    "flush_app_records",
    "encrypt",
    "decrypt",
    "get_encryption_key",
    "get_target_columns",
    "encrypt_payload",
    # Public MCP & SKILL installer
    "DEFAULT_MCP_URL",
    "MCP_KEY_ENV",
    "MCP_SERVER_NAME",
    "PLATFORM_INTELLIGENCE_SKILL_MD",
    "SKILL_NAME",
    "add_mcp_install_flags",
    "add_mcp_subparser",
    "apply_install_mcp_flags",
    "get_mcp_client_status",
    "install_mcp_client",
    "mcp_install_notes",
    "is_uuid_like_key",
    "prompt_hidden_mcp_key",
    "resolve_mcp_key_from_env",
    "resolve_mcp_targets",
    "supported_mcp_harnesses",
    "uninstall_mcp_client",
    "validate_mcp_key_format",
    "validate_mcp_url",
]
