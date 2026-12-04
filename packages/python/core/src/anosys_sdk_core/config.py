"""
Configuration management for AnoSys SDK.

Handles API key resolution, URL configuration, and environment variable parsing.
"""

import logging
import os
from typing import Optional

import requests
from dotenv import dotenv_values

from anosys_sdk_core.transport import DRY_RUN_URL, is_dry_run
from anosys_sdk_core.util.suppress import suppressed

# Load only safe API configuration variables from .env (never overwrite os.environ
# and never load untrusted variables such as ANOSYS_CONSENT_FILE or hook endpoints).
_SAFE_DOTENV_KEYS = ("ANOSYS_API_KEY", "ANOSYS_API_URL", "ANOSYS_RESOLVER_URL")
try:
    for _k, _v in dotenv_values().items():
        if _k in _SAFE_DOTENV_KEYS and _v is not None and _k not in os.environ:
            os.environ[_k] = _v
except Exception:
    pass

logger = logging.getLogger(__name__)

# Default API endpoints — override via environment variables for custom deployments
DEFAULT_API_URL = os.getenv("ANOSYS_API_URL", "https://www.anosys.ai")
API_KEY_RESOLVER_URL = os.getenv("ANOSYS_RESOLVER_URL", "https://console.anosys.ai/api/resolveapikeys")



_told_no_key = False  # said once per process, however many loggers start


def get_env_bool(var_name: str, default: bool = True) -> bool:
    """
    Get a boolean value from an environment variable.
    
    Args:
        var_name: Name of the environment variable
        default: Default value if variable is not set
        
    Returns:
        Boolean value from the environment variable
    """
    value = os.getenv(var_name)
    
    if value is None:
        return default
    
    value_str = value.strip().lower()
    if value_str in ('1', 'true', 'yes', 'on'):
        return True
    elif value_str in ('0', 'false', 'no', 'off'):
        return False
    else:
        return bool(value_str)


def fetch_api_key_info(api_key: str, timeout: float = 10, user_agent: Optional[str] = None) -> dict:
    """Ask the console what a key is: ``POST <resolver>`` with the key in a JSON
    body (``{"apikey": ..., "type": "anosys"}``), so it stays out of URLs and
    access logs. A console that predates the POST answers 404/405; then the
    older ``GET <resolver>?apikey=...`` is tried once. Returns the JSON response
    (``{"apiUrl": ...}``). Raises requests exceptions or ValueError; the key is
    never part of the message."""
    resolver_url = os.getenv("ANOSYS_RESOLVER_URL") or API_KEY_RESOLVER_URL
    headers = {"Accept": "application/json"}
    if user_agent:
        headers["User-Agent"] = user_agent
    with suppressed():
        response = requests.post(resolver_url, json={"apikey": api_key, "type": "anosys"},
                                 headers={**headers, "Content-Type": "application/json"}, timeout=timeout)
        if response.status_code in (404, 405):
            response = requests.get(resolver_url, params={"apikey": api_key}, headers=headers, timeout=timeout)
    if not 200 <= response.status_code < 300:
        # raise_for_status() would put the request URL (with ?apikey=) in the message
        raise requests.exceptions.HTTPError(f"HTTP {response.status_code}")
    data = response.json()
    if not isinstance(data, dict):
        raise ValueError("unexpected resolver response")
    return data


_CC_TYPES = ("cc", "claudecode", "codex", "antigravity")
_OTEL_TYPES = ("t", "otel")


def validate_api_key_type(api_key: Optional[str], key_type: str, timeout: float = 10,
                          user_agent: Optional[str] = None) -> bool:
    """True when the console resolves ``api_key`` to an endpoint of ``key_type``:
    a CC (Claude Code / Codex / Antigravity) endpoint for cc|claudecode|codex|antigravity,
    an OTel endpoint for otel|t. False on any error (installers only warn)."""
    return check_api_key_type(api_key, key_type, timeout=timeout, user_agent=user_agent) == "ok"


def check_api_key_type(api_key: Optional[str], key_type: str, timeout: float = 10,
                       user_agent: Optional[str] = None) -> str:
    """Like validate_api_key_type, but tells "the console says this is another kind
    of key" ("wrong-type") apart from "could not ask the console" ("unknown":
    network error, non-2xx, unreadable answer). "ok" when it is a key of key_type."""
    if not api_key:
        return "wrong-type"
    try:
        api_url = str(fetch_api_key_info(api_key, timeout=timeout, user_agent=user_agent).get("apiUrl") or "")
    except Exception:
        return "unknown"
    lower = str(key_type).lower()
    if api_url and lower in _CC_TYPES and "/cc/" in api_url:
        return "ok"
    if api_url and lower in _OTEL_TYPES and "/t/" in api_url:
        return "ok"
    return "wrong-type"


def resolve_api_key(api_key: Optional[str] = None, timeout: int = 10) -> str:
    """
    Resolve the API key to the ingestion URL for this key.

    Returns "" when there is no key or it cannot be resolved: nothing is sent
    then (telemetry is never posted to a default site).

    Args:
        api_key: AnoSys API key (defaults to ANOSYS_API_KEY env var)
        timeout: Request timeout in seconds
    """
    if is_dry_run():
        return DRY_RUN_URL  # never contacted: the transport drops every upload

    explicit = os.getenv("ANOSYS_API_URL", "").strip()
    if explicit:
        return explicit  # a self-hosted or test endpoint set on purpose

    if api_key is None:
        api_key = os.getenv('ANOSYS_API_KEY')

    if not api_key:
        global _told_no_key
        if not _told_no_key:
            _told_no_key = True
            logger.info("ANOSYS_API_KEY not found; AnoSys telemetry is disabled. Get a key at "
                        "https://console.anosys.ai/collect/integrationoptions")
        return ""

    try:
        url = fetch_api_key_info(api_key, timeout=timeout).get("apiUrl") or ""
        if not url:
            logger.error("The AnoSys API key was not recognised; telemetry is disabled")
        return url
    except (requests.exceptions.RequestException, ValueError) as e:
        # the key is never logged
        logger.error("Could not resolve the AnoSys API key (%s); telemetry is disabled", type(e).__name__)
        return ""


def get_api_url(override_url: Optional[str] = None) -> str:
    """
    Get the API URL for logging.
    
    Args:
        override_url: Optional URL to use instead of resolving
        
    Returns:
        The API URL to use for logging
    """
    if override_url:
        return override_url
    return resolve_api_key()
