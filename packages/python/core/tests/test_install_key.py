"""Install-time API key resolution (same cases as packages/js/core/test/installKey.test.mjs)."""

import pytest

from anosys_sdk_core.hook_cli import mask_key, resolve_install_api_key


def test_key_precedence(tmp_path):
    key_file = tmp_path / "key"
    key_file.write_text("\n  file-key-1234  \nsecond line\n")
    env = {"ANOSYS_API_KEY": "env-key-5678", "ANOSYS_HOOK_APIKEY": "legacy-key-0000"}
    assert resolve_install_api_key(" flag-key ", str(key_file), env) == ("flag-key", "--api-key")
    assert resolve_install_api_key(None, str(key_file), env) == ("file-key-1234", f"--api-key-file {key_file}")
    assert resolve_install_api_key(None, None, env) == ("env-key-5678", "$ANOSYS_API_KEY")
    assert resolve_install_api_key(None, None, {"ANOSYS_HOOK_APIKEY": "legacy-key-0000"}) == ("legacy-key-0000", "$ANOSYS_HOOK_APIKEY")
    assert resolve_install_api_key(None, None, {}) == ("", None)


def test_missing_or_empty_file(tmp_path):
    with pytest.raises(ValueError, match="Cannot read --api-key-file"):
        resolve_install_api_key(None, str(tmp_path / "nope"), {})
    empty = tmp_path / "empty"
    empty.write_text("\n \n")
    with pytest.raises(ValueError, match="is empty"):
        resolve_install_api_key(None, str(empty), {})


def test_mask_key():
    assert mask_key("abcdefgh1234") == "********1234"
    assert mask_key("abc") == "****"
    assert mask_key("") == "****"
