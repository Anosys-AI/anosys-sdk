"""xRay: live tracing, the app map and the command line. Everything is sent to a local server."""

import asyncio
import http.server
import json
import os
import re
import subprocess
import sys
import textwrap
import threading
from pathlib import Path

import pytest

pytest.importorskip("opentelemetry.sdk")

from anosys_sdk_core import xray  # noqa: E402
from anosys_sdk_core.xray import _app_map, _names  # noqa: E402

CASES = json.loads((Path(__file__).resolve().parents[3] / "fixtures" / "xray_cases.json").read_text(encoding="utf-8"))
SESSION = "093a21d9-f8cc-4ad9-a7c2-36671127136d"


def attributes(record):
    return json.loads(record["cvs18"])


@pytest.fixture
def server():
    """A local ingestion server: ``records`` received, ``methods`` and ``headers`` of the requests."""
    class Handler(http.server.BaseHTTPRequestHandler):
        def answer(self):
            body = self.rfile.read(int(self.headers.get("content-length") or 0))
            self.server.methods.append(self.command)
            if self.command == "POST":
                data = json.loads(body)
                self.server.records.extend(data if isinstance(data, list) else [data])
                self.server.headers.append(dict(self.headers))
            else:
                self.server.calls.append({k.lower(): v for k, v in self.headers.items()})
            self.send_response(429 if "busy" in self.path else 200)
            self.end_headers()

        do_GET = do_POST = do_HEAD = answer

        def log_message(self, *args):
            pass

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    httpd.records, httpd.methods, httpd.headers, httpd.calls = [], [], [], []
    httpd.base = f"http://127.0.0.1:{httpd.server_port}"
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield httpd
    httpd.shutdown()
    httpd.server_close()


@pytest.fixture
def run(server, tmp_path):
    """Run an app in its own process (xRay is set up once per process): (exit code, output, error output)."""
    def start(code, *args, **env):
        clean = {k: v for k, v in os.environ.items() if not k.startswith("ANOSYS_")}
        clean.update({"ANOSYS_RESOLVER_URL": "http://127.0.0.1:9/none", "ANOSYS_API_URL": server.base + "/ingest", "BASE": server.base,
                      "ANOSYS_CONSENT_FILE": str(tmp_path / "consent.json"), **env})
        command = ["-m", "anosys_sdk_core.xray"] if code is None else ["-c", textwrap.dedent(code)]
        done = subprocess.run([sys.executable, *command, *args], env={k: v for k, v in clean.items() if v is not None},
                              cwd=tmp_path, capture_output=True, text=True, timeout=60)
        return done.returncode, done.stdout, done.stderr
    return start


# ── same answers as the JS package ────────────────────────────────────────────

def test_shared_names():
    for c in CASES["routes"]:
        assert _names.route_id(c["method"], c["template"]) == c["expected"]
    for c in CASES["masks"]:
        assert _names.mask(c["id"], c["key"], c["workflow"]) == c["expected"]
    for c in CASES["outcomes"]:
        assert _names.outcome_label(c["value"]) == c["expected"], c
    for c in CASES["ids"]:
        assert _names.clean_id(c["value"]) == c["expected"]


@pytest.mark.parametrize("sharing", ["full", "structure", "masked"])
def test_map_rows_carry_what_the_console_reads(sharing):
    expected = CASES["map"]["rows"][sharing]
    rows = _app_map.records(_app_map.validate({**CASES["map"]["file"], "sharing": sharing}), "run-1")
    spans = [r["otel_span_id"] for r in rows]
    assert len(set(spans)) == len(rows) == len(expected)
    for i, (row, want) in enumerate(zip(rows, expected)):
        got = attributes(row)
        assert want["attributes"].items() <= got.items()
        assert (spans.index(row["otel_parent_span_id"]) if row.get("otel_parent_span_id") else None) == want["parent"]
        assert [got[f"anosys.{k}"] for k in ("mode", "app_id", "discovery_run_id", "discovery_seq")] == ["discovery", "app-1", "run-1", i + 1]
        assert row["otel_span_id"] != row["otel_trace_id"]
        assert ("anosys.code_ref" in got) == ("anosys.code_ref" in want["attributes"])
    if sharing == "masked":
        assert not any(word in json.dumps(rows) for word in ("orders", "checkout", "cart"))


@pytest.mark.parametrize("sharing", ["full", "structure", "masked"])
def test_map_parallel_groups_and_match_keys(sharing):
    case = CASES["map_groups"]
    rows = _app_map.records(_app_map.validate({**case["file"], "sharing": sharing}), "run-1")
    keys = ("anosys.parallel_group", "anosys.match_keys")
    assert [{k: v for k, v in attributes(r).items() if k in keys} for r in rows] == case["attributes"][sharing]


@pytest.mark.parametrize("sharing", ["full", "structure", "masked"])
def test_map_rows_keep_what_the_console_reads_at_metadata(sharing):
    """ANOSYS_COLLECTION_LEVEL=metadata drops cvs18: the map's fields stay in cvs197."""
    from anosys_sdk_core.capture import finalize_app_record

    for file in (CASES["map"]["file"], CASES["map_groups"]["file"]):
        for row in _app_map.records(_app_map.validate({**file, "sharing": sharing}), "run-1"):
            sent = finalize_app_record(row, "metadata")
            assert "cvs18" not in sent
            kept = json.loads(sent["cvs197"])
            for key, value in attributes(row).items():
                if key in ("anosys.sharing_mode", "anosys.instrumentation_level"):
                    continue
                assert kept.get(key) == str(value), (sharing, key)


@pytest.mark.parametrize("case", CASES["bad_maps"], ids=lambda c: c["why"])
def test_bad_maps(case):
    with pytest.raises(_app_map.MapError) as e:
        _app_map.validate(case["file"])
    assert e.value.problems == case["problems"]


def test_map_rows_grow_with_links_not_paths():
    layers = [[f"fn.l{i}.s{j}" for j in range(5)] for i in range(8)]  # 5^8 paths
    links = [{"from": a, "to": b} for up, down in zip(layers, layers[1:]) for a in up for b in down]
    app = _app_map.validate({"version": 1, "app_id": "a", "steps": [{"id": s} for layer in layers for s in layer], "links": links})
    assert len(_app_map.plan(app)) == 40 + len(links) - 35  # one per step, one per link no step's own row stands for


# ── steps keep functions as they are ──────────────────────────────────────────

@pytest.fixture
def live(monkeypatch):
    """xRay on in this process, with every span kept here instead of sent."""
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

    from anosys_sdk_core.xray import _runtime

    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(_runtime, "_tracer", provider.get_tracer("anosys.xray"))
    return exporter.get_finished_spans


def test_step_sync_async_and_errors(live):
    from opentelemetry import trace

    @xray.step("fn.a.add", workflow="wf.x")
    def add(a: int, b: int = 2) -> int:
        """Adds."""
        return a + b

    error = ValueError("secret")

    @xray.step("agent.a.fail")
    async def fail():
        await asyncio.sleep(0)
        raise error

    assert (add(1), add.__name__, add.__doc__) == (3, "add", "Adds.")
    with pytest.raises(ValueError) as e:
        asyncio.run(fail())
    assert e.value is error
    with pytest.raises(KeyError):
        with xray.step("data.a.b"):
            raise KeyError("secret")
    assert not trace.get_current_span().get_span_context().is_valid
    first, second, third = live()
    assert first.attributes["anosys.workflow_id"] == "wf.x"
    assert (second.attributes["error.type"], third.attributes["error.type"]) == ("ValueError", "KeyError")
    assert not any("secret" in span.to_json() for span in live())


def test_step_generators_stream_as_before(live):
    from opentelemetry import trace

    closed = []

    @xray.step("agent.a.stream")
    def numbers(n):
        try:
            for i in range(n):
                got = yield i
                if got:
                    yield got
            return "end"
        finally:
            closed.append(1)

    @xray.step("agent.a.astream")
    async def letters():
        try:
            yield "a"
            xray.decision("fn.a.d", "yes")
            yield "b"
        finally:
            closed.append(1)

    async def read():
        seen = []
        async for letter in letters():
            assert not trace.get_current_span().get_span_context().is_valid
            seen.append(letter)
        return seen

    assert list(numbers(3)) == [0, 1, 2]
    g = numbers(2)
    assert (next(g), g.send("sent")) == (0, "sent")
    g.close()
    g = numbers(1)
    next(g)
    with pytest.raises(StopIteration) as stop:
        next(g)
    assert stop.value.value == "end"
    assert asyncio.run(read()) == ["a", "b"]
    assert len(closed) == 4
    spans = {s.name: s for s in live()}
    assert spans["fn.a.d"].parent.span_id == spans["agent.a.astream"].context.span_id


def test_steps_run_in_parallel_without_mixing(live):
    step = xray.step("agent.a.worker")

    @step
    async def worker(i):
        await asyncio.sleep(0.001 * (5 - i))
        xray.decision("fn.a.d", "yes")

    async def main():
        await asyncio.gather(*(worker(i) for i in range(5)))

    asyncio.run(main())
    parents = {s.context.span_id for s in live() if s.name == "agent.a.worker"}
    assert {s.parent.span_id for s in live() if s.name == "fn.a.d"} == parents and len(parents) == 5


def test_caught_errors_sizes_and_loops(live):
    @xray.step("fn.a.fetch")
    def fetch(rows):
        try:
            raise TimeoutError("secret")
        except TimeoutError as e:
            xray.caught(e)
        xray.caught(KeyError)
        xray.measure(size=len(rows), iterations=2)
        return [r for r in xray.loop(rows)] + [r for r in xray.loop(iter(rows))]

    assert fetch([1, 2, 3]) == [1, 2, 3, 1, 2, 3]
    with xray.step("fn.a.plain"):
        xray.caught("not an error")
        xray.measure(size=-1, iterations=True)
    span, plain = live()
    a = span.attributes
    assert (a["anosys.swallowed_count"], a["anosys.swallowed_type"]) == (2, "KeyError")
    assert (a["anosys.size"], a["anosys.iterations"]) == (3, 2 + 3 + 3)
    assert span.status.status_code.name == "OK" and "error.type" not in a
    assert plain.attributes["anosys.swallowed_count"] == 1 and "anosys.swallowed_type" not in plain.attributes
    assert "anosys.size" not in plain.attributes and "anosys.iterations" not in plain.attributes
    assert not any("secret" in s.to_json() for s in live())


def test_a_step_whose_result_says_it_failed_ends_as_failed(live):
    @xray.step("fn.a.lint")
    def lint():
        return {"phase": "lint", "status": "fail", "error": {"class": "InternalError", "message": "secret path"}}

    @xray.step("fn.a.fetch")
    async def fetch():
        return {"ok": False, "code": "not_found"}

    @xray.step("fn.a.fine")
    def fine(value):
        return value

    lint()
    asyncio.run(fetch())
    fine({"status": "partial"})
    fine([{"ok": False}])
    failed, fetched, partial, listed = live()
    assert failed.status.status_code.name == "ERROR"
    assert (failed.attributes["error.type"], failed.attributes["anosys.reported_failure"]) == ("InternalError", True)
    assert "secret" not in str(dict(failed.attributes))
    assert (fetched.status.status_code.name, fetched.attributes["error.type"]) == ("ERROR", "not_found")
    assert partial.status.status_code.name == "OK" and listed.status.status_code.name == "OK"


def test_caught_measure_and_loop_do_nothing_when_off():
    xray.caught(ValueError())
    xray.measure(size=1)
    assert list(xray.loop([1, 2])) == [1, 2]


def test_steps_say_which_thread_and_task_ran_them(live):
    import threading

    with xray.step("fn.a.sync"):
        pass

    async def main():
        with xray.step("fn.a.async"):
            pass

    asyncio.run(main())
    sync, run_async = live()
    assert sync.attributes["thread.id"] == threading.get_native_id() and "anosys.task" not in sync.attributes
    assert run_async.attributes["anosys.task"].startswith("Task-")


@pytest.mark.parametrize("value, on", [("1", True), ("true", True), ("", False), ("0", False)])
def test_fault_test_runs_are_labelled(monkeypatch, value, on):
    from anosys_sdk_core.xray import _runtime

    monkeypatch.setenv("ANOSYS_FAULT_TEST", value)
    assert ("anosys.fault_test" in _runtime._resource("app-1", "shop", "prod", "structure", "minimal")) is on


def test_a_telemetry_failure_never_reaches_the_app(monkeypatch):
    from anosys_sdk_core.xray import _runtime

    class Broken:
        def start_span(self, *args, **kwargs):
            raise RuntimeError("broken")

    monkeypatch.setattr(_runtime, "_tracer", Broken())
    assert xray.step("fn.a.b")(lambda: 1)() == 1
    with xray.step("fn.a.b"):
        pass
    xray.decision(object(), object())


# ── apps ──────────────────────────────────────────────────────────────────────

FASTAPI = """
    import json, os, requests
    from fastapi import APIRouter, FastAPI
    from fastapi.responses import StreamingResponse
    from fastapi.testclient import TestClient
    from anosys_sdk_core import xray
    app, orders, sub = FastAPI(), APIRouter(prefix="/orders"), FastAPI()

    @orders.post("/{order_id}/pay")
    def pay(order_id: str):
        with xray.step("data.orders.load"):
            requests.get(os.environ["BASE"] + "/x?token=secret")
        xray.decision("fn.orders.check", "approved")
        return {"id": order_id}

    @app.get("/stream")
    async def stream():
        async def parts():
            yield "a"
            xray.decision("fn.stream.next", True)
            yield "b"
        return StreamingResponse(parts())

    @sub.get("/thing/{i}")
    def thing(i: str):
        raise ValueError("secret")

    app.include_router(orders)
    app.mount("/sub", sub)
    on = [xray.init(app, app_id="app-1", service="shop", env="production", sharing=os.environ.get("SHARING")) for _ in range(2)]
    client = TestClient(app, raise_server_exceptions=False, headers={"baggage": "anosys.app_session=%s"})
    answers = [client.post("/orders/42secret/pay?q=secret"), client.get("/stream"), client.get("/sub/thing/secret"), client.get("/nope/secret")]
    print(json.dumps([on, [[a.status_code, a.text if a.is_success else ""] for a in answers]]))
    try:
        TestClient(app).get("/sub/thing/1")
    except ValueError as e:
        print("raised", e)
    xray.flush()
""" % SESSION
ANSWERS = [[200, '{"id":"42secret"}'], [200, "ab"], [500, ""], [404, ""]]


def works_with_fastapi():
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from anosys_sdk_core.xray.__main__ import _fastapi_problem

    if _fastapi_problem():
        pytest.skip("the installed FastAPI and OpenTelemetry releases don't work together")


def test_fastapi(run, server):
    works_with_fastapi()
    _, out, err = run(FASTAPI)
    first, second = out.strip().splitlines()
    assert json.loads(first) == [[True, True], ANSWERS], err
    assert second == "raised secret"
    records = [r for r in server.records if attributes(r).get("anosys.app_session") == SESSION]
    requests = [r for r in records if r["otel_kind"] == "SERVER"]
    assert [(r["otel_name"], r["otel_status_code"], attributes(r)["http.response.status_code"]) for r in requests] == [
        ("api.orders.post_order_id_pay", "OK", 200), ("api.stream.get", "OK", 200),
        ("api.sub.get_thing_i", "ERROR", 500), ("api.unmatched.get", "OK", 404)]
    by_name = {r["otel_name"]: r for r in records}
    assert by_name["data.orders.load"]["otel_parent_span_id"] == requests[0]["otel_span_id"]
    assert by_name["fn.stream.next"]["otel_parent_span_id"] == requests[1]["otel_span_id"]
    assert attributes(by_name["fn.orders.check"])["anosys.condition"] == "approved"
    resource = json.loads(requests[0]["otel_resource"])
    assert (resource["service.name"], resource["anosys.env"], resource["anosys.app_id"]) == ("shop", "prod", "app-1")
    # one random id for the process, on every record
    assert re.fullmatch(r"[0-9a-f]{32}", resource["service.instance.id"])
    assert {json.loads(r["otel_resource"])["service.instance.id"] for r in records} == {resource["service.instance.id"]}
    assert "secret" not in json.dumps(server.records)


def test_instance_id_is_new_after_a_fork(monkeypatch):
    from anosys_sdk_core.xray import _export

    first = _export.instance_id()
    assert _export.instance_id() == first
    monkeypatch.setattr(_export.os, "getpid", lambda: -1)
    assert _export.instance_id() != first


def test_instance_id_is_kept_at_every_level():
    from anosys_sdk_core.capture import structural_value

    assert json.loads(structural_value({"otel_resource": {"service.instance.id": "ab12"}})) == {"service.instance.id": "ab12"}


def test_masked_sharing_sends_aliases_only(run, server):
    works_with_fastapi()
    run(FASTAPI, SHARING="masked")
    assert _names.mask("api.orders.post_order_id_pay", "app-1") in {r["otel_name"] for r in server.records}
    assert not any(word in json.dumps(server.records) for word in ("orders", "thing", "secret"))


@pytest.mark.parametrize("env, on, lines", [
    ({"ANOSYS_ENABLED": "off"}, False, 0), ({"ANOSYS_API_URL": None}, False, 0),
    ({"ANOSYS_DRY_RUN": "true", "ANOSYS_API_URL": None}, True, 0)], ids=["kill switch", "no key", "dry run"])
def test_the_app_works_and_nothing_is_sent(run, server, env, on, lines):
    works_with_fastapi()
    _, out, err = run(FASTAPI, **env)
    assert json.loads(out.splitlines()[0]) == [[on, on], ANSWERS], err
    assert server.headers == []
    assert sum("xRay" in line for line in err.splitlines()) == lines


def test_flask(run, server):
    pytest.importorskip("flask")
    _, out, err = run("""
        from flask import Flask, Response, stream_with_context
        from anosys_sdk_core import xray
        app = Flask("x")

        @app.get("/ask/<int:i>")
        def ask(i):
            def parts():
                yield "1"
                xray.decision("fn.stream.next", "yes")
                yield "2"
            return Response(stream_with_context(parts()))

        @app.get("/boom")
        def boom():
            raise ValueError("secret")

        print(xray.init(app, app_id="a", service="s"), xray.init(app))
        client = app.test_client()
        headers = {"baggage": "anosys.app_session=%s"}
        print(client.get("/ask/3?q=secret", headers=headers).data, client.get("/boom", headers=headers).status_code)
    """ % SESSION)  # nothing flushed by hand: sent when the process ends
    assert out.splitlines() == ["True True", "b'12' 500"], err
    records = {r["otel_name"]: r for r in server.records}
    assert set(records) == {"api.ask.get_i", "api.boom.get", "fn.stream.next"} and len(server.records) == 3
    assert records["fn.stream.next"]["otel_parent_span_id"] == records["api.ask.get_i"]["otel_span_id"]
    assert records["api.boom.get"]["otel_status_code"] == "ERROR"
    assert all(attributes(r)["anosys.app_session"] == SESSION for r in server.records)
    assert "secret" not in json.dumps(server.records)


def test_django(run, server):
    pytest.importorskip("django")
    _, out, err = run("""
        import sys, types
        from django.conf import settings
        from django.http import HttpResponse, StreamingHttpResponse
        from django.urls import include, path
        settings.configure(ROOT_URLCONF="urls", ALLOWED_HOSTS=["*"], SECRET_KEY="x", DATABASES={},
                           MIDDLEWARE=["anosys_sdk_core.xray.django_middleware"])
        import django; django.setup()
        from anosys_sdk_core import xray

        def show(request, pk):
            xray.decision("fn.a.d", "yes")
            return HttpResponse("ok")

        async def slow(request):
            return HttpResponse("slow")

        def boom(request):
            raise ValueError("secret")

        urls = types.ModuleType("urls")
        urls.urlpatterns = [path("shop/", include([path("items/<int:pk>/", show)])), path("slow", slow), path("boom", boom),
                            path("stream", lambda request: StreamingHttpResponse(iter(["a", "b"])))]
        sys.modules["urls"] = urls
        print(xray.init(app_id="a", service="s"))
        from django.test import Client
        client = Client(raise_request_exception=False)
        print([client.get(u).status_code for u in ("/shop/items/5/?q=secret", "/slow", "/boom", "/nope")], b"".join(client.get("/stream").streaming_content))
        xray.flush()
    """)
    assert out.splitlines() == ["True", "[200, 200, 500, 404] b'ab'"], err
    names = [r["otel_name"] for r in server.records if r["otel_kind"] == "SERVER"]
    assert names == ["api.shop.get_items_pk", "api.slow.get", "api.boom.get", "api.unmatched.get", "api.stream.get"]
    assert "secret" not in json.dumps(server.records)


@pytest.mark.parametrize("library", ["requests", "httpx"])
def test_uploads_are_not_traced(run, server, library):
    pytest.importorskip(f"opentelemetry.instrumentation.{library}")
    pytest.importorskip(library)
    _, out, err = run(f"""
        import os, {library}
        from anosys_sdk_core import xray
        xray.init(app_id="a", service="s")
        {library}.get(os.environ["BASE"] + "/polling")
        with xray.step("fn.a.b"):
            {library}.get(os.environ["BASE"] + "/x?token=secret")
        xray.flush()
        xray.decision("fn.a.c", "yes")
        xray.flush()
    """)
    assert [r["otel_name"] for r in server.records] == ["GET", "fn.a.b", "fn.a.c"], err
    assert all("traceparent" not in {k.lower() for k in h} for h in server.headers)
    assert "secret" not in json.dumps(server.records)


OUTGOING = """
    import os, requests, sys
    from opentelemetry import propagate, trace
    from opentelemetry.instrumentation.requests import RequestsInstrumentor
    from opentelemetry.propagators.composite import CompositePropagator
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator
    from anosys_sdk_core import xray
    from anosys_sdk_core.session import session_scope
    case, asked = sys.argv[1], {"True": True, "False": False}.get(sys.argv[2])
    if case == "logger":
        from anosys_sdk_openai import AnosysOpenAILogger
        AnosysOpenAILogger()
    if case.startswith("own provider"):
        trace.set_tracer_provider(TracerProvider())
    if case == "own provider and instrumentor":
        RequestsInstrumentor().instrument()
    if case == "own propagator":
        propagate.set_global_textmap(CompositePropagator([TraceContextTextMapPropagator()]))
    before = propagate.get_global_textmap()
    xray.init(app_id="a", service="s", propagate=asked)
    with session_scope("%s"), xray.step("fn.a.b"):
        requests.get(os.environ["BASE"] + "/x")
    print(propagate.get_global_textmap() is before)
    xray.flush()
""" % SESSION


@pytest.mark.parametrize("case, asked, env, headers, same", [
    ("plain", None, {}, set(), False),
    ("logger", None, {}, set(), False),
    ("plain", True, {}, {"traceparent", "baggage"}, True),
    ("plain", None, {"ANOSYS_PROPAGATE": "true"}, {"traceparent", "baggage"}, True),
    ("plain", False, {"ANOSYS_PROPAGATE": "true"}, set(), False),
    ("own provider", None, {}, set(), True),
    ("own propagator", None, {}, set(), True),
    ("own provider and instrumentor", None, {}, {"traceparent"}, True),
])
def test_headers_of_outgoing_calls(run, server, case, asked, env, headers, same):
    pytest.importorskip("opentelemetry.instrumentation.requests")
    if case == "logger":
        pytest.importorskip("anosys_sdk_openai")
    _, out, err = run(OUTGOING, case, str(asked), **env)
    assert out.split()[-1:] == [str(same)], err
    assert [{"traceparent", "tracestate", "baggage"} & set(call) for call in server.calls] == [headers]
    assert (SESSION in json.dumps(server.calls)) == ("baggage" in headers)
    assert attributes(next(r for r in server.records if r["otel_name"] == "fn.a.b"))["anosys.app_session"] == SESSION
    assert all("traceparent" not in {k.lower() for k in h} for h in server.headers)


def test_the_session_is_not_passed_on_as_baggage(monkeypatch):
    from opentelemetry import baggage, context

    from anosys_sdk_core.session import SESSION_KEY, current_session, session_scope

    monkeypatch.delenv("ANOSYS_PROPAGATE", raising=False)
    token = context.attach(baggage.set_baggage("tenant", "t", baggage.set_baggage(SESSION_KEY, SESSION)))  # as OTel server instrumentation does
    try:
        with session_scope(SESSION):
            assert dict(baggage.get_all()) == {"tenant": "t"}
            assert current_session() == SESSION
        monkeypatch.setenv("ANOSYS_PROPAGATE", "true")
        with session_scope(SESSION):
            assert baggage.get_baggage(SESSION_KEY) == SESSION
    finally:
        context.detach(token)


@pytest.mark.parametrize("existing", [True, False])
def test_existing_provider_and_unsent_spans(run, server, existing):
    _, out, err = run("""
        from opentelemetry import trace
        from opentelemetry.sdk.trace import TracerProvider
        from anosys_sdk_core import prepare_app_record, xray
        if %r:
            trace.set_tracer_provider(TracerProvider())
        print(xray.init(app_id="a", service="s"))
        with xray.step("fn.a.outer"):
            outer = trace.get_current_span().get_span_context().span_id
            with trace.get_tracer("another tool").start_as_current_span("not sent") as span:
                with xray.step("fn.a.inner"):
                    pass
                parent = f"0x{span.get_span_context().span_id:016x}"
                record = prepare_app_record({"otel_name": "llm", "otel_parent_span_id": parent}, "full")
                print(record["otel_parent_span_id"] == f"0x{outer:016x}")
        xray.flush()
    """ % existing)
    assert out.split() == ["True", "True"], err
    records = {r["otel_name"]: r for r in server.records}
    assert set(records) == {"fn.a.inner", "fn.a.outer"}
    assert records["fn.a.inner"]["otel_parent_span_id"] == records["fn.a.outer"]["otel_span_id"]


def test_no_key_is_said_once_at_info_level(run):
    pytest.importorskip("anosys_sdk_openai")
    _, _, err = run("""
        import logging
        logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
        from anosys_sdk_core import setup_api, xray
        from anosys_sdk_openai import AnosysOpenAILogger
        xray.init(), xray.init(), AnosysOpenAILogger(), setup_api("")
    """, ANOSYS_API_URL=None)
    lines = [line for line in err.splitlines() if "ANOSYS_API_KEY" in line]
    assert len(lines) == 2 and all(line.startswith("INFO") for line in lines), err


LOGGERS = [
    ("anosys_sdk_openai", "AnosysOpenAILogger", "traceai_openai"),
    ("anosys_sdk_openai_agents", "AnosysOpenAIAgentsLogger", "traceai_openai_agents"),
    ("anosys_sdk_anthropic", "AnosysAnthropicLogger", "com.anthropic.sdk.python"),
    ("anosys_sdk_claude_agents", "AnosysClaudeAgentsLogger", "anosys.claude_agents"),
]
SWITCH = """
    import os, sys
    from anosys_sdk_core import xray
    from anosys_sdk_core.transport import _SENDER
    from opentelemetry import trace
    package, name, scope = sys.argv[1:]
    xray.init(app_id="a", service="s")
    getattr(__import__(package), name)()
    print(type(trace.get_tracer_provider()).__name__)
    for value in os.environ["VALUES"].split():
        os.environ["ANOSYS_ENABLED"] = value
        with trace.get_tracer(scope).start_as_current_span(f"ai {value}", attributes={"gen_ai.operation.name": "chat"}):
            xray.decision("fn.a." + value, "yes")
        _SENDER.flush(5), xray.flush()
"""


@pytest.mark.parametrize("logger", LOGGERS, ids=lambda item: item[0])
def test_anosys_enabled_switches_every_logger(run, server, logger):
    pytest.importorskip(logger[0])
    _, out, err = run(SWITCH, *logger, ANOSYS_ENABLED="false", VALUES="false")
    assert out.split()[-1] == "ProxyTracerProvider", err  # nothing instrumented
    assert server.methods == [] and "WARNING" not in err and "ERROR" not in err

    _, out, err = run(SWITCH, *logger, VALUES="true false on")
    names = {r["otel_name"] for r in server.records}
    assert {"fn.a.true", "fn.a.on"} <= names and not any("false" in n for n in names), err
    assert sum(r["otel_name"].startswith("ai") or "ai " in json.dumps(r) for r in server.records) == 2


def test_a_model_request_is_recorded_once_unless_it_failed(run, server):
    pytest.importorskip("opentelemetry.instrumentation.requests")
    run("""
        import os, requests
        from anosys_sdk_core import xray
        from opentelemetry import trace
        xray.init(app_id="a", service="s")
        tracer = trace.get_tracer("openinference.x")
        with xray.step("agent.a.b"):
            with tracer.start_as_current_span("chat", attributes={"openinference.span.kind": "LLM"}):
                requests.post(os.environ["BASE"] + "/busy", json=[])
                requests.post(os.environ["BASE"] + "/ok", json=[])
                try:
                    requests.put("http://127.0.0.1:9/")
                except requests.ConnectionError:
                    pass
            with tracer.start_as_current_span("tool", attributes={"openinference.span.kind": "TOOL"}):
                requests.get(os.environ["BASE"] + "/weather")
        xray.flush()
    """)
    calls = [r for r in server.records if r["otel_kind"] == "CLIENT"]
    assert [(r["otel_name"], r["otel_status_code"]) for r in calls] == [("POST", "ERROR"), ("PUT", "ERROR"), ("GET", "UNSET")]


def test_threads_keep_the_trace_and_the_session(run, server):
    pytest.importorskip("opentelemetry.instrumentation.threading")
    _, _, err = run("""
        from concurrent.futures import ThreadPoolExecutor
        from anosys_sdk_core import xray
        from anosys_sdk_core.session import session_scope
        xray.init(app_id="a", service="s")
        with session_scope("%s"), xray.step("fn.a.outer"), ThreadPoolExecutor() as pool:
            pool.submit(xray.decision, "fn.a.inner", "yes").result()
        xray.flush()
    """ % SESSION)
    records = {r["otel_name"]: r for r in server.records}
    assert records["fn.a.inner"]["otel_parent_span_id"] == records["fn.a.outer"]["otel_span_id"], err
    assert attributes(records["fn.a.inner"])["anosys.app_session"] == SESSION


def test_dry_run_covers_the_provider_loggers(run, server):
    pytest.importorskip("anosys_sdk_openai")
    _, out, err = run("""
        from anosys_sdk_openai import AnosysOpenAILogger
        from anosys_sdk_core import anosys_logger, xray
        print(xray.init(app_id="a", service="s"))
        AnosysOpenAILogger()

        @anosys_logger(source="x")
        def work():
            return 1
        print(work())
        xray.flush()
    """, ANOSYS_DRY_RUN="true", ANOSYS_API_URL=None)
    assert out.split() == ["True", "1"], err
    assert server.methods == []


# ── command line ──────────────────────────────────────────────────────────────

def test_doctor(run, server):
    code, out, _ = run(None, "doctor", ANOSYS_API_URL=None)
    assert code == 1 and "FIX   ANOSYS_API_KEY is not set" in out
    code, out, err = run(None, "doctor", "--json", ANOSYS_API_URL=None, ANOSYS_API_KEY="very-secret-key")
    assert code == 1 and json.loads(out)["ok"] is False and "very-secret-key" not in out + err
    _, out, _ = run(None, "doctor", ANOSYS_ENABLED="false", ANOSYS_DRY_RUN="1")
    assert "FIX   ANOSYS_ENABLED" in out and "NOTE  ANOSYS_DRY_RUN" in out and "PROPAGATE" not in out
    assert "NOTE  ANOSYS_PROPAGATE is on" in run(None, "doctor", ANOSYS_PROPAGATE="true", ANOSYS_DRY_RUN="1")[1]
    works_with_fastapi()
    assert server.methods == []
    code, out, _ = run(None, "doctor", ANOSYS_API_KEY="made-up")
    assert code == 0 and "NOTE  ANOSYS_API_URL sets a custom address; the key was not checked" in out and "key works" not in out
    assert (server.methods, server.records) == (["HEAD"], [])
    assert run(None, "doctor", "--send-test")[0] == 0
    assert attributes(server.records[0])["anosys.env"] == "test"


def test_commands_read_the_env_file(run, server, tmp_path):
    assert "ANOSYS_API_KEY is not set" in run(None, "doctor", ANOSYS_API_URL=None)[1]
    (tmp_path / ".env").write_text("ANOSYS_API_KEY=from-file\nANOSYS_ENABLED=false\n")
    _, out, _ = run(None, "doctor", ANOSYS_API_URL=None)
    assert "ANOSYS_API_KEY is not set" not in out and "from-file" not in out
    assert "FIX   ANOSYS_ENABLED" not in out  # only the key and the addresses are read from the file


def test_map_command(run, server, tmp_path):
    file, rows = CASES["map"]["file"], CASES["map"]["rows"]["structure"]
    target = tmp_path / "anosys-map.json"
    assert run(None, "map")[0] == 1
    target.write_text(json.dumps(file))
    assert run(None, "map", "--dry-run")[0] == 0
    assert server.methods == []
    code, out, _ = run(None, "map")
    assert code == 0 and len(server.records) == len(rows) and f"Sent {len(rows)} rows" in out

    server.records.clear()
    target.write_text(json.dumps({**file, "sharing": "masked"}))
    assert run(None, "map")[0] == 0
    aliases = json.loads((tmp_path / "anosys-aliases.json").read_text())
    assert all(aliases[r["otel_name"]]["id"] for r in server.records)
    assert "orders" not in json.dumps(server.records)

    target.write_text(json.dumps(file))
    code, out, err = run(None, "map", ANOSYS_API_URL="http://127.0.0.1:9/x")
    assert (code, len(out.splitlines()), err) == (1, 2, "") and "can't be reached" in out
    target.write_text(json.dumps({"version": 1}))
    code, out, _ = run(None, "map")
    assert code == 1 and 'FIX   "app_id" is missing' in out


def test_background_work_can_be_declared_with_the_spawns_async_edge():
    from anosys_sdk_core.xray import _names
    assert _names.step_attributes("fn.index.embed", edge="spawns_async")["anosys.edge_type"] == "spawns_async"
    assert _names.step_attributes("fn.index.embed", edge="later")["anosys.edge_type"] == "invokes"


def test_outcome_fails_the_step_or_points_at_an_earlier_result(live):
    with xray.step("agent.a.answer"):
        xray.result("ans-7")
        xray.outcome(ok=False, reason="wrong_answer")
        xray.outcome(ok=True)
    with xray.step("api.a.feedback"):
        xray.outcome(ok=False, reason="user corrected it", of="ans-7")
    with xray.step("fn.a.fine"):
        xray.outcome(ok=True, reason="checked")
    xray.outcome(ok=False)  # outside a step: nothing
    bad, later, fine = live()
    from opentelemetry.trace import StatusCode
    assert bad.status.status_code == StatusCode.ERROR
    assert bad.attributes["anosys.verdict"] == "bad" and bad.attributes["anosys.verdict_reason"] == "wrong_answer"
    assert bad.attributes["error.type"] == "BadOutcome"
    assert later.status.status_code == StatusCode.OK
    assert later.attributes["anosys.feedback_for"] == bad.attributes["anosys.result_ref"]
    assert later.attributes["anosys.feedback"] == "bad" and "anosys.feedback_reason" not in later.attributes
    assert fine.status.status_code == StatusCode.OK and fine.attributes["anosys.verdict"] == "good"


def test_a_failed_step_keeps_the_error_code_never_the_message(live):
    class Conflict(Exception):
        def __init__(self, code):
            super().__init__("page changed: secret text")
            self.code = code

    for code in ("revision_conflict", "has a space"):
        with pytest.raises(Conflict):
            with xray.step("fn.a.save"):
                raise Conflict(code)
    good, bad = live()
    assert good.attributes["error.type"] == "Conflict" and good.attributes["error.code"] == "revision_conflict"
    assert "error.code" not in bad.attributes


def test_handoff_and_pickup_keep_only_a_keyed_hash_that_matches_js(live):
    with xray.step("fn.a.queue"):
        xray.handoff(104)
    with xray.step("fn.a.worker"):
        xray.pickup("104")
    xray.handoff(104)  # outside a step: nothing
    queued, ran = live()
    from anosys_sdk_core.xray._notes import handoff_token
    token = queued.attributes["anosys.handoff_out"]
    assert token == ran.attributes["anosys.handoff_in"] and len(token) == 16 and "104" not in token
    assert handoff_token(None) is None and handoff_token(True) is None and handoff_token("x" * 600) is None


# ── handoff and result hashes are keyed with the app id ───────────────────────

@pytest.mark.parametrize("case", CASES["handoff_tokens"], ids=lambda c: f"{c['app_id'] or 'no app id'}-{c['id']}")
def test_handoff_tokens_match_the_shared_vectors(case):
    from anosys_sdk_core.xray._notes import keyed_token
    assert keyed_token(case["app_id"], case["id"]) == case["token"]


def test_handoff_result_and_outcome_are_keyed_with_the_configured_app_id(live, monkeypatch):
    from anosys_sdk_core.xray import _runtime
    monkeypatch.setattr(_runtime, "_app_id", "APP123")
    monkeypatch.setenv("ANOSYS_APP_ID", "another")
    with xray.step("fn.a.queue"):
        xray.handoff("job1")
        xray.result("job1")
    with xray.step("fn.a.worker"):
        xray.pickup("job1")
        xray.outcome(ok=False, reason="corrected", of="job1")
    queued, ran = live()
    assert queued.attributes["anosys.handoff_out"] == queued.attributes["anosys.result_ref"] == "2b8bae4e429d5daf"
    assert ran.attributes["anosys.handoff_in"] == ran.attributes["anosys.feedback_for"] == "2b8bae4e429d5daf"


def test_the_hash_key_falls_back_to_the_apps_own_resource_then_the_env(monkeypatch):
    from opentelemetry.sdk.resources import Resource

    from anosys_sdk_core.xray import _notes, _runtime
    monkeypatch.setattr(_runtime, "_app_id", None)
    monkeypatch.delenv("ANOSYS_APP_ID", raising=False)
    span = type("S", (), {"resource": Resource.create({"anosys.app_id": "APP123"}), "attributes": {"anosys.app_id": "x"}})()
    assert _notes.handoff_token("job1", span) == "2b8bae4e429d5daf"
    assert _notes.handoff_token("job1") == "2db32ba5536d879d"
    monkeypatch.setenv("ANOSYS_APP_ID", "APP123")
    assert _notes.handoff_token("job1") == "2b8bae4e429d5daf"


@pytest.mark.parametrize("own_provider", [False, True], ids=["default setup", "app's own provider"])
def test_the_same_handoff_hash_with_or_without_the_apps_own_provider(run, server, own_provider):
    _, out, err = run("""
        from opentelemetry import trace
        from opentelemetry.sdk.trace import TracerProvider
        from anosys_sdk_core import xray
        if %r:
            trace.set_tracer_provider(TracerProvider())
        print(xray.init(app_id="APP123", service="s"))
        with xray.step("fn.jobs.queue"):
            xray.handoff("job1")
        xray.flush()
    """ % own_provider)
    assert out.split() == ["True"], err
    [record] = [r for r in server.records if r["otel_name"] == "fn.jobs.queue"]
    assert attributes(record)["anosys.handoff_out"] == "2b8bae4e429d5daf"


# ── a request continues the caller's trace ────────────────────────────────────

TRACE_ID, PARENT_ID = "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"
TRACEPARENT = f"00-{TRACE_ID}-{PARENT_ID}-01"


def _ids(span):
    parent = span.parent
    return (f"{span.context.trace_id:032x}", f"{parent.span_id:016x}" if parent else None,
            bool(parent and parent.is_remote), span.kind.name)


def test_asgi_requests_continue_a_valid_traceparent(live):
    pytest.importorskip("starlette")
    pytest.importorskip("httpx")
    from starlette.applications import Starlette
    from starlette.responses import PlainTextResponse
    from starlette.routing import Route
    from starlette.testclient import TestClient

    from anosys_sdk_core.xray._http import XrayASGIMiddleware

    def hello(request):
        with xray.step("fn.hello.answer"):
            return PlainTextResponse("hi")

    app = Starlette(routes=[Route("/hello", hello)])
    app.add_middleware(XrayASGIMiddleware)
    client = TestClient(app)
    for headers in ({"traceparent": TRACEPARENT, "tracestate": "vendor=v1"},
                    {"traceparent": f"00-{TRACE_ID}-{PARENT_ID}-00"},  # not sampled by the caller: a trace of its own
                    {"traceparent": "00-zz-bad"}, {"traceparent": f"00-{'0' * 32}-{PARENT_ID}-01"},
                    {"traceparent": f"ff-{TRACE_ID}-{PARENT_ID}-01"}, {"traceparent": TRACEPARENT + "-extra"}, {}):
        assert client.get("/hello", headers=headers).text == "hi"
    spans = live()
    requests = [s for s in spans if s.kind.name == "SERVER"]
    steps = [s for s in spans if s.name == "fn.hello.answer"]
    assert len(requests) == 7 and len(steps) == 7
    assert _ids(requests[0]) == (TRACE_ID, PARENT_ID, True, "SERVER")
    assert requests[0].context.trace_state.get("vendor") == "v1"
    # a caller that did not sample its trace keeps it unsampled: the request is still recorded, in a
    # trace of its own that links to the caller's span, so nothing downstream is told to sample it
    unsampled = requests[1]
    assert unsampled.parent is None and f"{unsampled.context.trace_id:032x}" != TRACE_ID
    assert [(f"{link.context.trace_id:032x}", f"{link.context.span_id:016x}", link.context.trace_flags.sampled) for link in unsampled.links] == [
        (TRACE_ID, PARENT_ID, False)]
    assert all(not s.links for s in [requests[0], *requests[2:]])
    assert all(s.parent is None and f"{s.context.trace_id:032x}" != TRACE_ID for s in requests[2:])
    # the request's steps stay in the caller's trace, under the request span
    assert steps[0].parent.span_id == requests[0].context.span_id
    assert f"{steps[0].context.trace_id:032x}" == TRACE_ID


def test_wsgi_and_django_requests_continue_a_valid_traceparent(live):
    from anosys_sdk_core.xray._http import _DjangoRequest, _RequestWSGI

    def app(environ, start_response):
        start_response("200 OK", [("Content-Length", "2")])
        return [b"ok"]

    environ = {"REQUEST_METHOD": "GET", "HTTP_TRACEPARENT": TRACEPARENT, "HTTP_TRACESTATE": "vendor=v1"}
    assert _RequestWSGI(app)(environ, lambda *a: None) == [b"ok"]
    assert _RequestWSGI(app)({"REQUEST_METHOD": "GET", "HTTP_TRACEPARENT": "garbage"}, lambda *a: None) == [b"ok"]
    request = type("R", (), {"method": "GET", "META": {"HTTP_TRACEPARENT": TRACEPARENT}})()
    with _DjangoRequest(request) as call:
        call.response = type("Response", (), {"status_code": 200})()
    with _DjangoRequest(type("R", (), {"method": "GET", "META": {"HTTP_TRACEPARENT": 7}})()):
        pass
    wsgi, bad, django, odd = live()
    assert _ids(wsgi) == _ids(django) == (TRACE_ID, PARENT_ID, True, "SERVER")
    assert bad.parent is None and odd.parent is None


def test_a_request_inside_the_apps_own_server_span_keeps_that_parent(live):
    from opentelemetry import trace

    from anosys_sdk_core.xray import _runtime
    from anosys_sdk_core.xray._http import remote_parent

    with _runtime._tracer.start_as_current_span("app's own server span"):
        assert remote_parent(TRACEPARENT) is None
    assert remote_parent(None) is None and remote_parent(b"\xff" * 600) is None
    from anosys_sdk_core.xray._http import remote_link
    assert remote_parent(f"00-{TRACE_ID}-{PARENT_ID}-00") is None and remote_link(TRACEPARENT) is None
    assert remote_link("00-zz-bad") is None
    assert f"{remote_link(f'00-{TRACE_ID}-{PARENT_ID}-00').trace_id:032x}" == TRACE_ID
    context = remote_parent(TRACEPARENT.encode(), b"vendor=v1")
    found = trace.get_current_span(context).get_span_context()
    assert (f"{found.trace_id:032x}", f"{found.span_id:016x}", found.is_remote) == (TRACE_ID, PARENT_ID, True)


def test_a_starlette_app_continues_the_callers_trace(run, server):
    pytest.importorskip("starlette")
    pytest.importorskip("httpx")
    _, out, err = run("""
        from starlette.applications import Starlette
        from starlette.responses import PlainTextResponse
        from starlette.routing import Route
        from starlette.testclient import TestClient
        from anosys_sdk_core import xray

        app = Starlette(routes=[Route("/hello", lambda request: PlainTextResponse("hi"))])
        print(xray.init(app, app_id="a", service="s"))
        print(TestClient(app).get("/hello", headers={"traceparent": "%s"}).text)
        xray.flush()
    """ % TRACEPARENT, ANOSYS_PROPAGATE="true")
    assert out.split() == ["True", "hi"], err
    [request] = [r for r in server.records if r["otel_kind"] == "SERVER"]
    assert (request["otel_trace_id"], request["otel_parent_span_id"]) == (f"0x{TRACE_ID}", f"0x{PARENT_ID}")


# ── maps of several services ──────────────────────────────────────────────────

def test_a_map_can_link_to_another_services_step():
    case = CASES["cross_service_map"]
    app = _app_map.validate(case["file"])
    assert app["notes"] == case["notes"]
    rows = _app_map.records(app, "run-1")
    spans = [r["otel_span_id"] for r in rows]
    assert len(rows) == len(case["rows"])
    for row, want in zip(rows, case["rows"]):
        assert want["attributes"].items() <= attributes(row).items()
        assert (spans.index(row["otel_parent_span_id"]) if row.get("otel_parent_span_id") else None) == want["parent"]
    masked = _app_map.validate({**case["file"], "sharing": "masked"})
    assert {"api.billing.post_charge", "fn.mailer.send_receipt"} <= {v["id"] for v in _app_map.aliases(masked).values()}
    assert "billing" not in json.dumps(_app_map.records(masked))


def test_the_map_command_notes_links_to_other_services(run, server, tmp_path):
    (tmp_path / "anosys-map.json").write_text(json.dumps(CASES["cross_service_map"]["file"]))
    code, out, _ = run(None, "map", "--dry-run")
    assert code == 0 and server.methods == []
    assert [line for line in out.splitlines() if line.startswith("NOTE")] == [f"NOTE  {n}" for n in CASES["cross_service_map"]["notes"]]


# ── resource keys, type names ─────────────────────────────────────────────────

def test_where_the_service_runs_is_kept_but_not_its_addresses():
    from types import SimpleNamespace

    from opentelemetry.trace import SpanKind, StatusCode

    from anosys_sdk_core.xray._export import TRACER_NAME, XrayExporter
    resource = {"service.name": "s", "cloud.provider": "gcp", "cloud.region": "europe-west1", "k8s.pod.name": "web-1",
                "k8s.namespace.name": "shop", "faas.name": "fn", "host.name": "web-1", "host.id": "i-1", "host.arch": "arm64",
                "host.type": "n2", "host.ip": "10.0.0.1", "host.mac": "aa:bb", "process.command_line": "secret", "os.type": "linux"}
    span = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name=TRACER_NAME), attributes={}, name="fn.a.b", kind=SpanKind.INTERNAL,
        context=SimpleNamespace(trace_id=1, span_id=2), parent=None, start_time=1, end_time=2,
        status=SimpleNamespace(status_code=StatusCode.OK), resource=SimpleNamespace(attributes=resource))
    exporter = XrayExporter({"anosys.app_id": "a"})
    record = exporter._record(span, "full")
    kept = json.loads(record["otel_resource"])
    for key in ("cloud.provider", "cloud.region", "k8s.pod.name", "k8s.namespace.name", "faas.name", "host.name",
                "host.id", "host.arch", "host.type", "service.name"):
        assert kept[key] == resource[key], key
    assert not {"host.ip", "host.mac", "process.command_line", "os.type"} & set(kept)


def test_masked_sharing_keeps_only_coarse_facts_of_where_the_service_runs():
    from types import SimpleNamespace

    from opentelemetry.trace import SpanKind, StatusCode

    from anosys_sdk_core.xray._export import TRACER_NAME, XrayExporter
    resource = {"service.name": "s", "cloud.provider": "aws", "cloud.platform": "aws_eks", "cloud.region": "eu-west-1",
                "cloud.account.id": "123456789012", "cloud.resource_id": "arn:aws:lambda:eu-west-1:123456789012:function:shop",
                "k8s.pod.name": "web-1", "k8s.namespace.name": "shop", "k8s.cluster.name": "prod", "faas.name": "shop",
                "host.name": "web-1", "host.id": "i-1", "host.arch": "arm64", "host.type": "m7g"}
    span = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name=TRACER_NAME), attributes={}, name="fn.a.b", kind=SpanKind.INTERNAL,
        context=SimpleNamespace(trace_id=1, span_id=2), parent=None, start_time=1, end_time=2,
        status=SimpleNamespace(status_code=StatusCode.OK), resource=SimpleNamespace(attributes=resource))
    kept = json.loads(XrayExporter({"anosys.app_id": "a", "anosys.sharing_mode": "masked"})._record(span, "full")["otel_resource"])
    infra = sorted(k for k in kept if k.split(".", 1)[0] in ("cloud", "k8s", "faas", "host"))
    assert infra == ["cloud.platform", "cloud.provider", "cloud.region", "host.arch", "host.type"]
    assert kept["service.name"] == "s"


def test_the_hash_key_is_the_mask_key_when_it_is_set(monkeypatch):
    from opentelemetry.sdk.resources import Resource

    from anosys_sdk_core.xray import _notes, _runtime
    monkeypatch.setattr(_runtime, "_app_id", "APP123")
    monkeypatch.setenv("ANOSYS_MASK_KEY", " a-secret ")
    span = type("S", (), {"resource": Resource.create({"anosys.app_id": "APP123"})})()
    assert _notes.handoff_token("job1", span) == _notes.keyed_token("a-secret", "job1") != _notes.keyed_token("APP123", "job1")


def test_caught_keeps_a_type_name_given_as_text(live):
    with xray.step("fn.a.embed"):
        xray.caught("EmbedTimeout")
    with xray.step("fn.a.other"):
        xray.caught("Embed timed out after 30s")
        xray.caught("X" * 101)
    named, other = live()
    assert named.attributes["anosys.swallowed_type"] == "EmbedTimeout"
    assert other.attributes["anosys.swallowed_count"] == 2 and "anosys.swallowed_type" not in other.attributes
    assert _names.clean_type("EmbedTimeout") == "EmbedTimeout" and _names.clean_type("") is None
