"""
End-to-end check for OpenAI Agents, Claude Agents, OpenAI streaming, Anthropic JS,
and core decorators/client (Python and JS) against the local fake HTTP server.

Needs FAKE_URL and FAKE_OUT (set by run_all.sh).
"""

import json
import os
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from common import check, finish, ingested, is_encrypted  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
JS = ROOT / "packages" / "js"
FAKE_URL, FAKE_OUT = os.environ["FAKE_URL"], os.environ["FAKE_OUT"]
SECRET = "sk-proj-abcdefghijklmnopqrstuvwx"


def env_for(tag, **extra):
    home = tempfile.mkdtemp(prefix="anosys-e2e-agents-")
    env = {k: v for k, v in os.environ.items() if not k.startswith("ANOSYS_") and not k.startswith("OTEL_")}
    env.update(HOME=home, ANOSYS_API_URL=f"{FAKE_URL}/{tag}", OPENAI_API_KEY="mock-key", **extra)
    return env


def run(cmd, env, cwd=None):
    return subprocess.run(cmd, env=env, cwd=cwd, capture_output=True, text=True, timeout=120)


def run_js(pkg_dir: Path, source: str, env: dict):
    path = pkg_dir / f"_tc_{uuid.uuid4().hex[:8]}.mjs"
    path.write_text(source, encoding="utf-8")
    try:
        return run(["node", str(path)], env, cwd=str(pkg_dir))
    finally:
        path.unlink(missing_ok=True)


def assert_records(name: str, records: list, level: str, encrypted: bool = False):
    blob = json.dumps(records)
    if not check(f"{name}: at least one record arrives", len(records) >= 1, f"{len(records)} records"):
        return
    check(f"{name}: cvs198 says {level};app", all(r.get("cvs198") == f"{level};app" for r in records),
          str([r.get("cvs198") for r in records]))
    check(f"{name}: secrets never leave", SECRET not in blob)
    if level == "metadata":
        check(f"{name}: no prompt or answer at metadata", "LEAK_PROMPT" not in blob and "LEAK_ANSWER" not in blob)
        check(f"{name}: user context dropped at metadata", all("cvs5" not in r for r in records))
    elif encrypted:
        check(f"{name}: no plaintext content when encrypted", "LEAK_PROMPT" not in blob and "LEAK_ANSWER" not in blob)
        check(f"{name}: encrypted fields present", any(is_encrypted(v) for r in records for v in r.values()))
    else:
        check(f"{name}: prompt captured", "LEAK_PROMPT" in blob)
        check(f"{name}: answer captured", "LEAK_ANSWER" in blob)
        check(f"{name}: user context in cvs5", any("sess-tc" in str(r.get("cvs5", "")) for r in records))


# ── 1. OpenAI Streaming (Python & JS) ─────────────────────────────────────────
PY_STREAM = f"""
import time
from openai import OpenAI
from anosys_sdk_openai import AnosysOpenAILogger
from anosys_sdk_core.transport import flush_app_records
AnosysOpenAILogger(get_user_context=lambda: {{"session_id": "sess-tc", "token": "t"}})
stream = OpenAI(api_key="x", base_url="{FAKE_URL}/v1").chat.completions.create(
    model="gpt-4o-mini",
    stream=True,
    stream_options={{"include_usage": True}},
    messages=[{{"role": "user", "content": "LEAK_PROMPT"}}],
)
for _chunk in stream:
    pass
flush_app_records(5.0)
time.sleep(0.5)
"""
tag = f"oai-stream-py-{uuid.uuid4().hex[:6]}"
r = run([sys.executable, "-c", PY_STREAM], env_for(tag, ANOSYS_COLLECTION_LEVEL="full"))
assert_records("py openai streaming full", ingested(FAKE_OUT, tag), "full")
if r.returncode:
    check("py openai streaming: script ran", False, r.stderr[-300:])

JS_STREAM = f"""
import OpenAI from 'openai';
import {{ AnosysOpenAILogger }} from './src/index.js';
import {{ flushAppRecords }} from 'anosys-sdk-core';
const l = new AnosysOpenAILogger({{ getUserContext: () => ({{ session_id: 'sess-tc', token: 't' }}) }});
await l.ready;
const stream = await new OpenAI({{ apiKey: 'x', baseURL: '{FAKE_URL}/v1' }}).chat.completions.create({{
  model: 'gpt-4o-mini',
  stream: true,
  stream_options: {{ include_usage: true }},
  messages: [{{ role: 'user', content: 'LEAK_PROMPT' }}],
}});
for await (const _chunk of stream) {{ /* drain */ }}
await flushAppRecords(5000);
await new Promise((r) => setTimeout(r, 300));
"""
tag = f"oai-stream-js-{uuid.uuid4().hex[:6]}"
r = run_js(JS / "openai", JS_STREAM, env_for(tag, ANOSYS_COLLECTION_LEVEL="full"))
assert_records("js openai streaming full", ingested(FAKE_OUT, tag), "full")
if r.returncode:
    check("js openai streaming: script ran", False, r.stderr[-300:])


# ── 2. OpenAI Agents (Python & JS) ────────────────────────────────────────────
PY_OA_AGENTS = f"""
import asyncio, time
from agents import Agent, AsyncOpenAI, OpenAIChatCompletionsModel, Runner, set_trace_processors
from anosys_sdk_openai_agents import AnosysOpenAIAgentsLogger
from anosys_sdk_core.transport import flush_app_records

proc = AnosysOpenAIAgentsLogger(get_user_context=lambda: {{"session_id": "sess-tc", "token": "t"}})
set_trace_processors([proc])
model = OpenAIChatCompletionsModel(
    model="gpt-4o-mini",
    openai_client=AsyncOpenAI(api_key="x", base_url="{FAKE_URL}/v1"),
)
agent = Agent(name="E2EAgentPy", instructions="Reply briefly", model=model)
asyncio.run(Runner.run(agent, "LEAK_PROMPT"))
flush_app_records(5.0)
time.sleep(0.5)
"""
for level, extra, enc in (("full", {}, False), ("metadata", {}, False),
                          ("full", {"ANOSYS_ENCRYPTION_KEY": "k", "ANOSYS_ENCRYPTION_SALT": "s"}, True)):
    tag = f"oa-agents-py-{uuid.uuid4().hex[:6]}"
    r = run([sys.executable, "-c", PY_OA_AGENTS], env_for(tag, ANOSYS_COLLECTION_LEVEL=level, **extra))
    assert_records(f"py openai-agents {level}{' + key' if enc else ''}", ingested(FAKE_OUT, tag), level, enc)
    if r.returncode:
        check("py openai-agents: script ran", False, r.stderr[-300:])

JS_OA_AGENTS = f"""
import OpenAI from 'openai';
import {{ Agent, OpenAIChatCompletionsModel, Runner, setDefaultOpenAIClient, setTraceProcessors }} from '@openai/agents';
import {{ AnosysOpenAIAgentsLogger }} from './src/index.js';
import {{ flushAppRecords }} from 'anosys-sdk-core';

const proc = new AnosysOpenAIAgentsLogger({{ getUserContext: () => ({{ session_id: 'sess-tc', token: 't' }}) }});
await proc.ready;
setTraceProcessors([proc]);
const client = new OpenAI({{ apiKey: 'x', baseURL: '{FAKE_URL}/v1' }});
setDefaultOpenAIClient(client);
const runner = new Runner({{ tracingDisabled: false }});
const agent = new Agent({{ name: 'E2EAgentJS', instructions: 'Reply', model: new OpenAIChatCompletionsModel(client, 'gpt-4o-mini') }});
await runner.run(agent, 'LEAK_PROMPT');
await flushAppRecords(5000);
await new Promise((r) => setTimeout(r, 300));
"""
for level, extra, enc in (("full", {}, False), ("metadata", {}, False),
                          ("full", {"ANOSYS_ENCRYPTION_KEY": "k", "ANOSYS_ENCRYPTION_SALT": "s"}, True)):
    tag = f"oa-agents-js-{uuid.uuid4().hex[:6]}"
    r = run_js(JS / "openai-agents", JS_OA_AGENTS, env_for(tag, ANOSYS_COLLECTION_LEVEL=level, **extra))
    assert_records(f"js openai-agents {level}{' + key' if enc else ''}", ingested(FAKE_OUT, tag), level, enc)
    if r.returncode:
        check("js openai-agents: script ran", False, r.stderr[-300:])


# ── 3. Claude Agents SDK (Python & JS) ────────────────────────────────────────
PY_CLAUDE_AGENTS = """
import asyncio, time
from anosys_sdk_claude_agents import AnosysClaudeAgentsLogger, wrap_query
from anosys_sdk_core.transport import flush_app_records
from opentelemetry import trace

AnosysClaudeAgentsLogger(get_user_context=lambda: {"session_id": "sess-tc", "token": "t"}, emit_llm_spans=True)
WIRE = [
    {"type": "system", "subtype": "init", "session_id": "ca-sess-1", "model": "claude-haiku-4-5", "tools": ["Bash"]},
    {"type": "assistant", "message": {"id": "m1", "model": "claude-haiku-4-5",
     "usage": {"input_tokens": 5, "output_tokens": 3},
     "content": [{"type": "tool_use", "id": "tu1", "name": "Bash", "input": {"command": "echo ok"}}]}},
    {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "tu1", "content": "ok"}]}},
    {"type": "result", "subtype": "success", "is_error": False, "num_turns": 1, "session_id": "ca-sess-1",
     "stop_reason": "end_turn", "total_cost_usd": 0.001, "result": "LEAK_ANSWER sk-proj-abcdefghijklmnopqrstuvwx",
     "usage": {"input_tokens": 10, "output_tokens": 8}},
]
@wrap_query
async def fake_query(*, prompt, options=None):
    for item in WIRE:
        yield item

async def main():
    return [m async for m in fake_query(prompt="LEAK_PROMPT")]

asyncio.run(main())
p = trace.get_tracer_provider()
if hasattr(p, "force_flush"):
    p.force_flush(5000)
flush_app_records(5.0)
time.sleep(0.3)
"""
for level, extra, enc in (("full", {}, False), ("metadata", {}, False),
                          ("full", {"ANOSYS_ENCRYPTION_KEY": "k", "ANOSYS_ENCRYPTION_SALT": "s"}, True)):
    tag = f"ca-agents-py-{uuid.uuid4().hex[:6]}"
    r = run([sys.executable, "-c", PY_CLAUDE_AGENTS], env_for(tag, ANOSYS_COLLECTION_LEVEL=level, **extra))
    assert_records(f"py claude-agents {level}{' + key' if enc else ''}", ingested(FAKE_OUT, tag), level, enc)
    if r.returncode:
        check("py claude-agents: script ran", False, r.stderr[-300:])

JS_CLAUDE_AGENTS = """
import { AnosysClaudeAgentsLogger } from './src/index.js';
import { flushAppRecords } from 'anosys-sdk-core';
import { trace } from '@opentelemetry/api';

const l = new AnosysClaudeAgentsLogger({
  getUserContext: () => ({ session_id: 'sess-tc', token: 't' }),
  emitLlmSpans: true,
});
await l.ready;
const WIRE = [
  { type: 'system', subtype: 'init', session_id: 'ca-sess-js', model: 'claude-haiku-4-5', tools: ['Bash'] },
  { type: 'assistant', message: { id: 'm1', model: 'claude-haiku-4-5',
    usage: { input_tokens: 5, output_tokens: 3 },
    content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'echo ok' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } },
  { type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: 'ca-sess-js',
    stop_reason: 'end_turn', total_cost_usd: 0.001, result: 'LEAK_ANSWER sk-proj-abcdefghijklmnopqrstuvwx',
    usage: { input_tokens: 10, output_tokens: 8 } },
];
const wrapped = l.wrapQuery(async function* () { for (const m of WIRE) yield m; });
for await (const _m of wrapped({ prompt: 'LEAK_PROMPT' })) { /* consume */ }
const p = trace.getTracerProvider();
const d = p && typeof p.getDelegate === 'function' ? p.getDelegate() : p;
if (d && typeof d.forceFlush === 'function') await d.forceFlush();
await flushAppRecords(5000);
await new Promise((r) => setTimeout(r, 300));
"""
for level, extra, enc in (("full", {}, False), ("metadata", {}, False),
                          ("full", {"ANOSYS_ENCRYPTION_KEY": "k", "ANOSYS_ENCRYPTION_SALT": "s"}, True)):
    tag = f"ca-agents-js-{uuid.uuid4().hex[:6]}"
    r = run_js(JS / "claude-agents", JS_CLAUDE_AGENTS, env_for(tag, ANOSYS_COLLECTION_LEVEL=level, **extra))
    assert_records(f"js claude-agents {level}{' + key' if enc else ''}", ingested(FAKE_OUT, tag), level, enc)
    if r.returncode:
        check("js claude-agents: script ran", False, r.stderr[-300:])


# ── 4. Core decorators & AnosysClient (Python & JS) ───────────────────────────
PY_CORE = """
import time
from anosys_sdk_core import AnosysClient, anosys_logger, setup_api
from anosys_sdk_core.transport import flush_app_records

setup_api()
@anosys_logger(source="e2e.core.fn")
def compute(text):
    return "LEAK_ANSWER sk-proj-abcdefghijklmnopqrstuvwx"

compute("LEAK_PROMPT")
AnosysClient().send({"name": "client-call", "input": "LEAK_PROMPT", "output": "LEAK_ANSWER"})
flush_app_records(5.0)
time.sleep(0.3)
"""
for level, extra, enc in (("full", {}, False), ("metadata", {}, False),
                          ("full", {"ANOSYS_ENCRYPTION_KEY": "k", "ANOSYS_ENCRYPTION_SALT": "s"}, True)):
    tag = f"core-py-{uuid.uuid4().hex[:6]}"
    r = run([sys.executable, "-c", PY_CORE], env_for(tag, ANOSYS_COLLECTION_LEVEL=level, **extra))
    recs = ingested(FAKE_OUT, tag)
    check(f"py core decorator+client {level}{' + key' if enc else ''}: 2 records sent", len(recs) == 2, f"{len(recs)}")
    blob = json.dumps(recs)
    check(f"py core {level}: secrets scrubbed", SECRET not in blob)
    if level == "metadata":
        check("py core metadata: no prompt/answer", "LEAK_PROMPT" not in blob and "LEAK_ANSWER" not in blob)
    elif enc:
        check("py core encrypted: no plaintext and enc2 present",
              "LEAK_PROMPT" not in blob and "LEAK_ANSWER" not in blob and any(is_encrypted(v) for r_item in recs for v in r_item.values()))
    else:
        check("py core full: prompt & answer present", "LEAK_PROMPT" in blob and "LEAK_ANSWER" in blob)
    if r.returncode:
        check("py core: script ran", False, r.stderr[-300:])

JS_CORE = """
import { AnosysOpenAILogger, anosysLogger, anosysRawLogger } from './src/index.js';
import { flushAppRecords } from 'anosys-sdk-core';

const l = new AnosysOpenAILogger({ getUserContext: () => ({ session_id: 'sess-tc', token: 't' }) });
await l.ready;
const fn = anosysLogger('e2e.js.fn')((text) => 'LEAK_ANSWER sk-proj-abcdefghijklmnopqrstuvwx');
fn('LEAK_PROMPT');
await anosysRawLogger({ name: 'raw-call', llm_input: 'LEAK_PROMPT', llm_output: 'LEAK_ANSWER' });
await flushAppRecords(5000);
await new Promise((r) => setTimeout(r, 300));
"""
for level, extra, enc in (("full", {}, False), ("metadata", {}, False),
                          ("full", {"ANOSYS_ENCRYPTION_KEY": "k", "ANOSYS_ENCRYPTION_SALT": "s"}, True)):
    tag = f"core-js-{uuid.uuid4().hex[:6]}"
    r = run_js(JS / "openai", JS_CORE, env_for(tag, ANOSYS_COLLECTION_LEVEL=level, **extra))
    recs = ingested(FAKE_OUT, tag)
    check(f"js core decorator+raw {level}{' + key' if enc else ''}: 2 records sent", len(recs) == 2, f"{len(recs)}")
    blob = json.dumps(recs)
    check(f"js core {level}: secrets scrubbed", SECRET not in blob)
    if level == "metadata":
        check("js core metadata: no prompt/answer", "LEAK_PROMPT" not in blob and "LEAK_ANSWER" not in blob)
    elif enc:
        check("js core encrypted: no plaintext and enc2 present",
              "LEAK_PROMPT" not in blob and "LEAK_ANSWER" not in blob and any(is_encrypted(v) for r_item in recs for v in r_item.values()))
    else:
        check("js core full: prompt & answer present", "LEAK_PROMPT" in blob and "LEAK_ANSWER" in blob)
    if r.returncode:
        check("js core: script ran", False, r.stderr[-300:])

finish()
