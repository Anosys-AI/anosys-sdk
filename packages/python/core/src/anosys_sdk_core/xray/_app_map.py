"""The app map: a file that lists the app's steps and how they connect, checked and sent once."""

import json
import re
import secrets
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

from anosys_sdk_core.xray._names import EDGE_TYPES, LAYER_TYPES, NODE_TYPES, build_record, mask, step_attributes
from anosys_sdk_core.xray._runtime import mask_key, service_version

SHARING = ("full", "structure", "masked")
ROLES = ("source", "guard", "sink")  # where outside input enters, what checks it, what it must not reach unchecked
# how web clicks and page views find a ui step: its data-anosys-id, section, route templates, page paths
_MATCH_TEXT = ("id", "section")
_MATCH_LISTS = ("routes", "pages")
_MATCH_MAX = 512  # characters of the JSON sent
MAX_ROWS = 5000  # the console reads this many
_ID = re.compile(r"^[A-Za-z0-9_.:-]{1,128}\Z")
_APP_ID = re.compile(r"^[A-Za-z0-9_.:+/-]{1,128}\Z")


class MapError(ValueError):
    """The file can't be used; ``problems`` says why, one line each."""

    def __init__(self, problems: List[str]):
        super().__init__("; ".join(problems))
        self.problems = problems


def _is_id(value: Any) -> bool:
    return isinstance(value, str) and bool(_ID.match(value))


def _is_step_id(value: Any) -> bool:
    """``<layer>.<area>.<name>`` with a known layer."""
    return _is_id(value) and "." in value and value.split(".", 1)[0] in LAYER_TYPES


def _is_text(value: Any) -> bool:
    return isinstance(value, str) and 0 < len(value) <= 128


def _match_keys(value: Any) -> Optional[str]:
    """A step's match_keys as compact JSON with sorted keys, or None when they are not valid."""
    if not isinstance(value, dict) or not value:
        return None
    out: Dict[str, Any] = {}
    for key in sorted(value):
        item = value[key]
        if key in _MATCH_TEXT and _is_text(item):
            out[key] = item
        elif key in _MATCH_LISTS and isinstance(item, list) and len(item) <= 20 and all(_is_text(v) for v in item):
            out[key] = item
        else:
            return None
    return json.dumps(out, separators=(",", ":"), ensure_ascii=False)


def validate(data: Any) -> Dict[str, Any]:
    """The map with defaults filled in and repeated links merged. Raises MapError."""
    if not isinstance(data, dict):
        raise MapError(["the file must hold one JSON object"])
    problems: List[str] = []
    if data.get("version") != 1:
        problems.append('"version" must be 1')
    if not (isinstance(data.get("app_id"), str) and _APP_ID.match(data["app_id"])):
        problems.append('"app_id" is missing or not valid')
    sharing = data.get("sharing") or "structure"
    if sharing not in SHARING:
        problems.append(f'"sharing" must be one of {", ".join(SHARING)}')
    if not isinstance(data.get("steps"), list) or not data["steps"]:
        raise MapError([*problems, '"steps" must be a list with at least one step'])
    if not isinstance(data.get("links") or [], list):
        raise MapError([*problems, '"links" must be a list'])

    steps: Dict[str, Dict[str, Any]] = {}
    for i, step in enumerate(data["steps"], 1):
        node_id = step.get("id") if isinstance(step, dict) else None
        if not _is_step_id(node_id):
            problems.append(f'step {i}: "id" must look like <layer>.<area>.<name>, with layer {", ".join(LAYER_TYPES)}')
            continue
        if node_id in steps:
            problems.append(f"step {i}: {node_id} is listed twice")
        if step.get("type") is not None and step["type"] not in NODE_TYPES:
            problems.append(f"{node_id}: unknown type")
        workflows = step.get("workflows") or []
        if not isinstance(workflows, list) or not all(_is_id(w) for w in workflows):
            problems.append(f'{node_id}: "workflows" must be a list of ids')
            workflows = []
        for field in ("signature", "code_ref"):
            if step.get(field) is not None and not isinstance(step[field], str):
                problems.append(f'{node_id}: "{field}" must be text')
        if step.get("role") is not None and step["role"] not in ROLES:
            problems.append(f'{node_id}: "role" must be one of {", ".join(ROLES)}')
        for field, most in (("budget_ms", 86_400_000), ("complexity", 10_000)):
            value = step.get(field)
            if value is not None and (isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 < value <= most):
                problems.append(f'{node_id}: "{field}" must be a number above 0 and up to {most}')
        if step.get("parallel_group") is not None and not _is_id(step["parallel_group"]):
            problems.append(f'{node_id}: "parallel_group" must be an id')
        match_keys = None
        if step.get("match_keys") is not None:
            match_keys = _match_keys(step["match_keys"])
            if match_keys is None:
                problems.append(f'{node_id}: "match_keys" must be an object with id and section (text) and routes and pages (lists of text)')
            elif len(match_keys) > _MATCH_MAX:
                problems.append(f'{node_id}: "match_keys" is too long (at most {_MATCH_MAX} characters)')
        steps[node_id] = {**step, "workflows": list(dict.fromkeys(workflows)), "match_keys": match_keys}

    links: Dict[Tuple[str, str], Dict[str, Any]] = {}
    notes: List[str] = []
    for i, link in enumerate(data.get("links") or [], 1):
        source, target = (link.get("from"), link.get("to")) if isinstance(link, dict) else (None, None)
        missing = [end if isinstance(end, str) else "?" for end in (source, target) if not isinstance(end, str) or end not in steps]
        other = link.get("service") if isinstance(link, dict) else None
        if other is not None and (not _is_text(other) or other == data.get("service")):
            problems.append(f'link {i}: "service" must name another service')
            continue
        if other is not None and missing == [target] and _is_step_id(target):
            # A call or handoff to another service: its step is in that service's map, not in this one
            notes.append(f"link {i}: {target} is a step of the {other} service")
        elif other is not None and not missing:
            problems.append(f'link {i}: {target} is in steps; "service" is only for a step of another service')
            continue
        elif missing == [target] and _is_step_id(target):
            problems.append(f'link {i}: {target} is not in steps (for a step of another service, add "service")')
            continue
        elif missing:
            problems.append(f"link {i}: {', '.join(missing)[:200]} is not in steps")
            continue
        if link.get("type") is not None and link["type"] not in EDGE_TYPES:
            problems.append(f"link {i}: unknown type")
        if link.get("condition") is not None and not isinstance(link["condition"], str):
            problems.append(f'link {i}: "condition" must be text')
        if link.get("parallel_group") is not None and not _is_id(link["parallel_group"]):
            problems.append(f'link {i}: "parallel_group" must be an id')
        if source != target:
            links.setdefault((source, target), link)
    if problems:
        raise MapError(problems)
    return {"app_id": data["app_id"], "service": data.get("service"), "sharing": sharing,
            "steps": steps, "links": links, "notes": notes}


def plan(app: Dict[str, Any]) -> List[Dict[str, Any]]:
    """
    The rows to send: one per step, one more for each further link into a step, and one more
    for each further workflow a step starts. ``parent`` is the index of the row above.
    """
    steps, links = app["steps"], app["links"]
    incoming: Dict[str, List[str]] = {s: [] for s in steps}
    outgoing: Dict[str, List[str]] = {s: [] for s in steps}
    for source, target in links:
        if target in steps:  # a step of another service is only a row under the step that calls it
            incoming[target].append(source)
            outgoing[source].append(target)

    members: Dict[str, List[str]] = {}
    for node_id, step in steps.items():
        for workflow in step["workflows"]:
            members.setdefault(workflow, []).append(node_id)
    starts: Dict[str, List[str]] = {}  # step -> the workflows that begin there
    for workflow, ids in members.items():
        inside = set(ids)
        first = [i for i in ids if not inside.intersection(incoming[i])] or ids[:1]
        for node_id in first:
            starts.setdefault(node_id, []).append(workflow)

    rows: List[Dict[str, Any]] = []
    index: Dict[str, int] = {}
    followed = set()

    def add(node_id: str, source: Optional[str] = None, workflow: Optional[str] = None, extra: bool = True) -> None:
        rows.append({"id": node_id, "parent": index[source] if source else None, "workflow": workflow,
                     "link": links.get((source, node_id), {}) if source else {}, "extra": extra})

    tops = {s for s in steps if s in starts or not incoming[s]}
    for top in [*(s for s in steps if s in tops), *(s for s in steps if s not in tops)]:
        stack: List[Tuple[str, Optional[str]]] = [(top, None)]
        while stack:
            node_id, source = stack.pop()
            if node_id in index or (source and node_id in tops):
                continue
            if source:
                followed.add((source, node_id))
            add(node_id, source, None if source else next(iter(starts.get(node_id, [])), None), extra=False)
            index[node_id] = len(rows) - 1
            stack.extend((target, node_id) for target in reversed(outgoing[node_id]))
    for source, target in links:
        if (source, target) not in followed:
            add(target, source)
    for node_id, workflows in starts.items():
        for workflow in workflows[1:]:
            add(node_id, workflow=workflow)
    return rows


def aliases(app: Dict[str, Any]) -> Dict[str, Dict[str, str]]:
    """Masked sharing: alias -> the real id (and code reference), for the local lookup file."""
    key = mask_key(app["app_id"]) or ""
    found = {}
    for node_id, step in app["steps"].items():
        found[mask(node_id, key)] = {"id": node_id, **({"code_ref": step["code_ref"]} if step.get("code_ref") else {})}
        for workflow in step["workflows"]:
            found[mask(workflow, key, workflow=True)] = {"id": workflow}
    for _, target in app["links"]:
        if target not in app["steps"]:  # another service's step
            found[mask(target, key)] = {"id": target}
    return found


def records(app: Dict[str, Any], run_id: Optional[str] = None) -> List[Dict[str, Any]]:
    """The map as AnoSys records (not filtered or encrypted yet)."""
    run_id = run_id or str(uuid.uuid4())
    masked, key = app["sharing"] == "masked", mask_key(app["app_id"]) or ""
    rows = plan(app)
    trace_id, spans = secrets.randbits(127) + 1, [secrets.randbits(63) + 1 for _ in rows]
    now = time.time_ns()
    identity = {
        "service.name": str(app.get("service") or app["app_id"]),
        "service.version": service_version() or "",
        "anosys.env": "discovery", "anosys.mode": "discovery", "anosys.app_id": app["app_id"],
        "anosys.sharing_mode": app["sharing"], "anosys.discovery_run_id": run_id,
    }
    identity = {k: v for k, v in identity.items() if v}
    result = []
    for i, row in enumerate(rows):
        step, link = app["steps"].get(row["id"]) or {}, row["link"]
        attributes = step_attributes(row["id"], step.get("type"), link.get("type"), row["workflow"])
        if masked:
            attributes["anosys.node_id"] = mask(row["id"], key)
            if row["workflow"]:
                attributes["anosys.workflow_id"] = mask(row["workflow"], key, workflow=True)
        else:
            if link.get("condition"):
                attributes["anosys.condition"] = link["condition"][:200]
            if step.get("signature") and not row["extra"]:
                attributes["anosys.signature"] = step["signature"][:300]
            if step.get("code_ref") and not row["extra"] and app["sharing"] == "full":
                attributes["anosys.code_ref"] = step["code_ref"][:300]
            if step.get("match_keys") and not row["extra"]:
                attributes["anosys.match_keys"] = step["match_keys"]
            group = link.get("parallel_group") or (None if row["extra"] else step.get("parallel_group"))
            if group:
                attributes["anosys.parallel_group"] = group
        if not row["extra"]:  # what the code is for, never what it holds: sent in every sharing mode
            for field, attribute in (("role", "anosys.security_role"), ("budget_ms", "anosys.budget_ms"),
                                     ("complexity", "anosys.complexity")):
                if step.get(field) is not None:
                    attributes[attribute] = step[field]
        attributes.update({k: v for k, v in identity.items() if k.startswith("anosys.")})
        attributes["anosys.discovery_seq"] = i + 1
        start = now + i * 1_000_000
        parent = None if row["parent"] is None else spans[row["parent"]]
        result.append(build_record(attributes["anosys.node_id"], trace_id, spans[i], parent, start,
                                   start + 1_000_000, attributes, identity))
    return result


def load(path: str) -> Dict[str, Any]:
    try:
        with open(path, encoding="utf-8") as file:
            return validate(json.load(file))
    except OSError as e:
        raise MapError([f"can't read {path} ({e.strerror or type(e).__name__})"])
    except json.JSONDecodeError as e:
        raise MapError([f"not valid JSON: {e.msg} (line {e.lineno})"])
    except UnicodeDecodeError:
        raise MapError(["the file is not UTF-8 text"])
