"""``python -m anosys_sdk_core.xray doctor`` and ``python -m anosys_sdk_core.xray map [file]``."""

import argparse
import asyncio
import json
import logging
import os
import platform
import secrets
import sys
import time
from importlib.metadata import PackageNotFoundError, entry_points, version
from importlib.util import find_spec
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

import requests

from anosys_sdk_core.capture import current_app_level, prepare_app_record
from anosys_sdk_core.config import fetch_api_key_info
from anosys_sdk_core.session import propagates
from anosys_sdk_core.transport import is_dry_run, send_records
from anosys_sdk_core.util.suppress import suppressed
from anosys_sdk_core.xray import _app_map, _runtime
from anosys_sdk_core.xray._names import CLIENT_INSTRUMENTORS, build_record

PASS, FIX, NOTE = "PASS", "FIX", "NOTE"
INSTALL = "pip install 'anosys-sdk-core[xray]'"
# AI libraries and the package whose logger sends their calls
LOGGERS = {"openai": "anosys-sdk-openai", "agents": "anosys-sdk-openai-agents", "anthropic": "anosys-sdk-anthropic",
           "claude_agent_sdk": "anosys-sdk-claude-agents"}


def _installed(package: str) -> Optional[str]:
    try:
        return version(package)
    except PackageNotFoundError:
        return None


def ingestion_url() -> Tuple[str, str]:
    """(url, "") or ("", why not). The key is never part of either."""
    explicit = os.environ.get("ANOSYS_API_URL", "").strip()
    if explicit:
        return explicit, ""
    key = os.environ.get("ANOSYS_API_KEY", "").strip()
    if not key:
        return "", "ANOSYS_API_KEY is not set"
    try:
        url = str(fetch_api_key_info(key).get("apiUrl") or "")
        return url, "" if url else "AnoSys does not recognise the key in ANOSYS_API_KEY"
    except requests.exceptions.HTTPError as e:
        return "", f"AnoSys did not accept the key in ANOSYS_API_KEY ({e})"
    except Exception as e:
        return "", f"the AnoSys Console can't be reached from here ({type(e).__name__})"


def _reach(url: str) -> Tuple[str, str]:
    """Whether the ingestion host answers. Asks for its front page only: no data is sent."""
    parts = urlsplit(url)
    try:
        with suppressed():
            requests.head(f"{parts.scheme}://{parts.netloc}/", timeout=10, allow_redirects=False)
        return PASS, f"{parts.hostname} answers"
    except Exception as e:
        return FIX, f"{parts.hostname} can't be reached ({type(e).__name__}); allow outgoing HTTPS to it"


def _send_test(url: str) -> Tuple[str, str]:
    now = time.time_ns()
    attributes = {"anosys.env": "test", "anosys.mode": "live"}
    record = build_record("anosys.xray.doctor", secrets.randbits(127) + 1, secrets.randbits(63) + 1, None,
                          now, now + 1_000_000, attributes, {"service.name": "anosys-xray-doctor"})
    prepared = prepare_app_record(record, current_app_level()[0])
    sent = send_records(url, [prepared])[0] if prepared else 0
    return (PASS, "a test record was accepted") if sent else (FIX, "the test record was not accepted")


def _fastapi_problem() -> Optional[str]:
    """Some FastAPI and OpenTelemetry releases don't work together: ask an empty app for one page."""
    if not find_spec("fastapi"):
        return None
    try:
        from fastapi import FastAPI

        async def receive() -> Dict[str, Any]:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(_message: Any) -> None:
            return None

        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET", "scheme": "http",
                 "path": "/", "raw_path": b"/", "root_path": "", "query_string": b"", "headers": [],
                 "client": ("127.0.0.1", 1), "server": ("localhost", 80)}
        asyncio.run(FastAPI()(scope, receive, send))
        return None
    except Exception as e:
        return (f"fastapi {_installed('fastapi')} can't answer requests with opentelemetry-api "
                f"{_installed('opentelemetry-api')} ({type(e).__name__}); install versions that work together, "
                "for example opentelemetry-api<1.46")


def checks(send_test: bool = False) -> List[Dict[str, str]]:
    found: List[Dict[str, str]] = []

    def add(name: str, status: str, message: str) -> None:
        found.append({"check": name, "status": status, "message": message})

    add("sdk", PASS, f"anosys-sdk-core {_installed('anosys-sdk-core') or '(source)'}, Python {platform.python_version()}")
    otel = _installed("opentelemetry-sdk")
    add("opentelemetry", PASS if otel else FIX, f"opentelemetry-sdk {otel}" if otel else f"OpenTelemetry is missing; run {INSTALL}")
    fastapi_problem = _fastapi_problem()
    if fastapi_problem:
        add("fastapi", FIX, fastapi_problem)
    on = sorted({e.name for e in entry_points(group="opentelemetry_instrumentor")} & CLIENT_INSTRUMENTORS)
    add("libraries", PASS if on else NOTE, f"client calls traced when the library is used: {', '.join(on)}" if on else f"no client calls are traced; run {INSTALL}")
    for module, package in LOGGERS.items():
        if find_spec(module) and not _installed(package) and _installed({"agents": "openai-agents"}.get(module, module.replace("_", "-"))):
            add("ai", NOTE, f"{module} is installed without {package}: its calls are not traced")

    if current_app_level()[1] == "ANOSYS_ENABLED":
        add("switch", FIX, "ANOSYS_ENABLED turns tracing off; remove it or set it to true")
    elif _runtime.switched_off():
        add("switch", FIX, f"collection is off ({current_app_level()[1]})")
    else:
        level = current_app_level()[0]
        add("switch", PASS, f"tracing is on, collection level {level}")

    if propagates():
        add("propagate", NOTE, "ANOSYS_PROPAGATE is on: outgoing calls carry trace and session headers")
    if is_dry_run():
        add("dry_run", NOTE, "ANOSYS_DRY_RUN is set: spans are made but nothing is sent")
        return found
    url, problem = ingestion_url()
    if os.environ.get("ANOSYS_API_URL", "").strip():
        add("key", NOTE, "ANOSYS_API_URL sets a custom address; the key was not checked")
    else:
        add("key", FIX if problem else PASS, problem or "the key works")
    if url:
        add("ingestion", *_reach(url))
        if send_test:
            if _runtime.switched_off():
                add("test", FIX, "nothing was sent: tracing is off")
            else:
                add("test", *_send_test(url))
    return found


def doctor(args: Any) -> int:
    found = checks(args.send_test)
    ok = all(c["status"] != FIX for c in found)
    if args.json:
        print(json.dumps({"ok": ok, "checks": found}, indent=2))
    else:
        for c in found:
            print(f"{c['status']:<5} {c['message']}")
        print("\nReady." if ok else "\nFix the lines marked FIX, then run doctor again.")
    return 0 if ok else 1


def _write_aliases(app: Dict[str, Any], path: str) -> str:
    target = os.path.join(os.path.dirname(os.path.abspath(path)), "anosys-aliases.json")
    with open(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as file:
        json.dump(_app_map.aliases(app), file, indent=2, sort_keys=True)
        file.write("\n")
    return target


def send_map(args: Any) -> int:
    try:
        app = _app_map.load(args.file)
    except _app_map.MapError as e:
        for problem in e.problems[:50]:
            print(f"FIX   {problem}")
        if len(e.problems) > 50:
            print(f"... and {len(e.problems) - 50} more")
        return 1
    for note in app.get("notes", [])[:50]:
        print(f"NOTE  {note}")
    rows = _app_map.records(app)
    workflows = {w for s in app["steps"].values() for w in s["workflows"]}
    print(f"{len(app['steps'])} steps, {len(app['links'])} links, {len(workflows)} workflows: {len(rows)} rows ({app['sharing']})")
    if len(rows) > _app_map.MAX_ROWS:
        print(f"NOTE  AnoSys shows the first {_app_map.MAX_ROWS} rows; leave out minor steps")
    if args.dry_run:
        print("The map is valid. Nothing was sent.")
        return 0
    if _runtime.switched_off():
        print("FIX   tracing is off (ANOSYS_ENABLED, ANOSYS_DISABLE or the collection level). Nothing was sent.")
        return 1
    if is_dry_run():
        print("ANOSYS_DRY_RUN is set. Nothing was sent.")
        return 0
    url, problem = ingestion_url()
    if problem:
        print(f"FIX   {problem}. Nothing was sent.")
        return 1
    status, message = _reach(url)
    if status == FIX:
        print(f"FIX   {message}. Nothing was sent.")
        return 1
    if app["sharing"] == "masked":
        try:
            target = _write_aliases(app, args.file)
        except OSError as e:
            print(f"FIX   can't write anosys-aliases.json ({e.strerror}). Nothing was sent.")
            return 1
        print(f"Real names stay in {target}. Keep that file out of version control.")
    level = current_app_level()[0]
    if level == "metadata":
        print("NOTE  collection level metadata: signatures, code references and conditions are left out")
    waiting = [r for r in (prepare_app_record(row, level) for row in rows) if r]
    sent, refused = 0, None
    for pause in (0, 2, 5):
        time.sleep(pause)
        count, waiting, refused = send_records(url, waiting)
        sent += count
        if not waiting or refused:
            break
    if sent < len(rows):
        why = f"AnoSys did not accept the key (HTTP {refused})" if refused else "run the command again"
        print(f"FIX   {sent} of {len(rows)} rows were accepted; {why}")
        return 1
    print(f"Sent {sent} rows.")
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m anosys_sdk_core.xray", description="AnoSys xRay")
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser("doctor", help="check that this environment can send traces")
    command.add_argument("--send-test", action="store_true", help="also send one test record")
    command.add_argument("--json", action="store_true", help="print the result as JSON")
    command.set_defaults(run=doctor)
    command = commands.add_parser("map", help="check the app map and send it once")
    command.add_argument("file", nargs="?", default="anosys-map.json", help="default: anosys-map.json")
    command.add_argument("--dry-run", action="store_true", help="check only, send nothing")
    command.set_defaults(run=send_map)
    args = parser.parse_args(argv)
    logging.getLogger("anosys_sdk_core").setLevel(logging.CRITICAL)  # the commands say themselves what went wrong
    return args.run(args)


if __name__ == "__main__":
    sys.exit(main())
