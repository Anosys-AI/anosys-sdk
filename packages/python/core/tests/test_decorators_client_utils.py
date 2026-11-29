"""Tests for core decorators, HTTP client, context, and JSON utilities."""

import asyncio
import contextvars
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
import requests

from anosys_sdk_core.client import AnosysClient
from anosys_sdk_core.context import (
    clean_contextvars,
    clear_user_context,
    extract_session_id,
    extract_token,
    set_user_context,
)
from anosys_sdk_core import decorators
from anosys_sdk_core.privacy import FULL, METADATA, OFF
from anosys_sdk_core.util.json import (
    format_timestamp,
    safe_serialize,
    set_nested,
    to_json_fallback,
    to_str_or_none,
)


def test_decorators_sync_async_generators_and_errors(monkeypatch):
    sent = []
    monkeypatch.setattr(decorators, "send_app_record", lambda url, data: sent.append((url, data)) or True)
    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", FULL)

    decorators.setup_api(path="https://example.invalid/ingest", starting_indices={"string": 50})
    assert decorators._log_api_url == "https://example.invalid/ingest"
    assert decorators._starting_indices["string"] == 50

    # Sync + kwargs
    @decorators.anosys_logger(source="sync.fn")
    def add(a, b=1):
        return a + b

    assert add(2, b=3) == 5
    assert sent[-1][1]["llm_output"] == "5"

    # Sync error
    @decorators.anosys_logger(source="sync.err")
    def boom():
        raise ValueError("sync failure")

    with pytest.raises(ValueError, match="sync failure"):
        boom()
    assert "ValueError" in sent[-1][1]["cvs199"]
    assert "sync failure" in sent[-1][1]["cvs199"]

    # Sync generator (strings joined + dicts list)
    @decorators.anosys_logger(source="sync.gen")
    def gen_str():
        yield "hello "
        yield "world"

    assert list(gen_str()) == ["hello ", "world"]
    assert sent[-1][1]["llm_output"] == "hello world"

    @decorators.anosys_logger(source="sync.gen_err")
    def gen_err():
        yield 1
        raise RuntimeError("gen boom")

    with pytest.raises(RuntimeError, match="gen boom"):
        list(gen_err())
    assert "RuntimeError" in sent[-1][1]["cvs199"]

    # Async function & error
    @decorators.anosys_logger(source="async.fn")
    async def async_ok(x):
        return x * 2

    @decorators.anosys_logger(source="async.err")
    async def async_fail():
        raise KeyError("missing")

    assert asyncio.run(async_ok(6)) == 12
    assert sent[-1][1]["llm_output"] == "12"

    with pytest.raises(KeyError):
        asyncio.run(async_fail())
    assert "KeyError" in sent[-1][1]["cvs199"]

    # Async generator & error
    @decorators.anosys_logger(source="async.gen")
    async def async_gen():
        yield "a"
        yield "b"

    @decorators.anosys_logger(source="async.gen_nums")
    async def async_gen_nums():
        yield 1
        raise ValueError("agen")

    async def collect(it):
        return [x async for x in it]

    assert asyncio.run(collect(async_gen())) == ["a", "b"]
    assert sent[-1][1]["llm_output"] == "ab"

    with pytest.raises(ValueError, match="agen"):
        asyncio.run(collect(async_gen_nums()))
    assert "ValueError" in sent[-1][1]["cvs199"]

    # OFF skips sending, raw logger works & handles errors
    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", OFF)
    before = len(sent)
    assert add(1, 2) == 3
    assert decorators.anosys_raw_logger({"event": "x"}) is False
    assert len(sent) == before

    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", FULL)
    assert decorators.anosys_raw_logger(None) is True
    assert decorators.anosys_raw_logger({"event": "click"}) is True

    monkeypatch.setattr(decorators, "prepare_app_record", lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("prep fail")))
    assert decorators.anosys_raw_logger({"event": "bad"}) is False
    add(1, 1)  # _log_payload catches exception cleanly

    monkeypatch.setattr(decorators, "resolve_api_key", lambda: "https://resolved.invalid/ingest")
    decorators.setup_api()
    assert decorators._log_api_url == "https://resolved.invalid/ingest"


def test_client_send_and_errors(monkeypatch):
    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", FULL)
    monkeypatch.setattr("anosys_sdk_core.client.resolve_api_key", lambda key=None: f"https://example.invalid/{key or 'env'}")

    c = AnosysClient(api_key="mykey", timeout=3)
    assert c.api_url == "https://example.invalid/mykey"

    posted = []

    class FakeResp:
        def __init__(self, status=200):
            self.status_code = status

        def raise_for_status(self):
            if self.status_code >= 400:
                raise requests.exceptions.HTTPError(f"HTTP {self.status_code}")

    monkeypatch.setattr("anosys_sdk_core.client.post_record", lambda url, payload, timeout=5: posted.append(payload) or FakeResp(200))
    resp = c.send({"name": "step", "input": "hi", "source": "client-test"})
    assert resp.status_code == 200
    assert posted[0]["otel_name"] == "step"
    assert posted[0]["cvs200"] == "client-test"

    # send_batch & metadata stripping
    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", METADATA)
    results = c.send_batch([{"cvs17": "svc", "llm_input": "secret"}])
    assert len(results) == 1
    assert "llm_input" not in posted[-1]

    # OFF skips send
    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", OFF)
    assert c.send({"cvs17": "svc"}) is None

    # RequestException returns None
    monkeypatch.setenv("ANOSYS_COLLECTION_LEVEL", FULL)
    monkeypatch.setattr("anosys_sdk_core.client.post_record", lambda *a, **kw: FakeResp(500))
    assert c.send({"cvs17": "svc"}) is None
    monkeypatch.setattr("anosys_sdk_core.client.post_record", lambda *a, **kw: None)
    assert c.send({"cvs17": "svc"}) is None


def test_context_objects_and_json_utilities():
    clear_user_context()
    obj_ctx = SimpleNamespace(session_id="obj-sess", token="obj-tok")
    set_user_context(obj_ctx)
    assert extract_session_id() == "obj-sess"
    assert extract_token() == "obj-tok"

    cv = contextvars.ContextVar("demo_cv", default="inside")
    unset_cv = contextvars.ContextVar("unset_cv")
    cleaned = clean_contextvars({"a": [cv, unset_cv], "b": cv})
    assert cleaned["a"][0] == "inside"
    assert cleaned["a"][1] is None
    assert cleaned["b"] == "inside"
    clear_user_context()

    dt = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc)
    assert format_timestamp(None) is None
    assert format_timestamp(dt).endswith("Z")
    assert format_timestamp("2026-01-01T12:00:00") == "2026-01-01T12:00:00Z"
    assert format_timestamp("plain") == "plain"

    class HasDump:
        def model_dump(self):
            return {"d": 1}

    class BadDump:
        def model_dump(self):
            raise RuntimeError("dump fail")

    assert to_json_fallback(HasDump()) == {"d": 1}
    assert to_json_fallback(BadDump())["error"] == "dump fail"
    assert to_str_or_none(None) is None
    assert to_str_or_none({"k": 1}) == '{"k": 1}'

    class BadSafe:
        def dict(self):
            raise ValueError("nope")

    assert safe_serialize(BadSafe()) == "[Unserializable: nope]"
    nested = {}
    set_nested(nested, "llm.input_messages.0.message.content", '{"ok": true}')
    assert nested["llm"]["input_messages"][0]["message"]["content"] == {"ok": True}
