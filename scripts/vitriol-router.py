#!/usr/bin/env python3
"""VITRIOL 4-slot front-door router.

Plan: .opencode/plans/2026-12-24-1913-vitriol-slot-router-plan.md

Listens on the loopback endpoint clients already use (default 127.0.0.1:8279) and
routes completion requests across several vitriol-server upstreams, each with
its own parallel slots (GPU1 fast engine, GPU0 SM-capped engine):

  * new sessions prefer the fast upstream's free slots (priority order)
  * a session keeps the (upstream, slot) it was using: the request is sent with
    llama-server's explicit `id_slot` body field, which pins the slot, and a
    busy slot queues the task there (per-slot FIFO) without touching its KV
  * spill to a lower-priority (capped) upstream only when every fast slot is
    busy and the estimated prompt is small enough (spill_max_tokens)
  * transparent HTTP/SSE proxy; aggregated /health, /slots, /metrics, /props,
    /v1/models ; observability at GET /router/status and a decision log file

Stdlib only (Python 3.11+; uses tomllib).
"""

import argparse
import collections
import dataclasses
import hashlib
import http.client
import http.server
import json
import os
import re
import shutil
import signal
import sys
import threading
import time
import tomllib
import urllib.parse
from typing import Any, Mapping, Optional

# ---------------------------------------------------------------------------
# config
# ---------------------------------------------------------------------------


@dataclasses.dataclass
class UpstreamConfig:
    name: str
    url: str
    priority: int = 0
    slot_save_dir: str = ""

    @property
    def host(self) -> str:
        return urllib.parse.urlsplit(self.url).hostname or "127.0.0.1"

    @property
    def port(self) -> int:
        u = urllib.parse.urlsplit(self.url)
        return u.port or (443 if u.scheme == "https" else 80)


@dataclasses.dataclass
class RouterConfig:
    host: str = "127.0.0.1"
    port: int = 8279
    probe_ms: int = 500
    session_ttl_s: int = 1800
    affinity_ttl_s: int = 0  # 0 = fall back to session_ttl_s
    affinity_state_file: str = ""
    max_sessions: int = 256
    spill_max_tokens: int = 16384
    kv_port: bool = False
    kv_port_timeout_ms: int = 5000
    kv_port_max_bytes: int = 4294967296
    prefer_decode_isolation: bool = True
    promote_sole_to_fast: bool = True
    promote_cooldown_s: int = 3600
    log_file: str = ""
    upstreams: list[UpstreamConfig] = dataclasses.field(default_factory=list)

    def sorted_upstreams(self) -> list[UpstreamConfig]:
        return sorted(self.upstreams, key=lambda u: (u.priority, u.name))


def load_config(path: str, port_override: Optional[int] = None) -> RouterConfig:
    with open(path, "rb") as f:
        data = tomllib.load(f)
    r = data.get("router", {})
    ups = [
        UpstreamConfig(
            name=str(u.get("name") or f"up{idx}"),
            url=str(u["url"]).rstrip("/"),
            priority=int(u.get("priority", idx)),
            slot_save_dir=str(u.get("slot_save_dir", "") or ""),
        )
        for idx, u in enumerate(data.get("upstream", []))
    ]
    if not ups:
        raise ValueError(f"{path}: no [[upstream]] entries")
    log_cfg = data.get("log", {})
    cfg = RouterConfig(
        host=str(r.get("host", "127.0.0.1")),
        port=int(r.get("port", 8279)),
        probe_ms=max(50, int(r.get("probe_ms", 500))),
        session_ttl_s=max(1, int(r.get("session_ttl_s", 1800))),
        affinity_ttl_s=max(0, int(r.get("affinity_ttl_s", 0))),
        affinity_state_file=str(r.get("affinity_state_file", "")),
        max_sessions=max(1, int(r.get("max_sessions", 256))),
        spill_max_tokens=max(0, int(r.get("spill_max_tokens", 16384))),
        kv_port=bool(r.get("kv_port", False)),
        kv_port_timeout_ms=max(50, int(r.get("kv_port_timeout_ms", 5000))),
        kv_port_max_bytes=max(0, int(r.get("kv_port_max_bytes", 4294967296))),
        prefer_decode_isolation=bool(r.get("prefer_decode_isolation", True)),
        promote_sole_to_fast=bool(r.get("promote_sole_to_fast", True)),
        promote_cooldown_s=max(0, int(r.get("promote_cooldown_s", 3600))),
        log_file=str(log_cfg.get("file", "")),
        upstreams=ups,
    )
    if port_override is not None:
        cfg.port = port_override
    return cfg


# ---------------------------------------------------------------------------
# pure helpers (unit-tested, no I/O)
# ---------------------------------------------------------------------------

SESSION_HEADERS = (
    "x-vitriol-session",
    "x-session-id",
    "x-codex-session-id",
    "x-openai-session-id",
    "x-codex-thread-id",
    "session_id",
)

COMPLETION_PATHS = {
    "/completion",
    "/completions",
    "/chat/completions",
    "/responses",
    "/infill",
    "/v1/completions",
    "/v1/chat/completions",
    "/v1/responses",
}

RATE_GAUGES = {
    "llamacpp:prompt_tokens_seconds": (
        "llamacpp:prompt_tokens_total",
        "llamacpp:prompt_seconds_total",
    ),
    "llamacpp:predicted_tokens_seconds": (
        "llamacpp:tokens_predicted_total",
        "llamacpp:tokens_predicted_seconds_total",
    ),
    "vitriol:prompt_tokens_seconds": (
        "vitriol:prompt_tokens_total",
        "vitriol:prompt_seconds_total",
    ),
    "vitriol:predicted_tokens_seconds": (
        "vitriol:tokens_predicted_total",
        "vitriol:tokens_predicted_seconds_total",
    ),
}


def header_session_key(header_get, names=SESSION_HEADERS) -> Optional[str]:
    """Session id from a client session header, if the client sends one."""
    for name in names:
        value = header_get(name)
        if value:
            value = value.strip()
            if value:
                return "hdr:" + value
    return None


def prompt_prefix_payload(body: Any) -> Any:
    """The session-defining head of a request (stable as the conversation grows).

    The first system/developer message plus the first non-system message (chat),
    instructions + first input item (Responses), or the first part of the prompt
    (native completion). Appended turns never change these bytes.
    """
    if not isinstance(body, dict):
        return None
    if isinstance(body.get("messages"), list):
        msgs = [m for m in body["messages"] if isinstance(m, dict)]
        sys_msgs = [m for m in msgs if m.get("role") in ("system", "developer")]
        other = [m for m in msgs if m.get("role") not in ("system", "developer")]
        take = ([sys_msgs[0]] if sys_msgs else []) + ([other[0]] if other else [])
        if not take:
            return None
        return {"messages": take}
    if "input" in body:
        instr = body.get("instructions")
        inp = body.get("input")
        if isinstance(inp, str):
            return {"instructions": instr, "input": inp[:2048]}
        if isinstance(inp, list):
            first = next(
                (
                    x
                    for x in inp
                    if isinstance(x, dict)
                    and x.get("role") in ("user", "system", "developer")
                ),
                inp[0] if inp else None,
            )
            if first is None:
                return None
            return {"instructions": instr, "input": first}
        return None
    if "prompt" in body:
        prompt = body.get("prompt")
        if isinstance(prompt, str):
            return {"prompt": prompt[:2048]}
        return {"prompt": prompt}
    return None


def prefix_session_key(body: Any) -> Optional[str]:
    """Hash of the canonical session head (first system + first user turn)."""
    payload = prompt_prefix_payload(body)
    if payload is None:
        return None
    try:
        raw = json.dumps(
            payload,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
    except (TypeError, ValueError):
        return None
    if not raw:
        return None
    return "pfx:" + hashlib.sha256(raw[:16384]).hexdigest()[:16]


def body_session_key(body: Any) -> Optional[str]:
    """Session id supplied inside the request body (Codex keys every turn)."""
    if not isinstance(body, dict):
        return None
    value = body.get("prompt_cache_key")
    if isinstance(value, str) and value.strip():
        return "pck:" + value.strip()
    meta = body.get("client_metadata")
    if isinstance(meta, dict):
        for field in ("session_id", "thread_id"):
            value = meta.get(field)
            if isinstance(value, str) and value.strip():
                return "meta:" + value.strip()
    return None


def session_key(header_get, body: Any) -> str:
    return (
        header_session_key(header_get)
        or body_session_key(body)
        or prefix_session_key(body)
        or "anon"
    )


DEFAULT_NAMESPACE_BUDGET_BYTES = 32768
CODEX_APPS_NAMESPACE_PREFIX = "mcp__codex_apps__"


def _namespace_budget_bytes() -> int:
    """Engine-side Responses namespace byte budget (env override respected)."""
    raw = os.environ.get("VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES")
    if raw is None:
        return DEFAULT_NAMESPACE_BUDGET_BYTES
    try:
        return max(0, int(raw))
    except ValueError:
        return DEFAULT_NAMESPACE_BUDGET_BYTES


def _serialized_chars(value: Any) -> int:
    try:
        return len(json.dumps(value, separators=(",", ":"), ensure_ascii=False))
    except (TypeError, ValueError):
        return 0


def _tool_chars(body: dict) -> int:
    """Approximate tool-schema prompt chars the engine will actually flatten."""
    total = 0
    tools = body.get("tools")
    if isinstance(tools, list):
        budget = _namespace_budget_bytes()
        ns_bytes = 0
        for tool in tools:
            if not isinstance(tool, dict):
                continue
            ttype = tool.get("type")
            if ttype == "function":
                total += _serialized_chars(tool)
            elif ttype == "namespace":
                name = tool.get("name")
                if isinstance(name, str) and name.startswith(
                    CODEX_APPS_NAMESPACE_PREFIX
                ):
                    continue
                raw = _serialized_chars(tool)
                if ns_bytes + raw > budget:
                    continue
                ns_bytes += raw
                total += raw
    functions = body.get("functions")
    if isinstance(functions, list):
        for fn in functions:
            total += _serialized_chars(fn)
    return total


def estimate_tokens(body: Any) -> int:
    """Prompt size estimate (chars/4): message text + engine-flattened tools."""
    if not isinstance(body, dict):
        return 0
    texts: list[str] = []

    def collect(x: Any) -> None:
        if isinstance(x, str):
            texts.append(x)
        elif isinstance(x, list):
            for item in x:
                collect(item)
        elif isinstance(x, dict):
            for key in (
                "content",
                "text",
                "input",
                "instructions",
                "prompt",
                "arguments",
                "output",
            ):
                if key in x:
                    collect(x[key])

    if "messages" in body:
        collect(body["messages"])
    elif "input" in body:
        collect(body.get("instructions"))
        collect(body["input"])
    elif "prompt" in body:
        collect(body["prompt"])

    total_chars = sum(len(t) for t in texts) + _tool_chars(body)
    if total_chars == 0:
        return 0
    return max(1, total_chars // 4)


@dataclasses.dataclass
class UpstreamView:
    name: str
    priority: int
    up: bool
    slots: list[dict]  # last /slots answer (possibly stale while down)


@dataclasses.dataclass
class Decision:
    upstream: str
    slot: int
    reason: str  # affinity | free-fast | spill | queue | explicit
    affinity: bool
    overflow: bool = False
    preferred: Optional[tuple[str, int]] = None
    kv_port: str = ""
    promoted: bool = False
    promotion_fallback: Optional[tuple[str, int]] = None


def _slot_ids(view: UpstreamView) -> Optional[set[int]]:
    if not view.slots:
        return None
    return {int(s.get("id", i)) for i, s in enumerate(view.slots)}


def _reserved_counts(
    affinity: Mapping[str, tuple[str, int, float]], now: float, ttl_s: float
) -> dict[str, int]:
    """Count unexpired sessions currently pinned to each upstream."""
    counts: dict[str, int] = {}
    for name, _slot, last_used in affinity.values():
        if now - last_used <= ttl_s:
            counts[name] = counts.get(name, 0) + 1
    return counts


def _upstream_full(view: UpstreamView) -> bool:
    """True when an upstream reported slots and all of them are processing."""
    return bool(view.slots) and all(s.get("is_processing") for s in view.slots)


def _has_other_free_upstream(views: list[UpstreamView], pinned: str) -> bool:
    """True when another healthy upstream has at least one idle slot."""
    return any(
        view.up
        and view.name != pinned
        and any(not slot.get("is_processing") for slot in view.slots)
        for view in views
    )


def _slot_is_decoding(slot: Mapping[str, Any]) -> bool:
    """True when a processing slot is generating (not prefilling)."""
    if not slot.get("is_processing"):
        return False
    next_token = slot.get("next_token")
    if isinstance(next_token, list) and next_token:
        first = next_token[0]
        if isinstance(first, dict) and int(first.get("n_decoded") or 0) > 0:
            return True
    if int(slot.get("n_decoded") or 0) > 0:
        return True
    return float(slot.get("decode_tps") or 0.0) > 0.0


def _has_decoding_slot(view: UpstreamView) -> bool:
    """True when any slot on this upstream is currently decoding."""
    return any(_slot_is_decoding(slot) for slot in view.slots)


def classify_decode_collocation(
    views: list[UpstreamView], upstream_name: str
) -> tuple[bool, bool]:
    """Return (chosen card already decodes, another card has a free slot)."""
    target = next((v for v in views if v.name == upstream_name), None)
    collocated = target is not None and _has_decoding_slot(target)
    other_free = any(
        v.up
        and v.name != upstream_name
        and any(not s.get("is_processing") for s in v.slots)
        for v in views
    )
    return collocated, other_free


def choose_route(
    session: Optional[str],
    views: list[UpstreamView],
    affinity: Mapping[str, tuple[str, int, float]],
    slot_assigned: Mapping[tuple[str, int], float],
    now: float,
    est_tokens: int,
    ttl_s: float,
    spill_max_tokens: int,
    active_ttl_s: Optional[float] = None,
    placements: Optional[Mapping[str, tuple[str, int, float]]] = None,
    prefer_decode_isolation: bool = True,
) -> Optional[Decision]:
    """Pure routing decision (plan I3-I5). None = no upstream healthy."""
    if active_ttl_s is None:
        active_ttl_s = ttl_s
    by_name = {v.name: v for v in views}
    preferred_keep: Optional[tuple[str, int]] = None

    # 1. affinity: stick to the preferred (upstream, slot) unless the preferred
    # card is completely busy while another card has an idle slot; then route
    # overflow elsewhere while keeping the preferred placement intact.
    if session is not None:
        entry = affinity.get(session)
        if entry is not None:
            name, slot, last_used = entry
            view = by_name.get(name)
            ids = _slot_ids(view) if view is not None else None
            if view is not None and (now - last_used) <= ttl_s:
                if not view.up:
                    preferred_keep = (name, slot)
                elif ids is None or slot in ids:
                    if not (
                        _upstream_full(view) and _has_other_free_upstream(views, name)
                    ):
                        return Decision(name, slot, "affinity", True)
                    preferred_keep = (name, slot)

    ordered = sorted(views, key=lambda v: (v.priority, v.name))
    any_higher_up = [v for v in ordered if v.up]
    reserved = _reserved_counts(affinity, now, active_ttl_s)

    def _reason(view: UpstreamView) -> str:
        return "free-fast" if view.priority == 0 else "spill"

    # 1b. reuse active overflow placement while preferred stays unavailable
    if session is not None and preferred_keep is not None and placements is not None:
        placement = placements.get(session)
        if placement is not None:
            pname, pslot, _ = placement
            pview = by_name.get(pname)
            if (
                pview is not None
                and pview.up
                and pview.name != preferred_keep[0]
                and any(
                    int(s.get("id", i)) == pslot and not s.get("is_processing")
                    for i, s in enumerate(pview.slots)
                )
            ):
                return Decision(
                    pname,
                    pslot,
                    _reason(pview),
                    False,
                    overflow=True,
                    preferred=preferred_keep,
                )

    # 2. new session or overflow: spread across cards by fewest active sessions
    # (ties by priority), then pick the cheapest-eviction free slot.
    eligible: list[tuple[UpstreamView, list[dict]]] = []
    for view in ordered:
        if not view.up:
            continue
        if view.priority >= 1 and est_tokens > spill_max_tokens:
            faster_idle = any(
                o.up
                and o.priority < view.priority
                and bool(o.slots)
                and all(not s.get("is_processing") for s in o.slots)
                for o in ordered
            )
            if faster_idle:
                continue
        free = [s for s in view.slots if not s.get("is_processing")]
        if not free:
            continue
        eligible.append((view, free))
    eligible.sort(
        key=lambda vf: (
            1 if (prefer_decode_isolation and _has_decoding_slot(vf[0])) else 0,
            reserved.get(vf[0].name, 0),
            vf[0].priority,
            vf[0].name,
        )
    )
    if eligible:
        view, free = eligible[0]
        pick = min(
            free,
            key=lambda s: (
                int(s.get("n_prompt_tokens") or 0),
                float(slot_assigned.get((view.name, int(s.get("id", 0))), 0.0)),
                int(s.get("id", 0)),
            ),
        )
        slot = int(pick.get("id", 0))
        return Decision(
            view.name,
            slot,
            _reason(view),
            False,
            overflow=preferred_keep is not None,
            preferred=preferred_keep,
        )

    # 3. everything busy: queue on the pinned preferred card if healthy, else
    # on the highest-priority healthy upstream (LRU slot).
    if preferred_keep is not None:
        pview = by_name.get(preferred_keep[0])
        if pview is not None and pview.up:
            return Decision(pview.name, preferred_keep[1], "affinity", True)
    if not any_higher_up:
        return None
    view = any_higher_up[0]
    if view.slots:
        pick = min(
            view.slots,
            key=lambda s: (
                float(slot_assigned.get((view.name, int(s.get("id", 0))), 0.0)),
                int(s.get("id", 0)),
            ),
        )
        slot = int(pick.get("id", 0))
    else:
        slot = 0
    return Decision(
        view.name,
        slot,
        "queue",
        False,
        overflow=preferred_keep is not None,
        preferred=preferred_keep,
    )


def merge_slots(views: list[UpstreamView]) -> list[dict]:
    """Merged /slots: global ids ordered by priority, upstream fields kept."""
    out: list[dict] = []
    gid = 0
    for view in sorted(views, key=lambda v: (v.priority, v.name)):
        if not view.up:
            continue
        for slot in view.slots:
            item = dict(slot)
            local = slot.get("id", gid)
            item["id"] = gid
            item["upstream"] = view.name
            item["upstream_slot"] = local
            gid += 1
            out.append(item)
    return out


_SAMPLE_RE = re.compile(r"^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(\S+)")


@dataclasses.dataclass
class _Metric:
    value: float
    kind: str  # counter | gauge
    help: str = ""
    labels: str = ""


def _parse_metrics(
    text: str,
    acc: dict[tuple[str, str], _Metric],
    helps: dict[str, str],
    types: dict[str, str],
) -> None:
    for line in text.splitlines():
        if line.startswith("# HELP "):
            parts = line.split(" ", 3)
            if len(parts) >= 4:
                helps.setdefault(parts[2], parts[3])
            continue
        if line.startswith("# TYPE "):
            parts = line.split(" ", 3)
            if len(parts) >= 4:
                types[parts[2]] = parts[3].strip()
            continue
        if not line or line.startswith("#"):
            continue
        m = _SAMPLE_RE.match(line)
        if not m:
            continue
        name, labels, raw = m.group(1), m.group(2) or "", m.group(3)
        try:
            value = float(raw)
        except ValueError:
            continue
        key = (name, labels)
        mtype = types.get(
            name, "counter" if name.endswith(("_total", "_sum", "_count")) else "gauge"
        )
        prev = acc.get(key)
        is_sum = (
            mtype == "counter"
            or name.endswith(("_total", "_sum", "_count"))
            or name.startswith(("llamacpp:requests_", "vitriol:requests_"))
        )
        if prev is None:
            acc[key] = _Metric(
                value=value, kind=mtype, help=helps.get(name, ""), labels=labels
            )
        elif is_sum:
            acc[key].value += value
        else:
            acc[key].value = max(acc[key].value, value)


def merge_metrics(texts: list[str]) -> str:
    """Aggregate prometheus texts from the upstream engines (plan I6).

    counters (_total/_sum/_count or TYPE counter) -> sum; the throughput gauges
    (prompt/predicted tokens_seconds) -> recomputed from the summed counters;
    requests_processing/deferred -> sum; other gauges -> max.
    """
    acc: dict[tuple[str, str], _Metric] = {}
    helps: dict[str, str] = {}
    types: dict[str, str] = {}
    for text in texts:
        _parse_metrics(text, acc, helps, types)

    # recompute throughput gauges from summed counters
    for rate_name, (num_name, den_name) in RATE_GAUGES.items():
        nums = [m.value for (n, _), m in acc.items() if n == num_name]
        dens = [m.value for (n, _), m in acc.items() if n == den_name]
        if nums and dens:
            total_den = sum(dens)
            rate = (sum(nums) / total_den) if total_den > 0 else 0.0
            for key in list(acc):
                if key[0] == rate_name:
                    acc[key].value = rate

    lines: list[str] = []
    emitted_types: set[str] = set()
    emitted_help: set[str] = set()
    for (name, labels), metric in sorted(acc.items()):
        if name not in emitted_types:
            emitted_types.add(name)
            lines.append(f"# TYPE {name} {metric.kind}")
        if name in helps and name not in emitted_help:
            emitted_help.add(name)
            lines.append(f"# HELP {name} {helps[name]}")
        val = metric.value
        lines.append(
            f"{name}{labels} {val:.6g}"
            if val != int(val)
            else f"{name}{labels} {int(val)}"
        )
    return "\n".join(lines) + "\n"


def _inject_upstream_label(labels: str, upstream: str) -> str:
    """Return a Prometheus label set with `upstream="<name>"` added."""
    escaped = upstream.replace("\\", "\\\\").replace('"', '\\"')
    pair = f'upstream="{escaped}"'
    inner = labels[1:-1] if labels.startswith("{") and labels.endswith("}") else ""
    if not inner:
        return "{" + pair + "}"
    if "upstream=" in inner:
        return "{" + inner + "}"
    return "{" + pair + "," + inner + "}"


def merge_metrics_per_upstream(scrapes: list[tuple[str, str]]) -> str:
    """Emit each upstream's metrics separately with an `upstream` label.

    Unlike merge_metrics(), values are not summed or maxed across engines;
    every upstream keeps its own samples. Existing metric names and label
    sets are preserved, and one HELP/TYPE line per metric family is emitted.
    """
    helps: dict[str, str] = {}
    types: dict[str, str] = {}
    rows: list[tuple[str, str, float, str]] = []
    for upstream, text in scrapes:
        local: dict[tuple[str, str], _Metric] = {}
        local_helps: dict[str, str] = {}
        local_types: dict[str, str] = {}
        _parse_metrics(text, local, local_helps, local_types)
        for name, value in local_helps.items():
            helps.setdefault(name, value)
        for name, value in local_types.items():
            types.setdefault(name, value)
        for (name, labels), metric in local.items():
            injected = _inject_upstream_label(labels, upstream)
            rows.append((name, injected, metric.value, metric.kind))
    lines: list[str] = []
    emitted_types: set[str] = set()
    emitted_help: set[str] = set()
    for name, labels, val, kind in sorted(rows, key=lambda row: (row[0], row[1])):
        if name not in emitted_types:
            emitted_types.add(name)
            lines.append(f"# TYPE {name} {types.get(name, kind)}")
        if name in helps and name not in emitted_help:
            emitted_help.add(name)
            lines.append(f"# HELP {name} {helps[name]}")
        lines.append(
            f"{name}{labels} {val:.6g}"
            if val != int(val)
            else f"{name}{labels} {int(val)}"
        )
    return "\n".join(lines) + ("\n" if lines else "")


# ---------------------------------------------------------------------------
# runtime state
# ---------------------------------------------------------------------------


@dataclasses.dataclass
class SlotLease:
    token: str
    session: str
    upstream: str
    slot: int
    expires_at: float
    migration: bool = False


class RouterState:
    def __init__(self, cfg: RouterConfig):
        self.cfg = cfg
        self.lock = threading.RLock()
        self.up: dict[str, bool] = {u.name: False for u in cfg.upstreams}
        self.slots: dict[str, list[dict]] = {u.name: [] for u in cfg.upstreams}
        self.last_ok: dict[str, float] = {u.name: 0.0 for u in cfg.upstreams}
        self.affinity: dict[str, tuple[str, int, float]] = {}
        self.placements: dict[str, tuple[str, int, float]] = {}
        self.affinity_ttl_s = float(cfg.affinity_ttl_s or cfg.session_ttl_s)
        self.slot_assigned: dict[tuple[str, int], float] = {}
        self.leases: dict[tuple[str, int], SlotLease] = {}
        self._lease_tokens: dict[str, tuple[str, int]] = {}
        self._lease_seq = 0
        self.slot_owner: dict[tuple[str, int], str] = {}
        self.kv_ports: dict[str, int] = {"ok": 0, "skip": 0, "fallback": 0}
        self.runtime_ids: dict[str, Optional[tuple[Any, ...]]] = {}
        self._runtime_checked_at: dict[str, float] = {}
        self.promoted_at: dict[str, float] = {}
        self.routed: dict[tuple[str, int], int] = collections.defaultdict(int)
        self.affinity_hits = 0
        self.spills = 0
        self.failovers = 0
        self.promotions = 0
        self.decode_collocated_routes = 0
        self.decode_avoidable_routes = 0
        self.affinity_decode_collocations = 0
        self.decisions: collections.deque = collections.deque(maxlen=50)
        self.proxy_recent: collections.deque = collections.deque(maxlen=20)
        self._log_lock = threading.Lock()
        self._stop = threading.Event()
        self._probe_thread: Optional[threading.Thread] = None
        self._load_affinity()

    # -- affinity persistence --------------------------------------------

    def _load_affinity(self) -> None:
        path = self.cfg.affinity_state_file
        if not path:
            return
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = json.load(f)
        except FileNotFoundError:
            return
        except Exception as exc:
            print(
                f"vitriol-router: ignoring affinity state {path}: {exc}",
                file=sys.stderr,
                flush=True,
            )
            return
        if not isinstance(raw, dict):
            return
        schema = raw.get("__schema__")
        if schema is not None and schema != 1:
            print(
                f"vitriol-router: ignoring unsupported affinity state schema {schema!r} in {path}",
                file=sys.stderr,
                flush=True,
            )
            return
        names = {u.name for u in self.cfg.upstreams}
        now = time.time()
        loaded = 0

        def _load_map(entries: Any, dest: dict[str, tuple[str, int, float]]) -> int:
            if not isinstance(entries, dict):
                return 0
            count = 0
            for key, val in entries.items():
                if (
                    not isinstance(key, str)
                    or not isinstance(val, list)
                    or len(val) != 3
                ):
                    continue
                name, slot, last_used = val
                if name not in names:
                    continue
                try:
                    slot_i = int(slot)
                    last_f = float(last_used)
                except (TypeError, ValueError):
                    continue
                if now - last_f > self.affinity_ttl_s:
                    continue
                dest[key] = (str(name), slot_i, last_f)
                count += 1
            return count

        loaded = _load_map(raw, self.affinity)
        loaded += _load_map(raw.get("__placements__"), self.placements)
        if loaded:
            print(
                f"vitriol-router: loaded {loaded} affinity/placement session(s) from {path}",
                file=sys.stderr,
                flush=True,
            )

    def _save_affinity(self, force: bool = False) -> None:
        """Persist affinity + placements atomically; never debounce/drop writes."""
        del force
        path = self.cfg.affinity_state_file
        if not path:
            return
        payload: dict[str, Any] = {"__schema__": 1}
        payload.update({k: [v[0], v[1], v[2]] for k, v in self.affinity.items()})
        if self.placements:
            payload["__placements__"] = {
                k: [v[0], v[1], v[2]] for k, v in self.placements.items()
            }
        try:
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
            tmp = f"{path}.tmp.{os.getpid()}"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, separators=(",", ":"))
            os.replace(tmp, path)
        except Exception as exc:
            print(
                f"vitriol-router: failed to save affinity state {path}: {exc}",
                file=sys.stderr,
                flush=True,
            )

    # -- upstream probing ------------------------------------------------

    def _fetch_slots(
        self, up: UpstreamConfig, timeout: float = 1.0
    ) -> Optional[list[dict]]:
        try:
            conn = http.client.HTTPConnection(up.host, up.port, timeout=timeout)
            conn.request("GET", "/slots", headers={"Accept-Encoding": "identity"})
            resp = conn.getresponse()
            body = resp.read()
            conn.close()
            if resp.status != 200:
                return None
            data = json.loads(body.decode("utf-8", "replace"))
            if isinstance(data, dict):
                data = data.get("slots", [])
            if not isinstance(data, list):
                return None
            return data
        except Exception:
            return None

    def probe_once(self) -> None:
        now = time.time()
        for up in self.cfg.upstreams:
            slots = self._fetch_slots(up)
            need_runtime = False
            with self.lock:
                was_up = self.up[up.name]
                if slots is not None:
                    self.up[up.name] = True
                    self.last_ok[up.name] = now
                    self.slots[up.name] = slots
                    checked = self._runtime_checked_at.get(up.name, 0.0)
                    if (
                        not was_up
                        or up.name not in self.runtime_ids
                        or (
                            self.runtime_ids.get(up.name) is None
                            and now - checked > 5.0
                        )
                    ):
                        need_runtime = True
                        self._runtime_checked_at[up.name] = now
                else:
                    self.up[up.name] = False
            if need_runtime:
                ident = self._runtime_identity(up)
                with self.lock:
                    self.runtime_ids[up.name] = ident

    def start_probe(self) -> None:
        def loop() -> None:
            while not self._stop.is_set():
                self.probe_once()
                self._stop.wait(self.cfg.probe_ms / 1000.0)

        self._stop.clear()
        self._probe_thread = threading.Thread(
            target=loop, name="vitriol-router-probe", daemon=True
        )
        self._probe_thread.start()

    def stop_probe(self) -> None:
        self._stop.set()

    def views(self) -> list[UpstreamView]:
        with self.lock:
            return [
                UpstreamView(
                    u.name, u.priority, self.up[u.name], list(self.slots[u.name])
                )
                for u in self.cfg.upstreams
            ]

    # -- leases / placement helpers --------------------------------------

    def _new_lease_locked(
        self, session: str, upstream: str, slot: int, migration: bool = False
    ) -> str:
        self._lease_seq += 1
        token = f"{os.getpid()}-{self._lease_seq}-{time.time_ns()}"
        self.leases[(upstream, slot)] = SlotLease(
            token, session, upstream, slot, time.time() + 3600.0, migration
        )
        self._lease_tokens[token] = (upstream, slot)
        return token

    def release_lease(self, token: Optional[str]) -> bool:
        if not token:
            return False
        with self.lock:
            key = self._lease_tokens.pop(token, None)
            if key is None:
                return False
            lease = self.leases.get(key)
            if lease is not None and lease.token == token:
                self.leases.pop(key, None)
                return True
            return False

    def _leased_views_locked(self) -> list[UpstreamView]:
        views: list[UpstreamView] = []
        for u in self.cfg.upstreams:
            slots: list[dict] = []
            for i, slot in enumerate(self.slots[u.name]):
                item = dict(slot)
                sid = int(item.get("id", i))
                if (u.name, sid) in self.leases:
                    item["is_processing"] = True
                    item["_leased"] = True
                slots.append(item)
            views.append(UpstreamView(u.name, u.priority, self.up[u.name], slots))
        return views

    def _upstream(self, name: str) -> Optional[UpstreamConfig]:
        return next((u for u in self.cfg.upstreams if u.name == name), None)

    @staticmethod
    def _kv_identity(runtime: Any) -> Optional[tuple[Any, ...]]:
        if not isinstance(runtime, dict):
            return None
        if runtime.get("schema") != 1 or runtime.get("ok") is not True:
            return None
        model = runtime.get("model") or {}
        rt = runtime.get("runtime") or {}
        return (
            model.get("file"),
            model.get("desc"),
            model.get("size_bytes"),
            model.get("n_params"),
            rt.get("cache_type_k"),
            rt.get("cache_type_v"),
            bool(rt.get("flash_attn")),
            rt.get("slot_window"),
        )

    def _http_json(
        self, up: UpstreamConfig, method: str, path: str, payload: Any, timeout: float
    ) -> tuple[bool, Any]:
        conn = http.client.HTTPConnection(up.host, up.port, timeout=timeout)
        try:
            body = json.dumps(payload).encode("utf-8") if payload is not None else None
            headers = {"Accept-Encoding": "identity"}
            if body is not None:
                headers["Content-Type"] = "application/json"
                headers["Content-Length"] = str(len(body))
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            conn.close()
            if resp.status != 200:
                return False, f"http_{resp.status}"
            try:
                return True, json.loads(raw.decode("utf-8", "replace"))
            except Exception:
                return False, "bad_json"
        except Exception as exc:
            try:
                conn.close()
            except Exception:
                pass
            return False, type(exc).__name__

    def _runtime_identity(self, up: UpstreamConfig) -> Optional[tuple[Any, ...]]:
        ok, data = self._http_json(
            up, "GET", "/runtime", None, min(2.0, self.cfg.kv_port_timeout_ms / 1000.0)
        )
        return self._kv_identity(data) if ok else None

    def _live_slots(self, up: UpstreamConfig) -> Optional[list[dict]]:
        return self._fetch_slots(
            up, timeout=min(2.0, self.cfg.kv_port_timeout_ms / 1000.0)
        )

    def _xfer_name(self, src: str, src_slot: int, dst: str, dst_slot: int) -> str:
        safe = lambda value: re.sub(r"[^A-Za-z0-9._-]", "_", value)
        return f"router-xfer-{safe(src)}-s{src_slot}-to-{safe(dst)}-s{dst_slot}.bin"

    @staticmethod
    def _find_slot(slots: list[dict], slot_id: int) -> Optional[dict]:
        for i, slot in enumerate(slots):
            if int(slot.get("id", i)) == slot_id:
                return slot
        return None

    def _kv_port_result(self, result: str) -> str:
        bucket = result.split(":", 1)[0]
        if bucket in self.kv_ports:
            self.kv_ports[bucket] += 1
        return result

    def try_kv_port(
        self,
        session: str,
        decision: Decision,
        source_lease_token: Optional[str],
        source_key: Optional[tuple[str, int]],
    ) -> str:
        """Best-effort slot KV transfer from previous placement to decision slot."""
        result = "skip:none"
        try:
            if not self.cfg.kv_port:
                result = "skip:disabled"
                return result
            if decision.reason == "explicit" or source_key is None:
                result = "skip:none"
                return result
            dst_key = (decision.upstream, decision.slot)
            if source_key == dst_key:
                result = "skip:same"
                return result
            src_up = self._upstream(source_key[0])
            dst_up = self._upstream(decision.upstream)
            if src_up is None or dst_up is None:
                result = "skip:upstream"
                return result
            src_dir, dst_dir = src_up.slot_save_dir, dst_up.slot_save_dir
            if (
                not src_dir
                or not dst_dir
                or not os.path.isdir(src_dir)
                or not os.path.isdir(dst_dir)
            ):
                result = "skip:dirs"
                return result
            src_id = self._runtime_identity(src_up)
            dst_id = self._runtime_identity(dst_up)
            if src_id is None or dst_id is None or src_id != dst_id:
                result = "skip:identity"
                return result
            src_slots = self._live_slots(src_up)
            dst_slots = self._live_slots(dst_up)
            if src_slots is None or dst_slots is None:
                result = "skip:slots"
                return result
            src_slot = self._find_slot(src_slots, source_key[1])
            dst_slot = self._find_slot(dst_slots, decision.slot)
            if src_slot is None or dst_slot is None:
                result = "skip:slot_missing"
                return result
            if src_slot.get("is_processing") or dst_slot.get("is_processing"):
                result = "skip:busy"
                return result
            if int(src_slot.get("n_prompt_tokens") or 0) <= 0:
                result = "skip:empty"
                return result
            timeout_s = self.cfg.kv_port_timeout_ms / 1000.0
            name = self._xfer_name(
                source_key[0], source_key[1], decision.upstream, decision.slot
            )
            ok, saved = self._http_json(
                src_up,
                "POST",
                f"/slots/{source_key[1]}?action=save",
                {"filename": name},
                timeout_s,
            )
            if not ok or not isinstance(saved, dict):
                result = f"fallback:save_{saved}"
                return result
            n_bytes = int(saved.get("n_bytes") or saved.get("n_written") or 0)
            if n_bytes <= 0 or (
                self.cfg.kv_port_max_bytes > 0 and n_bytes > self.cfg.kv_port_max_bytes
            ):
                result = "fallback:size"
                return result
            src_path = os.path.join(src_dir, name)
            dst_path = os.path.join(dst_dir, name)
            if not os.path.isfile(src_path):
                result = "fallback:missing_file"
                return result
            try:
                size = os.path.getsize(src_path)
                free = shutil.disk_usage(dst_dir).free
            except OSError:
                result = "fallback:stat"
                return result
            if (
                size <= 0
                or size > self.cfg.kv_port_max_bytes
                or free < size + 64 * 1024 * 1024
            ):
                result = "fallback:budget"
                return result
            tmp = f"{dst_path}.tmp.{os.getpid()}"
            shutil.copyfile(src_path, tmp)
            os.replace(tmp, dst_path)
            src_ring = src_path + ".ckptring"
            dst_ring = dst_path + ".ckptring"
            if os.path.isfile(src_ring):
                ring_tmp = f"{dst_ring}.tmp.{os.getpid()}"
                shutil.copyfile(src_ring, ring_tmp)
                os.replace(ring_tmp, dst_ring)
            else:
                try:
                    if os.path.isfile(dst_ring):
                        os.remove(dst_ring)
                except OSError:
                    pass
            ok, restored = self._http_json(
                dst_up,
                "POST",
                f"/slots/{decision.slot}?action=restore",
                {"filename": name},
                timeout_s,
            )
            if (
                not ok
                or not isinstance(restored, dict)
                or int(
                    restored.get("n_tokens") or restored.get("n_restored") or 0
                )
                <= 0
            ):
                result = f"fallback:restore_{restored}"
                return result
            result = "ok"
            return result
        except Exception as exc:
            result = f"fallback:{type(exc).__name__}"
            return result
        finally:
            self.release_lease(source_lease_token)
            with self.lock:
                self._kv_port_result(result)
            if result == "ok" or result.startswith("fallback"):
                print(
                    f"vitriol-router: kv port {source_key} -> "
                    f"{decision.upstream}:{decision.slot} {result}",
                    file=sys.stderr,
                    flush=True,
                )

    def _promotion_target_locked(
        self, key: str, chosen: Decision, now: float, views: list[UpstreamView]
    ) -> Optional[Decision]:
        """Return a sole-session promotion to an idle uncapped upstream."""
        if not self.cfg.promote_sole_to_fast:
            return None
        if chosen.reason != "affinity" or not chosen.affinity:
            return None
        pref_up = self._upstream(chosen.upstream)
        if pref_up is None or pref_up.priority <= 0:
            return None
        if self.promoted_at.get(key, -1e18) + self.cfg.promote_cooldown_s > now:
            return None
        if not self.cfg.kv_port:
            return None
        if any(s.get("is_processing") for view in views for s in view.slots):
            return None
        reserved = _reserved_counts(self.affinity, now, self.cfg.session_ttl_s)
        src_dir = pref_up.slot_save_dir
        src_id = self.runtime_ids.get(pref_up.name)
        if not src_dir or not os.path.isdir(src_dir) or src_id is None:
            return None
        candidates: list[tuple[UpstreamView, list[dict]]] = []
        for view in views:
            if (
                view.name == pref_up.name
                or not view.up
                or view.priority >= pref_up.priority
            ):
                continue
            if reserved.get(view.name, 0) > 0:
                continue
            dst_up = self._upstream(view.name)
            if (
                dst_up is None
                or not dst_up.slot_save_dir
                or not os.path.isdir(dst_up.slot_save_dir)
            ):
                continue
            if self.runtime_ids.get(view.name) != src_id:
                continue
            if not view.slots or any(s.get("is_processing") for s in view.slots):
                continue
            free = [s for s in view.slots if not s.get("is_processing")]
            if free:
                candidates.append((view, free))
        if not candidates:
            return None
        candidates.sort(key=lambda vf: (vf[0].priority, vf[0].name))
        view, free = candidates[0]
        pick = min(
            free,
            key=lambda s: (
                int(s.get("n_prompt_tokens") or 0),
                float(self.slot_assigned.get((view.name, int(s.get("id", 0))), 0.0)),
                int(s.get("id", 0)),
            ),
        )
        slot = int(pick.get("id", 0))
        return Decision(
            view.name,
            slot,
            "free-fast",
            False,
            promoted=True,
            promotion_fallback=(pref_up.name, chosen.slot),
        )

    def rollback_promotion(
        self, key: str, decision: Decision, target_lease_token: Optional[str]
    ) -> Optional[tuple[UpstreamConfig, int, Optional[str]]]:
        """Return a failed promotion request to its original capped slot."""
        fallback = decision.promotion_fallback
        if fallback is None:
            return None
        fup = self._upstream(fallback[0])
        if fup is None:
            return None
        now = time.time()
        with self.lock:
            slots = self.slots.get(fup.name, [])
            slot_data = self._find_slot(slots, fallback[1])
            if slot_data is None or slot_data.get("is_processing"):
                return None
            if (fup.name, fallback[1]) in self.leases:
                return None
            if target_lease_token:
                key_tok = self._lease_tokens.pop(target_lease_token, None)
                if key_tok is not None:
                    old_lease = self.leases.get(key_tok)
                    if old_lease is not None and old_lease.token == target_lease_token:
                        self.leases.pop(key_tok, None)
            old_target = (decision.upstream, decision.slot)
            if self.slot_owner.get(old_target) == key:
                self.slot_owner.pop(old_target, None)
            self.affinity[key] = (fup.name, fallback[1], now)
            self.placements[key] = (fup.name, fallback[1], now)
            self.slot_owner[(fup.name, fallback[1])] = key
            self.slot_assigned[(fup.name, fallback[1])] = now
            lease = self._new_lease_locked(key, fup.name, fallback[1])
            self._save_affinity()
            return fup, fallback[1], lease

    # -- routing ---------------------------------------------------------

    def route_completion(
        self, key: str, est_tokens: int, explicit_global: Optional[int]
    ) -> Optional[
        tuple[
            UpstreamConfig,
            int,
            Decision,
            Optional[str],
            Optional[str],
            Optional[tuple[str, int]],
        ]
    ]:
        now = time.time()
        with self.lock:
            views = self._leased_views_locked()
            # lazily probe when everything looks down (fast recovery)
            if not any(v.up for v in views):
                pass
            chosen: Optional[Decision] = None

            if explicit_global is not None:
                merged = merge_slots(views)
                if 0 <= explicit_global < len(merged):
                    item = merged[explicit_global]
                    chosen = Decision(
                        str(item["upstream"]),
                        int(item["upstream_slot"]),
                        "explicit",
                        False,
                    )

            if chosen is None:
                chosen = choose_route(
                    key,
                    views,
                    self.affinity,
                    self.slot_assigned,
                    now,
                    est_tokens,
                    self.affinity_ttl_s,
                    self.cfg.spill_max_tokens,
                    float(self.cfg.session_ttl_s),
                    placements=self.placements,
                    prefer_decode_isolation=self.cfg.prefer_decode_isolation,
                )
                if chosen is not None and explicit_global is None:
                    # was this an affinity hit or a failover?
                    ent = self.affinity.get(key)
                    if (
                        ent is not None
                        and ent[0] != chosen.upstream
                        and chosen.affinity is False
                        and not (now - ent[2] > self.affinity_ttl_s)
                    ):
                        self.failovers += 1
                    promoted = self._promotion_target_locked(key, chosen, now, views)
                    if promoted is not None:
                        chosen = promoted
                        self.promotions += 1
                        self.promoted_at[key] = now

            # explicit id_slot from a client pins that slot only
            if chosen is None:
                return None

            collocated, other_free = classify_decode_collocation(views, chosen.upstream)
            if collocated:
                self.decode_collocated_routes += 1
                if chosen.reason == "affinity":
                    self.affinity_decode_collocations += 1
                if other_free:
                    self.decode_avoidable_routes += 1

            if chosen.reason == "affinity":
                self.affinity_hits += 1
            elif chosen.reason == "spill":
                self.spills += 1

            prev_placement = self.placements.get(key)
            kv_source: Optional[tuple[str, int]] = None
            if chosen.reason != "explicit" and prev_placement is not None:
                pu, ps, _ = prev_placement
                if (pu, ps) != (chosen.upstream, chosen.slot):
                    if self.slot_owner.get((pu, ps)) == key:
                        kv_source = (pu, ps)
            if prev_placement is not None:
                pu, ps, _ = prev_placement
                if (pu, ps) != (chosen.upstream, chosen.slot) and self.slot_owner.get(
                    (pu, ps)
                ) == key:
                    self.slot_owner.pop((pu, ps), None)

            if chosen.reason == "explicit":
                self.affinity[key] = (chosen.upstream, chosen.slot, now)
            elif chosen.overflow and chosen.preferred is not None:
                self.affinity[key] = (chosen.preferred[0], chosen.preferred[1], now)
            else:
                self.affinity[key] = (chosen.upstream, chosen.slot, now)
            self.placements[key] = (chosen.upstream, chosen.slot, now)
            self.slot_owner[(chosen.upstream, chosen.slot)] = key
            self.slot_assigned[(chosen.upstream, chosen.slot)] = now
            self.routed[(chosen.upstream, chosen.slot)] += 1
            lease_token: Optional[str] = None
            if explicit_global is not None:
                if (chosen.upstream, chosen.slot) not in self.leases:
                    lease_token = self._new_lease_locked(
                        key, chosen.upstream, chosen.slot
                    )
            else:
                lease_token = self._new_lease_locked(key, chosen.upstream, chosen.slot)
            source_lease_token: Optional[str] = None
            if kv_source is not None:
                if kv_source in self.leases:
                    kv_source = None
                else:
                    source_lease_token = self._new_lease_locked(
                        key, kv_source[0], kv_source[1], migration=True
                    )
            self._evict_sessions_locked(now)
            self._save_affinity()

            up = next(u for u in self.cfg.upstreams if u.name == chosen.upstream)
            return up, chosen.slot, chosen, lease_token, source_lease_token, kv_source

    def _evict_sessions_locked(self, now: float) -> None:
        ttl = self.affinity_ttl_s
        expired = [k for k, (_, _, last) in self.affinity.items() if now - last > ttl]
        for k in expired:
            self.affinity.pop(k, None)
            self.placements.pop(k, None)
        while len(self.affinity) > self.cfg.max_sessions:
            oldest = min(self.affinity.items(), key=lambda kv: kv[1][2])[0]
            self.affinity.pop(oldest, None)
            self.placements.pop(oldest, None)
        self.slot_owner = {
            sock: owner
            for sock, owner in self.slot_owner.items()
            if owner in self.affinity
        }

    def record_decision(
        self, d: Decision, key: str, est_tokens: int, kv_port: str = ""
    ) -> None:
        with self.lock:
            rec = {
                "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "session": key[:40],
                "upstream": d.upstream,
                "slot": d.slot,
                "reason": d.reason,
                "est_tokens": est_tokens,
                "overflow": bool(d.overflow),
                "kv_port": kv_port,
            }
            if d.preferred is not None:
                rec["preferred"] = [d.preferred[0], d.preferred[1]]
            if d.promoted:
                rec["promoted"] = True
            self.decisions.append(rec)
            if self.cfg.log_file:
                try:
                    with self._log_lock:
                        os.makedirs(
                            os.path.dirname(self.cfg.log_file) or ".", exist_ok=True
                        )
                        with open(self.cfg.log_file, "a", encoding="utf-8") as f:
                            f.write(json.dumps(rec) + "\n")
                except OSError:
                    pass

    def note_proxy(self, method: str, path: str, upstream: str, body_len: int) -> None:
        """Record a non-completion proxied request (diagnostics, bounded)."""
        rec = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "method": method,
            "path": path,
            "upstream": upstream,
            "body_len": body_len,
        }
        with self.lock:
            self.proxy_recent.append(rec)

    def preview_route(
        self, key: Optional[str], est_tokens: int, explicit_global: Optional[int]
    ) -> dict[str, Any]:
        """Read-only local-capacity/affinity preview for overflow routing."""
        now = time.time()
        with self.lock:
            views = self._leased_views_locked()
            all_slots = sum(len(v.slots) for v in views)
            healthy = [v for v in views if v.up]
            free_slots = sum(
                1 for v in healthy for s in v.slots if not s.get("is_processing")
            )
            busy_slots = sum(
                1 for v in healthy for s in v.slots if s.get("is_processing")
            )
            local_down = not healthy
            affinity = False
            if key:
                ent = self.affinity.get(key)
                affinity = ent is not None and (now - ent[2]) <= self.affinity_ttl_s
            session_ref = (
                hashlib.sha256((key or "").encode("utf-8")).hexdigest()[:16]
                if key
                else ""
            )
            if local_down:
                route, reason = "overflow", "local_down"
            elif explicit_global is not None:
                route, reason = "local", "explicit"
            elif free_slots > 0:
                route, reason = "local", "free_slot"
            elif affinity:
                route, reason = "local", "affinity"
            else:
                route, reason = "overflow", "all_slots_busy"
            return {
                "route": route,
                "reason": reason,
                "affinity": affinity,
                "free_slots": free_slots,
                "busy_slots": busy_slots,
                "total_slots": all_slots,
                "local_down": local_down,
                "session_ref": session_ref,
                "est_tokens": est_tokens,
            }

    def status(self) -> dict:
        now = time.time()
        with self.lock:
            reserved = _reserved_counts(
                self.affinity, now, float(self.cfg.session_ttl_s)
            )
            return {
                "upstreams": [
                    {
                        "name": u.name,
                        "url": u.url,
                        "priority": u.priority,
                        "up": self.up[u.name],
                        "last_ok_age_s": (now - self.last_ok[u.name])
                        if self.last_ok[u.name]
                        else None,
                        "reserved": reserved.get(u.name, 0),
                        "slots": self.slots[u.name],
                    }
                    for u in self.cfg.sorted_upstreams()
                ],
                "sessions": {
                    "count": len(self.affinity),
                    "ttl_s": self.cfg.session_ttl_s,
                    "affinity_ttl_s": self.affinity_ttl_s,
                    "affinity_state_file": self.cfg.affinity_state_file,
                    "max": self.cfg.max_sessions,
                    "placements": len(self.placements),
                    "leases": len(self.leases),
                },
                "counters": {
                    "routed": {f"{u}:{s}": n for (u, s), n in self.routed.items()},
                    "affinity_hits": self.affinity_hits,
                    "spills": self.spills,
                    "failovers": self.failovers,
                    "promotions": self.promotions,
                    "decode_collocated_routes": self.decode_collocated_routes,
                    "decode_avoidable_routes": self.decode_avoidable_routes,
                    "affinity_decode_collocations": self.affinity_decode_collocations,
                    "kv_ports": dict(self.kv_ports),
                },
                "recent": list(self.decisions),
                "proxy_recent": list(self.proxy_recent),
            }

    def router_metrics_text(self) -> str:
        with self.lock:
            lines = [
                "# HELP vitriol_router_upstream_up 1 when the upstream answered its last probe",
                "# TYPE vitriol_router_upstream_up gauge",
            ]
            for u in self.cfg.sorted_upstreams():
                lines.append(
                    f'vitriol_router_upstream_up{{name="{u.name}"}} {1 if self.up[u.name] else 0}'
                )
            lines.append("# TYPE vitriol_router_requests_routed_total counter")
            for (uname, slot), n in sorted(self.routed.items()):
                lines.append(
                    f'vitriol_router_requests_routed_total{{upstream="{uname}",slot="{slot}"}} {n}'
                )
            lines.append("# TYPE vitriol_router_affinity_hits_total counter")
            lines.append(f"vitriol_router_affinity_hits_total {self.affinity_hits}")
            lines.append("# TYPE vitriol_router_spills_total counter")
            lines.append(f"vitriol_router_spills_total {self.spills}")
            lines.append("# TYPE vitriol_router_failovers_total counter")
            lines.append(f"vitriol_router_failovers_total {self.failovers}")
            lines.append("# TYPE vitriol_router_promotions_total counter")
            lines.append(f"vitriol_router_promotions_total {self.promotions}")
            lines.append("# TYPE vitriol_router_decode_collocated_routes_total counter")
            lines.append(
                f"vitriol_router_decode_collocated_routes_total {self.decode_collocated_routes}"
            )
            lines.append("# TYPE vitriol_router_decode_avoidable_routes_total counter")
            lines.append(
                f"vitriol_router_decode_avoidable_routes_total {self.decode_avoidable_routes}"
            )
            lines.append(
                "# TYPE vitriol_router_affinity_decode_collocations_total counter"
            )
            lines.append(
                f"vitriol_router_affinity_decode_collocations_total {self.affinity_decode_collocations}"
            )
            lines.append("# TYPE vitriol_router_kv_ports_total counter")
            for bucket in ("ok", "skip", "fallback"):
                lines.append(
                    f'vitriol_router_kv_ports_total{{result="{bucket}"}} {self.kv_ports.get(bucket, 0)}'
                )
            lines.append("# TYPE vitriol_router_placements gauge")
            lines.append(f"vitriol_router_placements {len(self.placements)}")
        return "\n".join(lines) + "\n"

    # -- aggregation -----------------------------------------------------

    def merged_slots(self) -> list[dict]:
        return merge_slots(self.views())

    def first_upstream(self) -> Optional[UpstreamConfig]:
        with self.lock:
            for u in self.cfg.sorted_upstreams():
                if self.up[u.name]:
                    return u
        return None

    def refresh_if_all_down(self) -> None:
        with self.lock:
            any_up = any(self.up.values())
        if not any_up:
            self.probe_once()


# ---------------------------------------------------------------------------
# HTTP server
# ---------------------------------------------------------------------------


class RouterHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "vitriol-router/1"
    sys_version = ""

    # server.router_state is set by RouterHTTPServer
    @property
    def state(self) -> RouterState:
        return self.server.router_state  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: ARG002
        pass

    # -- small writers ----------------------------------------------------

    def _send_bytes(self, status: int, ctype: str, body: bytes) -> None:
        self.send_response_only(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
        self.close_connection = True

    def _send_json(self, status: int, obj: Any) -> None:
        self._send_bytes(
            status,
            "application/json",
            json.dumps(obj, ensure_ascii=False).encode("utf-8"),
        )

    def _send_error_json(self, status: int, message: str) -> None:
        self._send_json(status, {"error": {"message": message, "type": "router_error"}})

    def _read_body(self) -> bytes:
        # 2026-12-24: clients (e.g. the Civilis gateway / reqwest) may send
        # request bodies with Transfer-Encoding: chunked (no Content-Length);
        # an empty read here would forward an empty body upstream.
        te = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in te:
            chunks: list[bytes] = []
            while True:
                line = self.rfile.readline(65536)
                if not line:
                    break
                try:
                    size = int(line.split(b";", 1)[0].strip(), 16)
                except ValueError:
                    break
                if size == 0:
                    while True:
                        trailer = self.rfile.readline(65536)
                        if trailer in (b"\r\n", b"\n", b""):
                            break
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.read(2)  # CRLF after each chunk
            return b"".join(chunks)
        length = self.headers.get("Content-Length")
        if not length:
            return b""
        try:
            n = int(length)
        except ValueError:
            return b""
        if n <= 0:
            return b""
        return self.rfile.read(n)

    # -- dispatch ----------------------------------------------------------

    def do_GET(self) -> None:
        self._handle("GET")

    def do_HEAD(self) -> None:
        self._handle("GET")

    def do_POST(self) -> None:
        self._handle("POST")

    def do_OPTIONS(self) -> None:
        self._handle("OPTIONS")

    def do_DELETE(self) -> None:
        self._handle("DELETE")

    def _handle(self, method: str) -> None:
        split = urllib.parse.urlsplit(self.path)
        path = split.path
        query = split.query
        body = self._read_body() if method in ("POST", "PUT", "PATCH") else b""

        try:
            if method == "GET" and path == "/health":
                self._health()
                return
            if method == "GET" and path == "/slots":
                self._send_json(200, self.state.merged_slots())
                return
            if method == "GET" and path.startswith("/slots/"):
                self._slot_get(path)
                return
            if method == "POST" and path.startswith("/slots/"):
                self._slot_action(path, query, body)
                return
            if method == "GET" and path == "/metrics":
                self._metrics()
                return
            if method == "GET" and path == "/metrics/per-upstream":
                self._per_upstream_metrics()
                return
            if method == "GET" and path == "/router/status":
                self._send_json(200, self.state.status())
                return
            if method == "POST" and path == "/route/preview":
                self._preview(body)
                return
            if method == "GET" and path in ("/props", "/v1/models"):
                up = self.state.first_upstream()
                if up is None:
                    self.state.refresh_if_all_down()
                    up = self.state.first_upstream()
                if up is None:
                    self._send_error_json(503, "no upstream available")
                    return
                self._proxy(up, method, self.path, body)
                return
            if method == "POST" and path in COMPLETION_PATHS:
                self._completion(path, query, body)
                return
            # everything else: first healthy upstream, unchanged
            up = self.state.first_upstream()
            if up is None:
                self.state.refresh_if_all_down()
                up = self.state.first_upstream()
            if up is None:
                self._send_error_json(502, "no upstream available")
                return
            self.state.note_proxy(method, path, up.name, len(body))
            self._proxy(up, method, self.path, body)
        except Exception as exc:  # fail closed with a visible error, never hang
            try:
                self._send_error_json(500, f"router error: {exc}")
            except Exception:
                pass

    # -- local endpoints ---------------------------------------------------

    def _health(self) -> None:
        views = self.state.views()
        if any(v.up for v in views):
            self._send_json(200, {"status": "ok"})
        else:
            self._send_error_json(503, "no upstream available")

    def _slot_get(self, path: str) -> None:
        try:
            gid = int(path.rsplit("/", 1)[1])
        except ValueError:
            self._send_error_json(404, "unknown slot")
            return
        merged = self.state.merged_slots()
        for item in merged:
            if item.get("id") == gid:
                self._send_json(200, item)
                return
        self._send_error_json(404, "unknown slot")

    def _slot_action(self, path: str, query: str, body: bytes) -> None:
        try:
            gid = int(path.rsplit("/", 1)[1])
        except ValueError:
            self._send_error_json(404, "unknown slot")
            return
        merged = self.state.merged_slots()
        item = next((m for m in merged if m.get("id") == gid), None)
        if item is None:
            self._send_error_json(404, "unknown slot")
            return
        up = next(
            (u for u in self.state.cfg.upstreams if u.name == item["upstream"]), None
        )
        if up is None:
            self._send_error_json(404, "unknown upstream")
            return
        target = f"/slots/{item['upstream_slot']}" + (f"?{query}" if query else "")
        self._proxy(up, self.command, target, body)

    def _scrape_upstream_metrics(self) -> list[tuple[str, str]]:
        """Fetch raw /metrics text from each healthy upstream."""
        scrapes: list[tuple[str, str]] = []
        for up in self.state.cfg.sorted_upstreams():
            if not self.state.up.get(up.name):
                continue
            try:
                conn = http.client.HTTPConnection(up.host, up.port, timeout=2.0)
                conn.request("GET", "/metrics", headers={"Accept-Encoding": "identity"})
                resp = conn.getresponse()
                data = resp.read()
                conn.close()
                if resp.status == 200:
                    scrapes.append((up.name, data.decode("utf-8", "replace")))
            except Exception:
                continue
        return scrapes

    def _metrics(self) -> None:
        scrapes = self._scrape_upstream_metrics()
        merged = merge_metrics([text for _, text in scrapes])
        merged += self.state.router_metrics_text()
        self._send_bytes(200, "text/plain; version=0.0.4", merged.encode("utf-8"))

    def _per_upstream_metrics(self) -> None:
        scrapes = self._scrape_upstream_metrics()
        merged = merge_metrics_per_upstream(scrapes)
        merged += self.state.router_metrics_text()
        self._send_bytes(200, "text/plain; version=0.0.4", merged.encode("utf-8"))

    # -- completion routing ------------------------------------------------

    def _preview(self, body: bytes) -> None:
        """Return local routing metadata without mutating state or forwarding."""
        try:
            obj = json.loads(body.decode("utf-8")) if body else {}
        except (ValueError, UnicodeDecodeError):
            self._send_error_json(400, "invalid JSON body")
            return
        if not isinstance(obj, dict):
            self._send_error_json(400, "JSON body must be an object")
            return
        key = session_key(self.headers.get, obj)
        est = estimate_tokens(obj)
        explicit: Optional[int] = None
        raw_explicit = obj.get("id_slot")
        if isinstance(raw_explicit, int) and raw_explicit >= 0:
            explicit = raw_explicit
        self._send_json(200, self.state.preview_route(key, est, explicit))

    def _completion(self, path: str, query: str, body: bytes) -> None:
        try:
            obj = json.loads(body.decode("utf-8")) if body else {}
        except (ValueError, UnicodeDecodeError):
            self._send_error_json(400, "invalid JSON body")
            return
        if not isinstance(obj, dict):
            self._send_error_json(400, "JSON body must be an object")
            return

        key = session_key(self.headers.get, obj)
        est = estimate_tokens(obj)

        explicit: Optional[int] = None
        raw_explicit = obj.get("id_slot")
        if isinstance(raw_explicit, int) and raw_explicit >= 0:
            explicit = raw_explicit

        route = self.state.route_completion(key, est, explicit)
        if route is None:
            self.state.refresh_if_all_down()
            route = self.state.route_completion(key, est, explicit)
        if route is None:
            self._send_error_json(502, "no upstream available")
            return
        up, slot, decision, lease_token, source_lease_token, kv_source = route
        kv_status = "skip:none"
        try:
            if (
                decision.reason != "explicit"
                and kv_source is not None
                and obj.get("cache_prompt") is not False
            ):
                kv_status = self.state.try_kv_port(
                    key, decision, source_lease_token, kv_source
                )
                source_lease_token = None
            elif source_lease_token is not None:
                self.state.release_lease(source_lease_token)
                source_lease_token = None
            if decision.promoted and kv_status != "ok":
                fallback = self.state.rollback_promotion(key, decision, lease_token)
                if fallback is not None:
                    up, slot, lease_token = fallback
                    decision.upstream = up.name
                    decision.slot = slot
                    decision.reason = "affinity"
                    decision.affinity = True
                    decision.promoted = False
                    decision.promotion_fallback = None
                    kv_status = f"{kv_status};rolled_back"
            decision.kv_port = kv_status
            self.state.record_decision(decision, key, est, kv_status)
            obj["id_slot"] = slot
            new_body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            target = path + (f"?{query}" if query else "")
            self._proxy(up, "POST", target, new_body)
        finally:
            self.state.release_lease(source_lease_token)
            self.state.release_lease(lease_token)

    # -- raw streaming proxy ----------------------------------------------

    def _proxy(self, up: UpstreamConfig, method: str, target: str, body: bytes) -> None:
        hop = {
            "connection",
            "keep-alive",
            "proxy-authenticate",
            "proxy-authorization",
            "te",
            "trailer",
            "transfer-encoding",
            "upgrade",
            "content-length",
            "host",
            "accept-encoding",
        }
        headers: dict[str, str] = {}
        for k, v in self.headers.items():
            if k.lower() in hop:
                continue
            headers[k] = v
        headers["Accept-Encoding"] = "identity"
        if body or method in ("POST", "PUT", "PATCH"):
            headers["Content-Length"] = str(len(body))

        conn = http.client.HTTPConnection(up.host, up.port, timeout=3.0)
        try:
            conn.connect()
            if conn.sock is not None:
                # The 3 s budget is for connect only: prompt prefills take
                # seconds and a cold decode can pause between tokens.
                conn.sock.settimeout(600.0)
            conn.request(method, target, body=body or None, headers=headers)
            resp = conn.getresponse()
        except Exception as exc:
            conn.close()
            # upstream just died: mark down and try the next healthy one once
            with self.state.lock:
                self.state.up[up.name] = False
            self._send_error_json(502, f"upstream {up.name} failed: {exc}")
            return

        try:
            self.send_response_only(resp.status, resp.reason)
            skip = {
                "connection",
                "keep-alive",
                "proxy-authenticate",
                "proxy-authorization",
                "te",
                "trailer",
                "transfer-encoding",
                "upgrade",
                "content-length",
            }
            for k, v in resp.getheaders():
                if k.lower() in skip:
                    continue
                self.send_header(k, v)
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            if method == "HEAD":
                return
            while True:
                try:
                    chunk = (
                        resp.read1(65536)
                        if hasattr(resp, "read1")
                        else resp.read(65536)
                    )
                except Exception as exc:
                    self.log_message("upstream stream error: %s", exc)
                    break
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    # client went away: abort upstream so the engine cancels
                    break
        finally:
            try:
                conn.close()
            except Exception:
                pass


class RouterHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, cfg: RouterConfig, state: RouterState):
        self.router_state = state
        self.router_cfg = cfg
        super().__init__((cfg.host, cfg.port), RouterHandler)


def make_server(cfg: RouterConfig, start_probe: bool = True) -> RouterHTTPServer:
    state = RouterState(cfg)
    state.probe_once()
    if start_probe:
        state.start_probe()
    return RouterHTTPServer(cfg, state)


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="VITRIOL 4-slot front-door router")
    ap.add_argument("--config", default=os.path.expanduser("~/.vitriol/router.toml"))
    ap.add_argument("--port", type=int, default=None)
    args = ap.parse_args(argv)

    cfg = load_config(args.config, args.port)
    server = make_server(cfg)
    stop = threading.Event()

    def on_sig(_signum, _frame):
        stop.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, on_sig)
    signal.signal(signal.SIGINT, on_sig)

    print(
        f"vitriol-router listening on http://{cfg.host}:{server.server_address[1]} -> "
        + ", ".join(
            f"{u.name} {u.url} (p{u.priority})" for u in cfg.sorted_upstreams()
        ),
        flush=True,
    )
    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        server.server_close()
        server.router_state.stop_probe()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
