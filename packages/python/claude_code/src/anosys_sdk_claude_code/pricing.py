"""Claude model pricing for cost estimates (USD).

Source: https://platform.claude.com/docs/en/about-claude/pricing, checked
2026-11-29. The table lives in pricing.json, which is kept byte-identical to
the JS package's copy (packages/js/claude-code/src/pricing.json).

Models are matched by family id, so dated and platform variants resolve
(``claude-opus-4-5-20251101``, ``anthropic.claude-sonnet-4-5-20250929-v1:0``,
``claude-sonnet-4-5@20250929``, ``claude-opus-4-6[1m]``), but a new minor
version (``claude-opus-4-9``) does not silently take another model's price:
an id that matches no family has no price, and the cost is None.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict, Optional

PRICING_TABLE: Dict[str, Any] = json.loads((Path(__file__).with_name("pricing.json")).read_text(encoding="utf-8"))

_PER_TOKEN = 1 / 1000000
# What may follow a family id: a date snapshot, a Bedrock version, an alias, or Claude Code's `[1m]`.
_SUFFIX = re.compile(r"^(?:$|[-@]\d{8}|-v\d|-latest|:|\[)")


def normalize_model_id(model: Any) -> Optional[str]:
    if not isinstance(model, str):
        return None
    mid = model.strip().lower()
    if not mid:
        return None
    at = mid.find("claude-")
    return mid[at:] if at > 0 else mid  # drop `us.anthropic.` / `anthropic.` / `global.anthropic.`


def find_family(model: Any) -> Optional[Dict[str, Any]]:
    """The pricing family for a model id, or None when it has no known price."""
    mid = normalize_model_id(model)
    if not mid:
        return None
    for family in PRICING_TABLE["families"]:
        for key in family["ids"]:
            if mid.startswith(key) and _SUFFIX.match(mid[len(key):]):
                return family
    return None


def _num(value: Any) -> float:
    try:
        return float(value or 0)
    except (TypeError, ValueError):
        return 0.0


def split_cache_creation(usage: Optional[dict]) -> Dict[str, float]:
    """Cache-creation tokens split by TTL. Without a split, writes are 5-minute (the API default)."""
    u = usage or {}
    raw = u.get("cache_creation")
    if isinstance(raw, dict):
        w5m = _num(raw.get("ephemeral_5m_input_tokens"))
        w1h = _num(raw.get("ephemeral_1h_input_tokens"))
        return {"w5m": w5m, "w1h": w1h, "total": w5m + w1h}
    flat = _num(raw) if isinstance(raw, (int, float)) and not isinstance(raw, bool) else _num(u.get("cache_creation_input_tokens"))
    return {"w5m": flat, "w1h": 0.0, "total": flat}


def resolve_rates(model: Any, prompt_tokens: float = 0, speed: Optional[str] = None) -> Optional[Dict[str, float]]:
    """Per-token rates for a model at a prompt size (input + cache read + cache
    write tokens of the request) and speed. None when the price is unknown,
    including fast mode on a model without published fast-mode prices."""
    family = find_family(model)
    if family is None:
        return None
    in_rate, out_rate = family["in"], family["out"]
    if speed == "fast":
        if not family.get("fast"):
            return None
        in_rate, out_rate = family["fast"]["in"], family["fast"]["out"]
    elif family.get("longContext") and prompt_tokens > family["longContext"]["above"]:
        in_rate, out_rate = family["longContext"]["in"], family["longContext"]["out"]
    return {
        "input": in_rate * _PER_TOKEN,
        "output": out_rate * _PER_TOKEN,
        "cache_write_5m": in_rate * PRICING_TABLE["cacheWrite5mMultiplier"] * _PER_TOKEN,
        "cache_write_1h": in_rate * PRICING_TABLE["cacheWrite1hMultiplier"] * _PER_TOKEN,
        "cache_read": in_rate * family["cacheReadMultiplier"] * _PER_TOKEN,
    }


def price_tokens(rates: Dict[str, float], input: float = 0, output: float = 0, cache_read: float = 0,
                 cache_write_5m: float = 0, cache_write_1h: float = 0) -> float:
    return (input * rates["input"]) + (output * rates["output"]) + (cache_read * rates["cache_read"]) \
        + (cache_write_5m * rates["cache_write_5m"]) + (cache_write_1h * rates["cache_write_1h"])


def calculate_cost(model: Any, usage: Optional[dict]) -> Optional[float]:
    """Cost of one API response's ``usage``. None when the model or usage is
    missing or the model has no known price."""
    if not model or not usage:
        return None
    it = _num(usage.get("input_tokens"))
    ot = _num(usage.get("output_tokens"))
    cr = _num(usage.get("cache_read_input_tokens"))
    w = split_cache_creation(usage)
    rates = resolve_rates(model, it + cr + w["total"], usage.get("speed"))
    if rates is None:
        return None
    return price_tokens(rates, it, ot, cr, w["w5m"], w["w1h"])
