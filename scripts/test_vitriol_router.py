#!/usr/bin/env python3
"""Tests for scripts/vitriol-router.py (run: python3 -m unittest scripts/test_vitriol_router.py -v)."""

import importlib.util
import json
import os
import pathlib
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_MOD_PATH = pathlib.Path(__file__).with_name("vitriol-router.py")
_spec = importlib.util.spec_from_file_location("vitriol_router", _MOD_PATH)
vr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(vr)


# ---------------------------------------------------------------------------
# fake upstream engine
# ---------------------------------------------------------------------------

FAKE_METRICS_TEMPLATE = """\
# HELP llamacpp:prompt_tokens_total Number of prompt tokens processed, excluding cached tokens
# TYPE llamacpp:prompt_tokens_total counter
llamacpp:prompt_tokens_total {pp}
# TYPE llamacpp:prompt_tokens_cached_total counter
llamacpp:prompt_tokens_cached_total 5
# TYPE llamacpp:prompt_seconds_total counter
llamacpp:prompt_seconds_total {ps}
# TYPE llamacpp:tokens_predicted_total counter
llamacpp:tokens_predicted_total {tp}
# TYPE llamacpp:tokens_predicted_seconds_total counter
llamacpp:tokens_predicted_seconds_total {ts}
# TYPE llamacpp:prompt_tokens_seconds gauge
llamacpp:prompt_tokens_seconds {pp}
# TYPE llamacpp:predicted_tokens_seconds gauge
llamacpp:predicted_tokens_seconds {tp}
# TYPE llamacpp:requests_processing gauge
llamacpp:requests_processing {rp}
# TYPE llamacpp:requests_deferred gauge
llamacpp:requests_deferred 0
# TYPE llamacpp:n_busy_slots_per_decode gauge
llamacpp:n_busy_slots_per_decode {busy}
# TYPE llamacpp:kv_ejected_total gauge
llamacpp:kv_ejected_total 2
# TYPE llamacpp:ttft_seconds_sum gauge
llamacpp:ttft_seconds_sum 1.5
# TYPE llamacpp:ttft_seconds_count gauge
llamacpp:ttft_seconds_count 3
# TYPE llamacpp:spec_decode_num_draft_tokens_total counter
llamacpp:spec_decode_num_draft_tokens_total 0
# TYPE llamacpp:spec_decode_num_accepted_tokens_total counter
llamacpp:spec_decode_num_accepted_tokens_total 0
# TYPE llamacpp:spec_decode_num_drafts_total counter
llamacpp:spec_decode_num_drafts_total 0
# TYPE vitriol:prompt_tokens_total counter
vitriol:prompt_tokens_total {pp}
# TYPE vitriol:predicted_tokens_seconds gauge
vitriol:predicted_tokens_seconds {tp}
"""


class FakeEngine(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, name: str):
        self.name = name
        self.slots = [
            {"id": 0, "n_ctx": 184320, "is_processing": False, "n_prompt_tokens": 0},
            {"id": 1, "n_ctx": 184320, "is_processing": False, "n_prompt_tokens": 0},
        ]
        self.requests = []  # (method, path, body_json_or_none)
        self.alive = True  # False -> /slots 500 (probe marks downstream)
        self.delay = 0.0  # simulate slow prompt prefill before responding
        self.pp = 100.0
        self.ps = 1.0
        self.tp = 200.0
        self.ts = 4.0
        self.rp = 0
        self.slot_save_dir = ""
        self.fail_save = False
        self.fail_restore = False
        self.has_ring = False
        self.saved = []
        self.restored = []
        self.runtime = {
            "schema": 1,
            "ok": True,
            "model": {
                "file": "fake-model.gguf",
                "desc": "inkling2 ?B F16",
                "size_bytes": 123456789,
                "n_params": 1000,
            },
            "runtime": {
                "cache_type_k": "q4_0",
                "cache_type_v": "q4_0",
                "flash_attn": True,
                "slot_window": 184320,
            },
        }
        super().__init__(("127.0.0.1", 0), FakeHandler)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}"

    def metrics_text(self) -> str:
        return FAKE_METRICS_TEMPLATE.format(
            pp=self.pp,
            ps=self.ps,
            tp=self.tp,
            ts=self.ts,
            rp=self.rp,
            busy=sum(1 for s in self.slots if s["is_processing"]) or 1,
        )

    def start(self):
        threading.Thread(target=self.serve_forever, daemon=True).start()
        return self


class FakeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def eng(self) -> FakeEngine:
        return self.server

    def log_message(self, *a):
        pass

    def _json(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def _read_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b""
        try:
            return json.loads(raw) if raw else None
        except ValueError:
            return None

    def do_GET(self):
        if self.path == "/slots":
            if not self.eng.alive:
                self._json(500, {"error": "down"})
                return
            self._json(200, self.eng.slots)
        elif self.path == "/health":
            self._json(200, {"status": "ok"})
        elif self.path == "/metrics":
            body = self.eng.metrics_text().encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True
        elif self.path == "/runtime":
            self._json(200, self.eng.runtime)
        elif self.path == "/props":
            self._json(200, {"model_path": f"/fake/{self.eng.name}"})
        elif self.path == "/v1/models":
            self._json(200, {"object": "list", "data": [{"id": "Lapis Occultus"}]})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.eng.delay:
            time.sleep(self.eng.delay)
        body = self._read_json()
        self.eng.requests.append((self.path, body))
        if self.path.startswith("/v1/chat/completions") or self.path.startswith(
            "/completion"
        ):
            if isinstance(body, dict) and body.get("stream"):
                # SSE stream: 3 events, flushed, then close
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()
                for i in range(3):
                    self.wfile.write(f"data: chunk{i}\n\n".encode())
                    self.wfile.flush()
                    time.sleep(0.01)
                self.close_connection = True
                return
            self._json(
                200,
                {
                    "id": "cmpl-1",
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": f"ok from {self.eng.name}",
                            }
                        }
                    ],
                    "echo_id_slot": (body or {}).get("id_slot"),
                    "echo_model": (body or {}).get("model"),
                },
            )
        elif self.path.startswith("/slots/"):
            self._fake_slot_action(body)
        else:
            self._json(200, {"ok": True})

    def _fake_slot_action(self, body):
        parsed = urllib.parse.urlsplit(self.path)
        parts = parsed.path.strip("/").split("/")
        try:
            slot = int(parts[1])
        except (IndexError, ValueError):
            self._json(404, {"error": "slot"})
            return
        action = urllib.parse.parse_qs(parsed.query).get("action", [""])[0]
        filename = (body or {}).get("filename", "") if isinstance(body, dict) else ""
        slot_data = next(
            (s for s in self.eng.slots if int(s.get("id", 0)) == slot), None
        )
        if action == "save":
            if self.eng.fail_save or not self.eng.slot_save_dir or not filename:
                self._json(500, {"error": "save failed"})
                return
            os.makedirs(self.eng.slot_save_dir, exist_ok=True)
            raw = f"{self.eng.name}:{slot}:{self.eng.rp}:{time.time_ns()}".encode()
            path = os.path.join(self.eng.slot_save_dir, filename)
            with open(path, "wb") as f:
                f.write(raw)
            if self.eng.has_ring:
                with open(path + ".ckptring", "wb") as f:
                    f.write(b"ring:" + raw)
            self.eng.saved.append((slot, filename, len(raw)))
            self._json(
                200,
                {
                    "id_slot": slot,
                    "filename": filename,
                    "is_save": True,
                    "n_saved": int((slot_data or {}).get("n_prompt_tokens") or 1),
                    "n_written": len(raw),
                    "timings": {"save_ms": 1.0},
                },
            )
            return
        if action == "restore":
            if self.eng.fail_restore or not self.eng.slot_save_dir or not filename:
                self._json(500, {"error": "restore failed"})
                return
            path = os.path.join(self.eng.slot_save_dir, filename)
            if not os.path.isfile(path):
                self._json(400, {"error": "missing file"})
                return
            raw = pathlib.Path(path).read_bytes()
            self.eng.restored.append((slot, filename, len(raw)))
            self._json(
                200,
                {
                    "id_slot": slot,
                    "filename": filename,
                    "is_save": False,
                    "n_restored": 1000,
                    "n_read": len(raw),
                    "timings": {"restore_ms": 1.0},
                },
            )
            return
        self._json(200, {"id_slot": self.path, "body": body})


# ---------------------------------------------------------------------------
# router test harness
# ---------------------------------------------------------------------------


def make_router(engines, priorities=None, **cfg_kw):
    ups = []
    for i, eng in enumerate(engines):
        prio = priorities[i] if priorities else i
        ups.append(
            vr.UpstreamConfig(
                name=eng.name,
                url=eng.url,
                priority=prio,
                slot_save_dir=getattr(eng, "slot_save_dir", ""),
            )
        )
    cfg = vr.RouterConfig(
        host="127.0.0.1", port=0, probe_ms=60000, upstreams=ups, **cfg_kw
    )
    server = vr.make_server(cfg, start_probe=False)
    server.router_state.probe_once()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    return server, base


def http_get(url, timeout=5):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return r.status, r.read()


def http_post(url, obj, headers=None, timeout=10):
    data = json.dumps(obj).encode() if obj is not None else b""
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={"Content-Type": "application/json", **(headers or {})},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def chat_req(text="hi", stream=False, **extra):
    body = {
        "model": "Lapis Occultus",
        "messages": [
            {"role": "system", "content": "sys"},
            {"role": "user", "content": text},
        ],
        "stream": stream,
    }
    body.update(extra)
    return body


class PurePolicyTests(unittest.TestCase):
    def test_prefix_hash_stable_when_growing(self):
        a = chat_req("first")
        b = {
            "messages": a["messages"]
            + [
                {"role": "assistant", "content": "ans"},
                {"role": "user", "content": "second"},
            ]
        }
        c = chat_req("different first")
        self.assertEqual(vr.prefix_session_key(a), vr.prefix_session_key(b))
        self.assertNotEqual(vr.prefix_session_key(a), vr.prefix_session_key(c))

    def test_responses_and_prompt_prefixes(self):
        r1 = {"instructions": "sys", "input": "hello there"}
        r2 = {
            "instructions": "sys",
            "input": [
                {"role": "user", "content": "hello there"},
                {"role": "assistant", "content": "x"},
            ],
        }
        # same prefix bytes? instructions + input differ (string vs array) -> may differ; key must at least be stable
        self.assertEqual(vr.prefix_session_key(r1), vr.prefix_session_key(dict(r1)))
        self.assertIsNotNone(vr.prefix_session_key({"prompt": "abc"}))
        self.assertIsNone(vr.prefix_session_key({"messages": []}))
        self.assertEqual(vr.prompt_prefix_payload({"prompt": "abc"}), {"prompt": "abc"})

    def test_header_key_precedence(self):
        def g(vals):
            return lambda k: vals.get(k)

        self.assertEqual(
            vr.session_key(g({"x-session-id": "S1"}), chat_req()), "hdr:S1"
        )
        self.assertEqual(
            vr.session_key(g({"x-codex-session-id": "C1", "x-session-id": "S1"}), {}),
            "hdr:S1",
        )
        self.assertEqual(
            vr.session_key(g({"x-codex-session-id": "C1"}), chat_req("x")), "hdr:C1"
        )
        k = vr.session_key(g({}), chat_req("hello"))
        self.assertTrue(k.startswith("pfx:"))
        self.assertEqual(k, vr.session_key(g({}), chat_req("hello")))

    def test_body_session_key(self):
        # Codex puts the thread id in prompt_cache_key / client_metadata.
        codex = {"instructions": "same", "input": "hi", "prompt_cache_key": "t-1"}
        other = {"instructions": "same", "input": "hi", "prompt_cache_key": "t-2"}
        g = lambda k: None
        self.assertEqual(vr.session_key(g, codex), "pck:t-1")
        self.assertNotEqual(vr.session_key(g, codex), vr.session_key(g, other))
        self.assertEqual(
            vr.session_key(g, {"input": "x", "client_metadata": {"session_id": "s-9"}}),
            "meta:s-9",
        )
        # header still wins over any body hint
        self.assertEqual(
            vr.session_key(lambda k: "H1" if k == "x-session-id" else None, codex),
            "hdr:H1",
        )

    def test_estimate_tokens(self):
        big = chat_req("x" * 4000)
        self.assertGreaterEqual(vr.estimate_tokens(big), 900)
        self.assertLess(vr.estimate_tokens(chat_req("hi")), 10)
        self.assertEqual(vr.estimate_tokens({}), 0)
        self.assertEqual(
            vr.estimate_tokens({"input": "y" * 400}),
            vr.estimate_tokens({"input": "y" * 400}),
        )

    def test_estimate_tokens_tool_schemas(self):
        base = vr.estimate_tokens({"input": "x" * 400})
        apps = {
            "input": "x" * 400,
            "tools": [
                {
                    "type": "namespace",
                    "name": "mcp__codex_apps__huge",
                    "tools": [
                        {"type": "function", "name": "f", "description": "d" * 4000}
                    ],
                }
            ],
        }
        self.assertEqual(
            base, vr.estimate_tokens(apps), "codex-apps namespace is ignored"
        )
        flat = {
            "input": "x" * 400,
            "tools": [{"type": "function", "name": "exec", "description": "d" * 4000}],
        }
        self.assertGreater(vr.estimate_tokens(flat), base + 800)
        small_ns = {
            "input": "x" * 400,
            "tools": [
                {
                    "type": "namespace",
                    "name": "mcp__caduceus_dispatch",
                    "tools": [
                        {
                            "type": "function",
                            "name": "dispatch",
                            "description": "d" * 4000,
                        }
                    ],
                }
            ],
        }
        self.assertGreater(vr.estimate_tokens(small_ns), base + 800)
        over_budget = {
            "input": "x" * 400,
            "tools": [
                {
                    "type": "namespace",
                    "name": "big_ns",
                    "tools": [
                        {"type": "function", "name": "f", "description": "d" * 40000}
                    ],
                }
            ],
        }
        self.assertEqual(
            base, vr.estimate_tokens(over_budget), "over-budget namespace is ignored"
        )

    def test_spill_gate_uses_tool_estimate(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 5000},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 100},
            ]
        )
        body = {
            "input": "x" * 400,
            "tools": [{"type": "function", "name": "exec", "description": "d" * 40000}],
        }
        est = vr.estimate_tokens(body)
        self.assertGreater(est, 10000)
        d = vr.choose_route("s1", views, {}, {}, 0, est, 60, 10000)
        self.assertEqual((d.upstream, d.slot, d.reason), ("gpu0", 0, "spill"))

    def _views(self, fast_slots=None, slow_slots=None, fast_up=True, slow_up=True):
        return [
            vr.UpstreamView(
                "gpu1",
                0,
                fast_up,
                fast_slots
                if fast_slots is not None
                else [
                    {"id": 0, "is_processing": False, "n_prompt_tokens": 10},
                    {"id": 1, "is_processing": False, "n_prompt_tokens": 20},
                ],
            ),
            vr.UpstreamView(
                "gpu0",
                1,
                slow_up,
                slow_slots
                if slow_slots is not None
                else [
                    {"id": 0, "is_processing": False, "n_prompt_tokens": 0},
                    {"id": 1, "is_processing": False, "n_prompt_tokens": 0},
                ],
            ),
        ]

    def test_priority_prefers_fast(self):
        views = self._views()
        d = vr.choose_route("s1", views, {}, {}, 0, 1000, 60, 10000)
        self.assertEqual((d.upstream, d.slot, d.reason), ("gpu1", 0, "free-fast"))

    def test_new_sessions_spread_across_cards_round_robin(self):
        views = self._views()
        aff = {}
        assigned = {}
        picked = []
        for i in range(4):
            now = 100.0 + i
            d = vr.choose_route(
                f"spread-{i}", views, aff, assigned, now, 100, 60, 10000
            )
            picked.append(d.upstream)
            aff[f"spread-{i}"] = (d.upstream, d.slot, now)
            assigned[(d.upstream, d.slot)] = now
            # mirror a real prompt growing in the chosen slot (cheapest-eviction
            # will then prefer the untouched slot on that card)
            view = next(v for v in views if v.name == d.upstream)
            slot = next(s for s in view.slots if int(s.get("id", 0)) == d.slot)
            slot["n_prompt_tokens"] = 500
        self.assertEqual(picked, ["gpu1", "gpu0", "gpu1", "gpu0"])
        slots = {(name, slot) for name, slot, _ in aff.values()}
        self.assertEqual(len(slots), 4)

    def test_affinity_still_beats_spread(self):
        views = self._views()
        aff = {"s1": ("gpu1", 1, 10.0)}
        d = vr.choose_route("s1", views, aff, {}, 20.0, 100, 60, 10000)
        self.assertEqual(
            (d.upstream, d.slot, d.reason, d.affinity), ("gpu1", 1, "affinity", True)
        )

    def test_free_slot_picks_cheapest_eviction(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": False, "n_prompt_tokens": 5000},
                {"id": 1, "is_processing": False, "n_prompt_tokens": 100},
            ]
        )
        d = vr.choose_route("s1", views, {}, {}, 0, 1000, 60, 10000)
        self.assertEqual(d.slot, 1)

    def test_spill_only_when_fast_full(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 5000},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 100},
            ]
        )
        d = vr.choose_route("s1", views, {}, {}, 0, 1000, 60, 10000)
        self.assertEqual((d.upstream, d.slot, d.reason), ("gpu0", 0, "spill"))

    def test_no_spill_of_large_prompt_when_fast_idle(self):
        views = self._views()
        d = vr.choose_route("s1", views, {}, {}, 0, 50000, 60, 10000)
        self.assertEqual((d.upstream, d.slot, d.reason), ("gpu1", 0, "free-fast"))

    def test_large_prompt_spills_when_fast_busy(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 5000},
                {"id": 1, "is_processing": False, "n_prompt_tokens": 100},
            ]
        )
        aff = {"other": ("gpu1", 0, 0.0)}
        d = vr.choose_route("s1", views, aff, {}, 10.0, 50000, 60, 10000)
        self.assertEqual((d.upstream, d.slot, d.reason), ("gpu0", 0, "spill"))

    def test_large_prompt_spills_when_fast_full(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 5000},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 100},
            ]
        )
        d = vr.choose_route("s1", views, {}, {}, 0, 50000, 60, 10000)
        self.assertEqual((d.upstream, d.slot, d.reason), ("gpu0", 0, "spill"))

    def test_large_prompt_queues_when_both_busy(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 5000},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 100},
            ],
            slow_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 0},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 0},
            ],
        )
        d = vr.choose_route("s1", views, {}, {}, 0, 50000, 60, 10000)
        self.assertEqual((d.upstream, d.slot, d.reason), ("gpu1", 0, "queue"))

    def test_decode_aware_placement_avoids_decoding_card(self):
        views = self._views(
            fast_slots=[
                {
                    "id": 0,
                    "is_processing": True,
                    "n_prompt_tokens": 50000,
                    "next_token": [{"n_decoded": 42, "has_next_token": True}],
                    "decode_tps": 14.0,
                },
                {"id": 1, "is_processing": False, "n_prompt_tokens": 10},
            ]
        )
        d_on = vr.choose_route(
            "new", views, {}, {}, 0, 100, 60, 10000, prefer_decode_isolation=True
        )
        self.assertEqual((d_on.upstream, d_on.slot, d_on.reason), ("gpu0", 0, "spill"))
        d_off = vr.choose_route(
            "new", views, {}, {}, 0, 100, 60, 10000, prefer_decode_isolation=False
        )
        self.assertEqual((d_off.upstream, d_off.slot), ("gpu1", 1))
        # A prefill slot (n_decoded == 0) does not trigger decode isolation.
        views = self._views(
            fast_slots=[
                {
                    "id": 0,
                    "is_processing": True,
                    "n_prompt_tokens": 50000,
                    "next_token": [{"n_decoded": 0, "has_next_token": True}],
                },
                {"id": 1, "is_processing": False, "n_prompt_tokens": 10},
            ]
        )
        d_prefill = vr.choose_route("new", views, {}, {}, 0, 100, 60, 10000)
        self.assertEqual((d_prefill.upstream, d_prefill.slot), ("gpu1", 1))

    def test_affinity_parity_fresh_2plus2_spread_unchanged(self):
        views = self._views()
        now = 1000.0
        aff = {}
        assigned = {}
        placements = {}
        got = []
        for i, key in enumerate(("a", "b", "c", "d")):
            d = vr.choose_route(
                key,
                views,
                aff,
                assigned,
                now,
                50000,
                3600,
                16384,
                placements=placements,
            )
            self.assertIsNotNone(d)
            got.append((d.upstream, d.slot))
            aff[key] = (d.upstream, d.slot, now)
            placements[key] = (d.upstream, d.slot, now)
            assigned[(d.upstream, d.slot)] = now
            for s in views[0].slots if d.upstream == "gpu1" else views[1].slots:
                if int(s.get("id", 0)) == d.slot:
                    s["is_processing"] = True
        self.assertEqual(
            sorted(got),
            [("gpu0", 0), ("gpu0", 1), ("gpu1", 0), ("gpu1", 1)],
        )

    def test_four_large_sessions_spread_2plus2(self):
        """Four fresh large sessions distribute one per card slot (2+2)."""
        views = self._views()
        aff = {}
        assigned = {}
        picked = []
        for i in range(4):
            now = 100.0 + i
            d = vr.choose_route(
                f"large-{i}", views, aff, assigned, now, 50000, 60, 10000
            )
            picked.append((d.upstream, d.slot))
            aff[f"large-{i}"] = (d.upstream, d.slot, now)
            assigned[(d.upstream, d.slot)] = now
            view = next(v for v in views if v.name == d.upstream)
            slot = next(s for s in view.slots if int(s.get("id", 0)) == d.slot)
            slot["is_processing"] = True
            slot["n_prompt_tokens"] = 50000
        self.assertEqual(picked, [("gpu1", 0), ("gpu0", 0), ("gpu1", 1), ("gpu0", 1)])

    def test_affinity_outlives_active_reservation(self):
        views = self._views()
        aff = {"s1": ("gpu1", 1, 10.0)}
        # same session sticks within affinity ttl, even though the old entry
        # no longer counts as an active reservation
        d = vr.choose_route("s1", views, aff, {}, 100.0, 100, 3600.0, 10000, 60.0)
        self.assertEqual((d.upstream, d.slot, d.reason), ("gpu1", 1, "affinity"))
        # a new session sees the stale entry only under the active ttl
        d_new = vr.choose_route("s2", views, aff, {}, 100.0, 100, 3600.0, 10000, 60.0)
        self.assertEqual(d_new.upstream, "gpu1")
        d_old = vr.choose_route("s2", views, aff, {}, 100.0, 100, 3600.0, 10000, 3600.0)
        self.assertEqual((d_old.upstream, d_old.reason), ("gpu0", "spill"))

    def test_affinity_state_persistence(self):
        import json

        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "affinity.json")
            ups = [
                vr.UpstreamConfig("gpu1", "http://127.0.0.1:1", 0),
                vr.UpstreamConfig("gpu0", "http://127.0.0.1:2", 1),
            ]
            cfg = vr.RouterConfig(
                host="127.0.0.1",
                port=0,
                probe_ms=60000,
                session_ttl_s=60,
                affinity_ttl_s=3600,
                affinity_state_file=path,
                upstreams=ups,
            )
            now = time.time()
            state = vr.RouterState(cfg)
            state.affinity["sess-keep"] = ("gpu1", 1, now)
            state.affinity["sess-old"] = ("gpu0", 0, now - 10000)
            state._save_affinity(force=True)
            with open(path) as f:
                raw = json.load(f)
            self.assertEqual(raw.get("__schema__"), 1)
            self.assertIn("sess-keep", raw)
            state2 = vr.RouterState(cfg)
            self.assertEqual(state2.affinity["sess-keep"][:2], ("gpu1", 1))
            self.assertNotIn("sess-old", state2.affinity)
            # legacy bare mapping without __schema__ remains readable
            with open(path, "w") as f:
                json.dump({"legacy": ["gpu0", 0, now]}, f)
            legacy = vr.RouterState(cfg)
            self.assertEqual(legacy.affinity["legacy"][:2], ("gpu0", 0))
            # unknown schema is ignored instead of misread
            with open(path, "w") as f:
                json.dump({"__schema__": 99, "future": ["gpu1", 0, now]}, f)
            unknown = vr.RouterState(cfg)
            self.assertNotIn("future", unknown.affinity)

    def test_affinity_spills_when_pinned_upstream_full_and_other_free(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 5000},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 400},
            ]
        )
        aff = {"s1": ("gpu1", 1, 10.0)}
        d = vr.choose_route("s1", views, aff, {}, 20.0, 50000, 60, 10000)
        self.assertEqual(
            (d.upstream, d.slot, d.reason, d.affinity),
            ("gpu0", 0, "spill", False),
        )

    def test_affinity_keeps_pinned_queue_when_all_upstreams_busy(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 5000},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 400},
            ],
            slow_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 100},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 200},
            ],
        )
        aff = {"s1": ("gpu1", 1, 10.0)}
        d = vr.choose_route("s1", views, aff, {}, 20.0, 50000, 60, 10000)
        self.assertEqual(
            (d.upstream, d.slot, d.reason, d.affinity),
            ("gpu1", 1, "affinity", True),
        )

    def test_affinity_moves_from_full_slow_card_to_free_fast_card(self):
        views = self._views(
            slow_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 400},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 400},
            ]
        )
        aff = {"s1": ("gpu0", 0, 10.0)}
        d = vr.choose_route("s1", views, aff, {}, 20.0, 1000, 60, 10000)
        self.assertEqual(
            (d.upstream, d.slot, d.reason, d.affinity),
            ("gpu1", 0, "free-fast", False),
        )

    def test_affinity_overflow_preserves_preferred_and_reuses_placement(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": True, "n_prompt_tokens": 5000},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 400},
            ],
            slow_slots=[
                {"id": 0, "is_processing": False, "n_prompt_tokens": 300},
                {"id": 1, "is_processing": False, "n_prompt_tokens": 100},
            ],
        )
        aff = {"s1": ("gpu1", 1, 10.0)}
        placements = {"s1": ("gpu0", 1, 15.0)}
        d = vr.choose_route(
            "s1", views, aff, {}, 20.0, 50000, 60, 10000, placements=placements
        )
        self.assertEqual(
            (d.upstream, d.slot, d.reason, d.affinity, d.overflow, d.preferred),
            ("gpu0", 1, "spill", False, True, ("gpu1", 1)),
        )

    def test_affinity_returns_preferred_when_free(self):
        views = self._views()
        aff = {"s1": ("gpu1", 1, 10.0)}
        placements = {"s1": ("gpu0", 0, 15.0)}
        d = vr.choose_route(
            "s1", views, aff, {}, 20.0, 50000, 60, 10000, placements=placements
        )
        self.assertEqual(
            (d.upstream, d.slot, d.reason, d.affinity, d.overflow),
            ("gpu1", 1, "affinity", True, False),
        )

    def test_down_preferred_is_overflow_keeps_preferred(self):
        views = self._views(fast_up=False)
        aff = {"s1": ("gpu1", 1, 10.0)}
        d = vr.choose_route("s1", views, aff, {}, 20.0, 100, 60, 10000)
        self.assertEqual(
            (d.upstream, d.reason, d.overflow, d.preferred),
            ("gpu0", "spill", True, ("gpu1", 1)),
        )

    def test_busy_slot_keeps_affinity(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": False, "n_prompt_tokens": 0},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 400},
            ]
        )
        aff = {"s1": ("gpu1", 1, 10.0)}
        d = vr.choose_route("s1", views, aff, {}, 20.0, 100, 60, 10000)
        self.assertEqual(
            (d.upstream, d.slot, d.reason, d.affinity), ("gpu1", 1, "affinity", True)
        )

    def test_expired_affinity_is_rerouted(self):
        views = self._views(
            fast_slots=[
                {"id": 0, "is_processing": False, "n_prompt_tokens": 0},
                {"id": 1, "is_processing": True, "n_prompt_tokens": 400},
            ]
        )
        aff = {"s1": ("gpu1", 1, 10.0)}
        d = vr.choose_route("s1", views, aff, {}, 1000.0, 100, 60, 10000)
        self.assertEqual((d.upstream, d.slot, d.reason), ("gpu1", 0, "free-fast"))

    def test_down_upstream_reassigns(self):
        views = self._views(fast_up=False)
        aff = {"s1": ("gpu1", 0, 10.0)}
        d = vr.choose_route("s1", views, aff, {}, 20.0, 100, 60, 10000)
        self.assertEqual((d.upstream, d.reason), ("gpu0", "spill"))

    def test_none_when_all_down(self):
        self.assertIsNone(
            vr.choose_route(
                "s1",
                self._views(fast_up=False, slow_up=False),
                {},
                {},
                0,
                10,
                60,
                10000,
            )
        )

    def test_merge_slots_global_ids(self):
        views = self._views()
        merged = vr.merge_slots(views)
        self.assertEqual([m["id"] for m in merged], [0, 1, 2, 3])
        self.assertEqual(
            [m["upstream"] for m in merged], ["gpu1", "gpu1", "gpu0", "gpu0"]
        )
        self.assertEqual([m["upstream_slot"] for m in merged], [0, 1, 0, 1])
        off = vr.merge_slots(self._views(fast_up=False))
        self.assertEqual(
            [(m["id"], m["upstream"]) for m in off], [(0, "gpu0"), (1, "gpu0")]
        )

    def test_merge_metrics(self):
        m1 = FAKE_METRICS_TEMPLATE.format(pp=100, ps=2, tp=200, ts=4, rp=1, busy=1)
        m2 = FAKE_METRICS_TEMPLATE.format(pp=300, ps=4, tp=300, ts=6, rp=2, busy=2)
        merged = vr.merge_metrics([m1, m2])
        lines = {
            ln.split()[0]: ln.split()[1]
            for ln in merged.splitlines()
            if ln and not ln.startswith("#")
        }
        self.assertEqual(float(lines["llamacpp:prompt_tokens_total"]), 400.0)
        self.assertEqual(float(lines["llamacpp:tokens_predicted_total"]), 500.0)
        # rates recomputed: 400/6 prompt, 500/10 predicted
        self.assertAlmostEqual(
            float(lines["llamacpp:prompt_tokens_seconds"]), 400.0 / 6.0, places=3
        )
        self.assertAlmostEqual(
            float(lines["llamacpp:predicted_tokens_seconds"]), 50.0, places=3
        )
        self.assertEqual(float(lines["llamacpp:requests_processing"]), 3.0)
        # gauge max
        self.assertEqual(float(lines["llamacpp:n_busy_slots_per_decode"]), 2.0)
        for required in (
            "llamacpp:prompt_tokens_total",
            "llamacpp:prompt_tokens_cached_total",
            "llamacpp:tokens_predicted_total",
            "llamacpp:predicted_tokens_seconds",
            "llamacpp:prompt_tokens_seconds",
            "llamacpp:requests_processing",
            "llamacpp:kv_ejected_total",
            "llamacpp:ttft_seconds_sum",
            "llamacpp:ttft_seconds_count",
            "llamacpp:spec_decode_num_draft_tokens_total",
            "llamacpp:spec_decode_num_accepted_tokens_total",
            "llamacpp:spec_decode_num_drafts_total",
        ):
            self.assertIn(required, lines, required)

    def test_merge_metrics_per_upstream_labels(self):
        m1 = FAKE_METRICS_TEMPLATE.format(pp=100, ps=2, tp=200, ts=4, rp=1, busy=1)
        m2 = FAKE_METRICS_TEMPLATE.format(pp=300, ps=4, tp=300, ts=6, rp=2, busy=2)
        merged = vr.merge_metrics_per_upstream([("gpu1", m1), ("gpu0", m2)])
        values = {
            ln.split()[0]: float(ln.split()[1])
            for ln in merged.splitlines()
            if ln and not ln.startswith("#")
        }
        self.assertEqual(values['llamacpp:prompt_tokens_total{upstream="gpu1"}'], 100.0)
        self.assertEqual(values['llamacpp:prompt_tokens_total{upstream="gpu0"}'], 300.0)
        self.assertEqual(values['llamacpp:requests_processing{upstream="gpu0"}'], 2.0)
        self.assertNotIn("llamacpp:prompt_tokens_total", values)
        self.assertEqual(merged.count("# TYPE llamacpp:prompt_tokens_total"), 1)
        self.assertEqual(merged.count("# HELP llamacpp:prompt_tokens_total"), 1)
        labelled = vr.merge_metrics_per_upstream(
            [("gpu1", '# TYPE foo gauge\nfoo{slot="0"} 2\n')]
        )
        self.assertIn('foo{upstream="gpu1",slot="0"} 2', labelled)


class RouterStatePolicyTests(unittest.TestCase):
    def _state(self):
        ups = [
            vr.UpstreamConfig("gpu1", "http://127.0.0.1:1", 0),
            vr.UpstreamConfig("gpu0", "http://127.0.0.1:2", 1),
        ]
        cfg = vr.RouterConfig(
            host="127.0.0.1",
            port=0,
            probe_ms=60000,
            session_ttl_s=60,
            affinity_ttl_s=3600,
            upstreams=ups,
        )
        state = vr.RouterState(cfg)
        state.up = {"gpu1": True, "gpu0": True}
        state.slots = {
            "gpu1": [
                {"id": 0, "is_processing": False, "n_prompt_tokens": 0},
                {"id": 1, "is_processing": False, "n_prompt_tokens": 0},
            ],
            "gpu0": [
                {"id": 0, "is_processing": False, "n_prompt_tokens": 0},
                {"id": 1, "is_processing": False, "n_prompt_tokens": 0},
            ],
        }
        return state

    def test_decode_collocation_classification(self):
        views = [
            vr.UpstreamView(
                "gpu1",
                0,
                True,
                [
                    {"id": 0, "is_processing": True, "n_decoded": 3},
                    {"id": 1, "is_processing": False},
                ],
            ),
            vr.UpstreamView(
                "gpu0",
                1,
                True,
                [{"id": 0, "is_processing": False}],
            ),
        ]
        self.assertEqual(vr.classify_decode_collocation(views, "gpu1"), (True, True))
        self.assertEqual(vr.classify_decode_collocation(views, "gpu0"), (False, True))

    def test_decode_collocation_counters_on_affinity(self):
        state = self._state()
        now = time.time()
        state.affinity["s1"] = ("gpu1", 1, now)
        state.slots["gpu1"][0].update(is_processing=True, n_decoded=3)
        state.route_completion("s1", 100, None)
        self.assertEqual(state.decode_collocated_routes, 1)
        self.assertEqual(state.decode_avoidable_routes, 1)
        self.assertEqual(state.affinity_decode_collocations, 1)
        status = state.status()["counters"]
        self.assertEqual(status["decode_collocated_routes"], 1)
        self.assertEqual(status["decode_avoidable_routes"], 1)
        self.assertEqual(status["affinity_decode_collocations"], 1)

    def test_overflow_keeps_preferred_and_lease_marks_slot_busy(self):
        state = self._state()
        route = state.route_completion("s1", 100, None)
        self.assertEqual(route[2].upstream, "gpu1")
        lease1 = route[3]
        self.assertIn(("gpu1", 0), state.leases)
        # A second request must not take the leased slot.
        state.slots["gpu1"][0]["is_processing"] = True
        state.slots["gpu1"][1]["is_processing"] = True
        state.slots["gpu0"][1]["is_processing"] = True
        route2 = state.route_completion("s1", 100, None)
        self.assertEqual((route2[2].upstream, route2[2].slot), ("gpu0", 0))
        self.assertTrue(route2[2].overflow)
        self.assertEqual(state.affinity["s1"][:2], ("gpu1", 0))
        self.assertEqual(state.placements["s1"][:2], ("gpu0", 0))
        state.release_lease(lease1)
        state.release_lease(route2[3])
        state.release_lease(route2[4])

    def test_route_preview_reports_local_free_slot_without_mutation(self):
        state = self._state()
        before = (
            dict(state.affinity),
            dict(state.placements),
            dict(state.leases),
            dict(state.slot_owner),
            list(state.decisions),
            dict(state.routed),
        )
        res = state.preview_route("brand-new", 100, None)
        self.assertEqual(res["route"], "local")
        self.assertEqual(res["reason"], "free_slot")
        self.assertEqual(res["free_slots"], 4)
        self.assertEqual(res["total_slots"], 4)
        self.assertFalse(res["affinity"])
        self.assertFalse(res["local_down"])
        self.assertEqual(len(res["session_ref"]), 16)
        after = (
            dict(state.affinity),
            dict(state.placements),
            dict(state.leases),
            dict(state.slot_owner),
            list(state.decisions),
            dict(state.routed),
        )
        self.assertEqual(before, after)

    def test_route_preview_keeps_affinity_when_all_busy(self):
        state = self._state()
        now = time.time()
        state.affinity["s1"] = ("gpu1", 0, now)
        for slots in state.slots.values():
            for slot in slots:
                slot["is_processing"] = True
        local = state.preview_route("s1", 50000, None)
        self.assertEqual((local["route"], local["reason"]), ("local", "affinity"))
        self.assertTrue(local["affinity"])
        self.assertEqual(local["free_slots"], 0)
        other = state.preview_route("new-session", 50000, None)
        self.assertEqual(
            (other["route"], other["reason"]), ("overflow", "all_slots_busy")
        )
        self.assertEqual(other["free_slots"], 0)

    def test_route_preview_reports_overflow_when_all_four_busy_new_session(self):
        state = self._state()
        for slots in state.slots.values():
            for slot in slots:
                slot["is_processing"] = True
        res = state.preview_route("brand-new", 100, None)
        self.assertEqual((res["route"], res["reason"]), ("overflow", "all_slots_busy"))
        self.assertEqual((res["free_slots"], res["total_slots"]), (0, 4))

    def test_route_preview_no_state_write(self):
        self.test_route_preview_reports_local_free_slot_without_mutation()

    def test_route_preview_additive_fields_no_mutation(self):
        state = self._state()
        before = (
            dict(state.affinity),
            dict(state.placements),
            dict(state.leases),
            list(state.decisions),
        )
        free = state.preview_route("brand-new", 100, None)
        self.assertEqual((free["busy_slots"], free["free_slots"]), (0, 4))
        for slots in state.slots.values():
            for slot in slots:
                slot["is_processing"] = True
        busy = state.preview_route("brand-new", 100, None)
        self.assertEqual(busy["busy_slots"], 4)
        self.assertEqual(busy["free_slots"], 0)
        after = (
            dict(state.affinity),
            dict(state.placements),
            dict(state.leases),
            list(state.decisions),
        )
        self.assertEqual(before, after)

    def test_route_preview_respects_leases(self):
        state = self._state()
        first = state.route_completion("leased", 100, None)
        self.assertIsNotNone(first)
        lease = first[3]
        # Three free slots become processing; the fourth is held by a lease.
        state.slots["gpu1"][1]["is_processing"] = True
        state.slots["gpu0"][0]["is_processing"] = True
        state.slots["gpu0"][1]["is_processing"] = True
        res = state.preview_route("new-session", 100, None)
        self.assertEqual((res["route"], res["reason"]), ("overflow", "all_slots_busy"))
        self.assertEqual(res["free_slots"], 0)
        state.release_lease(lease)

    def test_route_preview_explicit_and_local_down(self):
        state = self._state()
        for slots in state.slots.values():
            for slot in slots:
                slot["is_processing"] = True
        explicit = state.preview_route("new-session", 100, 2)
        self.assertEqual((explicit["route"], explicit["reason"]), ("local", "explicit"))
        state.up = {"gpu1": False, "gpu0": False}
        down = state.preview_route("new-session", 100, None)
        self.assertEqual((down["route"], down["reason"]), ("overflow", "local_down"))
        self.assertTrue(down["local_down"])
        self.assertEqual(down["free_slots"], 0)

    def test_route_preview_does_not_write_affinity_state(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "affinity.json")
            ups = [
                vr.UpstreamConfig("gpu1", "http://127.0.0.1:1", 0),
                vr.UpstreamConfig("gpu0", "http://127.0.0.1:2", 1),
            ]
            cfg = vr.RouterConfig(
                host="127.0.0.1",
                port=0,
                probe_ms=60000,
                affinity_state_file=path,
                upstreams=ups,
            )
            state = vr.RouterState(cfg)
            state.up = {"gpu1": True, "gpu0": True}
            state.slots = {
                "gpu1": [
                    {"id": 0, "is_processing": True},
                    {"id": 1, "is_processing": True},
                ],
                "gpu0": [
                    {"id": 0, "is_processing": True},
                    {"id": 1, "is_processing": True},
                ],
            }
            res = state.preview_route("brand-new", 100, None)
            self.assertEqual(res["route"], "overflow")
            self.assertFalse(os.path.exists(path))

    def test_rapid_affinity_writes_and_placements_roundtrip(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "affinity.json")
            ups = [
                vr.UpstreamConfig("gpu1", "http://127.0.0.1:1", 0),
                vr.UpstreamConfig("gpu0", "http://127.0.0.1:2", 1),
            ]
            cfg = vr.RouterConfig(
                host="127.0.0.1",
                port=0,
                probe_ms=60000,
                affinity_state_file=path,
                upstreams=ups,
            )
            state = vr.RouterState(cfg)
            now = time.time()
            state.affinity["a"] = ("gpu1", 0, now)
            state.placements["a"] = ("gpu0", 1, now)
            state._save_affinity()
            state.affinity["b"] = ("gpu0", 0, now)
            state._save_affinity()
            with open(path) as f:
                raw = json.load(f)
            self.assertIn("a", raw)
            self.assertIn("b", raw)
            self.assertEqual(raw["__placements__"]["a"], ["gpu0", 1, now])
            loaded = vr.RouterState(cfg)
            self.assertEqual(loaded.affinity["a"][:2], ("gpu1", 0))
            self.assertEqual(loaded.placements["a"][:2], ("gpu0", 1))
            # legacy bare mapping + unknown schema remain handled
            with open(path, "w") as f:
                json.dump({"legacy": ["gpu0", 0, now]}, f)
            self.assertEqual(vr.RouterState(cfg).affinity["legacy"][:2], ("gpu0", 0))


class HttpIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.fast = FakeEngine("gpu1").start()
        self.slow = FakeEngine("gpu0").start()
        self.servers = [self.fast, self.slow]

    def tearDown(self):
        for s in self.servers:
            s.shutdown()
            s.server_close()

    def _router(self, engines, priorities=None, **kw):
        server, base = make_router(engines, priorities, **kw)
        self.servers.append(server)
        return server, base

    def _kv_dirs(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        fast_dir = os.path.join(td.name, "gpu1")
        slow_dir = os.path.join(td.name, "gpu0")
        os.makedirs(fast_dir)
        os.makedirs(slow_dir)
        self.fast.slot_save_dir = fast_dir
        self.slow.slot_save_dir = slow_dir
        return fast_dir, slow_dir

    def test_kv_port_on_return_to_preferred_copies_state_and_ring(self):
        fast_dir, slow_dir = self._kv_dirs()
        self.slow.has_ring = True
        server, base = self._router([self.fast, self.slow], kv_port=True)
        # first request: session A -> gpu1 slot 0
        st, _ = http_post(
            base + "/v1/chat/completions", chat_req("A"), headers={"x-session-id": "A"}
        )
        self.assertEqual(st, 200)
        src_slot = server.router_state.placements["hdr:A"][1]
        self.assertEqual(src_slot, 0)
        self.fast.slots[src_slot]["n_prompt_tokens"] = 5000
        # force overflow: gpu1 full, gpu0 free
        self.fast.slots[0]["is_processing"] = True
        self.fast.slots[1]["is_processing"] = True
        server.router_state.probe_once()
        st, _ = http_post(
            base + "/v1/chat/completions", chat_req("A2"), headers={"x-session-id": "A"}
        )
        self.assertEqual(st, 200)
        self.assertEqual(server.router_state.affinity["hdr:A"][:2], ("gpu1", 0))
        overflow_slot = server.router_state.placements["hdr:A"][1]
        self.assertEqual(
            server.router_state.placements["hdr:A"][:2], ("gpu0", overflow_slot)
        )
        self.assertEqual(len(self.fast.requests), 1)
        self.assertEqual(len(self.slow.requests), 1)
        # gpu1 frees: session returns to preferred and ports KV gpu0 -> gpu1
        self.fast.slots[0]["is_processing"] = False
        self.fast.slots[1]["is_processing"] = False
        self.slow.slots[overflow_slot]["n_prompt_tokens"] = 5000
        server.router_state.probe_once()
        st, _ = http_post(
            base + "/v1/chat/completions", chat_req("A3"), headers={"x-session-id": "A"}
        )
        self.assertEqual(st, 200)
        self.assertEqual(server.router_state.placements["hdr:A"][:2], ("gpu1", 0))
        self.assertTrue(self.slow.saved, "expected gpu0 save before migration")
        self.assertTrue(self.fast.restored, "expected gpu1 restore after migration")
        self.assertEqual(self.fast.restored[-1][0], 0)
        self.assertTrue(
            any(name.endswith(".ckptring") for name in os.listdir(fast_dir))
        )
        self.assertEqual(server.router_state.kv_ports["ok"], 1)
        status = json.loads(http_get(base + "/router/status")[1])
        self.assertEqual(status["counters"]["kv_ports"]["ok"], 1)
        self.assertGreaterEqual(status["sessions"]["placements"], 1)

    def test_kv_port_fallbacks_never_fail_request(self):
        self._kv_dirs()
        self.fast.fail_restore = True
        server, base = self._router([self.fast, self.slow], kv_port=True)
        for sid, text in (("A", "one"), ("A", "two"), ("A", "three")):
            st, _ = http_post(
                base + "/v1/chat/completions",
                chat_req(text),
                headers={"x-session-id": sid},
            )
            self.assertEqual(st, 200)
        src_slot = server.router_state.placements["hdr:A"][1]
        self.fast.slots[src_slot]["n_prompt_tokens"] = 5000
        # force overflow then return with restore failure
        self.fast.slots[0]["is_processing"] = True
        self.fast.slots[1]["is_processing"] = True
        server.router_state.probe_once()
        st, _ = http_post(
            base + "/v1/chat/completions",
            chat_req("spill"),
            headers={"x-session-id": "A"},
        )
        self.assertEqual(st, 200)
        overflow_slot = server.router_state.placements["hdr:A"][1]
        self.fast.slots[0]["is_processing"] = False
        self.fast.slots[1]["is_processing"] = False
        self.slow.slots[overflow_slot]["n_prompt_tokens"] = 5000
        server.router_state.probe_once()
        st, raw = http_post(
            base + "/v1/chat/completions",
            chat_req("return"),
            headers={"x-session-id": "A"},
        )
        self.assertEqual(st, 200)
        self.assertIn(b"ok from gpu1", raw)
        self.assertGreaterEqual(
            server.router_state.kv_ports["fallback"],
            1,
            str(list(server.router_state.decisions)[-4:]),
        )

    def test_kv_port_identity_mismatch_and_disabled_skip(self):
        self._kv_dirs()
        self.fast.runtime["model"]["file"] = "other.gguf"
        server, base = self._router([self.fast, self.slow], kv_port=True)
        st, _ = http_post(
            base + "/v1/chat/completions",
            chat_req("a"),
            headers={"x-session-id": "A"},
        )
        self.assertEqual(st, 200)
        src_slot = server.router_state.placements["hdr:A"][1]
        self.fast.slots[src_slot]["n_prompt_tokens"] = 5000
        self.fast.slots[0]["is_processing"] = True
        self.fast.slots[1]["is_processing"] = True
        server.router_state.probe_once()
        st, _ = http_post(
            base + "/v1/chat/completions",
            chat_req("b"),
            headers={"x-session-id": "A"},
        )
        self.assertEqual(st, 200)
        overflow_slot = server.router_state.placements["hdr:A"][1]
        self.fast.slots[0]["is_processing"] = False
        self.fast.slots[1]["is_processing"] = False
        self.slow.slots[overflow_slot]["n_prompt_tokens"] = 5000
        server.router_state.probe_once()
        st, _ = http_post(
            base + "/v1/chat/completions",
            chat_req("c"),
            headers={"x-session-id": "A"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(server.router_state.kv_ports["ok"], 0)
        self.assertTrue(self.fast.restored == [])
        self.assertEqual(server.router_state.kv_ports["skip"] >= 1, True)

    def _router(self, engines, priorities=None, **kw):
        server, base = make_router(engines, priorities, **kw)
        self.servers.append(server)
        return server, base

    def _pin_sole_gpu0(self, server):
        now = time.time()
        st = server.router_state
        st.affinity.clear()
        st.placements.clear()
        st.slot_owner.clear()
        st.affinity["hdr:A"] = ("gpu0", 0, now)
        st.placements["hdr:A"] = ("gpu0", 0, now)
        st.slot_owner[("gpu0", 0)] = "hdr:A"

    def test_promote_sole_capped_session_to_fast_via_kv_port(self):
        self._kv_dirs()
        server, base = self._router(
            [self.fast, self.slow], kv_port=True, promote_sole_to_fast=True
        )
        self._pin_sole_gpu0(server)
        self.slow.slots[0]["n_prompt_tokens"] = 5000
        st, raw = http_post(
            base + "/v1/chat/completions",
            chat_req("promote"),
            headers={"x-session-id": "A"},
        )
        self.assertEqual(st, 200)
        self.assertIn(b"ok from gpu1", raw)
        self.assertEqual(server.router_state.placements["hdr:A"][:2], ("gpu1", 0))
        self.assertEqual(server.router_state.affinity["hdr:A"][:2], ("gpu1", 0))
        self.assertTrue(self.slow.saved, "expected source save on promotion")
        self.assertTrue(self.fast.restored, "expected target restore on promotion")
        self.assertEqual(server.router_state.promotions, 1)
        self.assertTrue(server.router_state.decisions[-1].get("promoted"))
        status = json.loads(http_get(base + "/router/status")[1])
        self.assertEqual(status["counters"]["promotions"], 1)
        metrics = http_get(base + "/metrics")[1].decode()
        self.assertIn("vitriol_router_promotions_total 1", metrics)

    def test_promote_skipped_when_fast_busy_or_kv_port_fails(self):
        self._kv_dirs()
        server, base = self._router(
            [self.fast, self.slow], kv_port=True, promote_sole_to_fast=True
        )
        # Fast card busy: promotion is skipped and the session stays on GPU0.
        self.fast.slots[0]["is_processing"] = True
        server.router_state.probe_once()
        self._pin_sole_gpu0(server)
        st, raw = http_post(
            base + "/v1/chat/completions",
            chat_req("busy"),
            headers={"x-session-id": "A"},
        )
        self.assertEqual(st, 200)
        self.assertIn(b"ok from gpu0", raw)
        self.assertEqual(server.router_state.placements["hdr:A"][:2], ("gpu0", 0))
        self.assertEqual(server.router_state.promotions, 0)
        # KV port restore failure rolls the promotion back to GPU0.
        self.fast.slots[0]["is_processing"] = False
        self.fast.fail_restore = True
        server.router_state.probe_once()
        self.slow.saved.clear()
        self._pin_sole_gpu0(server)
        self.slow.slots[0]["n_prompt_tokens"] = 5000
        st, raw = http_post(
            base + "/v1/chat/completions",
            chat_req("restore-fails"),
            headers={"x-session-id": "A"},
        )
        self.assertEqual(st, 200)
        self.assertIn(b"ok from gpu0", raw)
        self.assertEqual(server.router_state.placements["hdr:A"][:2], ("gpu0", 0))
        self.assertEqual(server.router_state.affinity["hdr:A"][:2], ("gpu0", 0))
        self.assertFalse(server.router_state.decisions[-1].get("promoted", False))
        self.assertGreaterEqual(server.router_state.kv_ports["fallback"], 1)
        self.assertNotIn(("gpu1", 0), server.router_state.leases)

    def test_promote_skipped_when_kv_port_disabled(self):
        server, base = self._router(
            [self.fast, self.slow], kv_port=False, promote_sole_to_fast=True
        )
        self._pin_sole_gpu0(server)
        st, raw = http_post(
            base + "/v1/chat/completions",
            chat_req("disabled"),
            headers={"x-session-id": "A"},
        )
        self.assertEqual(st, 200)
        self.assertIn(b"ok from gpu0", raw)
        self.assertEqual(server.router_state.placements["hdr:A"][:2], ("gpu0", 0))
        self.assertEqual(server.router_state.promotions, 0)

    def test_responses_alias_is_routed_and_pinned(self):
        # llama-server serves /responses and /chat/completions without /v1;
        # Civilis uses /responses - it must be routed + slot-pinned too.
        server, base = self._router([self.fast, self.slow])
        st, raw = http_post(
            base + "/responses",
            {"model": "Lapis Occultus", "input": "hello", "instructions": "sys"},
            headers={"x-session-id": "alias-1"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(self.fast.requests[-1][0], "/responses")
        self.assertEqual(self.fast.requests[-1][1]["id_slot"], 0)

    def test_slow_prefill_not_cut_by_connect_timeout(self):
        self.fast.delay = 3.5
        server, base = self._router([self.fast])
        t0 = time.time()
        status, raw = http_post(base + "/v1/chat/completions", chat_req("slow"))
        self.assertEqual(status, 200)
        self.assertIn(b"ok from", raw)
        self.assertGreaterEqual(time.time() - t0, 3.4)

    def test_route_preview_http_reports_capacity_without_side_effects(self):
        server, base = self._router([self.fast, self.slow])
        st, raw = http_post(
            base + "/route/preview",
            chat_req("preview"),
            headers={"x-session-id": "preview-session"},
        )
        self.assertEqual(st, 200)
        doc = json.loads(raw)
        self.assertEqual((doc["route"], doc["reason"]), ("local", "free_slot"))
        self.assertEqual(doc["free_slots"], 4)
        self.assertEqual(doc["total_slots"], 4)
        self.assertEqual(server.router_state.leases, {})
        self.assertEqual(server.router_state.placements, {})
        self.assertFalse(self.fast.requests)
        self.assertFalse(self.slow.requests)
        # All four slots busy + new session => overflow, still no mutations.
        for eng in (self.fast, self.slow):
            for slot in eng.slots:
                slot["is_processing"] = True
        server.router_state.probe_once()
        st, raw = http_post(
            base + "/route/preview",
            chat_req("preview2"),
            headers={"x-session-id": "another-session"},
        )
        self.assertEqual(st, 200)
        doc = json.loads(raw)
        self.assertEqual((doc["route"], doc["reason"]), ("overflow", "all_slots_busy"))
        self.assertEqual(doc["free_slots"], 0)
        self.assertEqual(server.router_state.leases, {})
        # malformed JSON is rejected with 400
        req = urllib.request.Request(
            base + "/route/preview",
            data=b"{not-json",
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        try:
            urllib.request.urlopen(req, timeout=5)
            self.fail("expected 400")
        except urllib.error.HTTPError as exc:
            self.assertEqual(exc.code, 400)

    def test_two_new_sessions_spread_through_http(self):
        server, base = self._router([self.fast, self.slow])
        for sid in ("spread-a", "spread-b"):
            status, raw = http_post(
                base + "/v1/chat/completions",
                chat_req("hello " + sid),
                headers={"x-session-id": sid},
            )
            self.assertEqual(status, 200)
            self.assertIn(b"ok from", raw)
        self.assertEqual(len(self.fast.requests), 1)
        self.assertEqual(len(self.slow.requests), 1)

    def test_single_upstream_passthrough(self):
        server, base = self._router([self.fast])
        status, raw = http_post(base + "/v1/chat/completions", chat_req("hello"))
        self.assertEqual(status, 200)
        doc = json.loads(raw)
        self.assertEqual(doc["echo_id_slot"], 0)
        self.assertEqual(doc["echo_model"], "Lapis Occultus")
        # the upstream received the pinned slot
        self.assertEqual(self.fast.requests[-1][1]["id_slot"], 0)

        # SSE streaming: bytes arrive unconcatenated in order
        req = urllib.request.Request(
            base + "/v1/chat/completions",
            data=json.dumps(chat_req("stream", stream=True)).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            body = r.read().decode()
        self.assertEqual(body, "data: chunk0\n\ndata: chunk1\n\ndata: chunk2\n\n")
        # health passed through
        st, h = http_get(base + "/health")
        self.assertEqual((st, json.loads(h)["status"]), (200, "ok"))

    def test_health_slots_metrics(self):
        server, base = self._router([self.fast, self.slow])
        st, raw = http_get(base + "/slots")
        slots = json.loads(raw)
        self.assertEqual([s["id"] for s in slots], [0, 1, 2, 3])
        self.assertEqual(
            [s["upstream"] for s in slots], ["gpu1", "gpu1", "gpu0", "gpu0"]
        )
        self.assertEqual(slots[0]["n_ctx"], 184320)
        self.fast.pp = 100.0
        self.slow.pp = 300.0
        st, raw = http_get(base + "/metrics")
        text = raw.decode()
        self.assertIn("llamacpp:prompt_tokens_total", text)
        self.assertIn('vitriol_router_upstream_up{name="gpu1"} 1', text)
        self.assertIn("vitriol_router_requests_routed_total", text)
        self.assertIn("vitriol_router_affinity_hits_total", text)
        st, raw = http_get(base + "/metrics/per-upstream")
        per = raw.decode()
        self.assertIn('llamacpp:prompt_tokens_total{upstream="gpu1"} 100', per)
        self.assertIn('llamacpp:prompt_tokens_total{upstream="gpu0"} 300', per)
        self.assertIn('vitriol_router_upstream_up{name="gpu1"} 1', per)
        # /router/status
        st, raw = http_get(base + "/router/status")
        status = json.loads(raw)
        self.assertEqual(len(status["upstreams"]), 2)
        self.assertTrue(status["upstreams"][0]["up"])
        self.assertEqual([u["reserved"] for u in status["upstreams"]], [0, 0])

    def test_sticky_and_priority_through_http(self):
        server, base = self._router([self.fast, self.slow])

        # session A -> fast slot 0
        st, raw = http_post(
            base + "/v1/chat/completions", chat_req("A"), headers={"x-session-id": "A"}
        )
        self.assertEqual(st, 200)
        self.assertEqual(self.fast.requests[-1][1]["id_slot"], 0)
        self.assertEqual(len(self.slow.requests), 0)

        # session A again (even after fast slot 0 turns busy) -> same slot (engine queues)
        self.fast.slots[0]["is_processing"] = True
        st, raw = http_post(
            base + "/v1/chat/completions", chat_req("A"), headers={"x-session-id": "A"}
        )
        self.assertEqual(st, 200)
        self.assertEqual(self.fast.requests[-1][1]["id_slot"], 0)
        self.assertEqual(len(self.slow.requests), 0)

        # /router/status exposes unexpired session reservations per upstream.
        st, raw = http_get(base + "/router/status")
        status = json.loads(raw)
        self.assertEqual(
            {u["name"]: u["reserved"] for u in status["upstreams"]},
            {"gpu1": 1, "gpu0": 0},
        )

        # session B (new) -> spread to the card with fewer sessions: gpu0 slot 0
        st, raw = http_post(
            base + "/v1/chat/completions", chat_req("B"), headers={"x-session-id": "B"}
        )
        self.assertEqual(st, 200)
        self.assertEqual(len(self.slow.requests), 1)
        self.assertEqual(self.slow.requests[0][1]["id_slot"], 0)

        # session B stays on slow (affinity)
        st, raw = http_post(
            base + "/v1/chat/completions", chat_req("B"), headers={"x-session-id": "B"}
        )
        self.assertEqual(len(self.slow.requests), 2)
        self.assertEqual(self.slow.requests[1][1]["id_slot"], 0)
        st, raw = http_get(base + "/router/status")
        status = json.loads(raw)
        self.assertEqual(
            {u["name"]: u["reserved"] for u in status["upstreams"]},
            {"gpu1": 1, "gpu0": 1},
        )

        # both fast slots and slow slot 0 busy: new session C spills to slow slot 1
        self.fast.slots[1]["is_processing"] = True
        self.slow.slots[0]["is_processing"] = True
        server.router_state.probe_once()
        st, raw = http_post(
            base + "/v1/chat/completions", chat_req("C"), headers={"x-session-id": "C"}
        )
        self.assertEqual(st, 200)
        self.assertEqual(len(self.fast.requests), 2)
        self.assertEqual(len(self.slow.requests), 3)
        self.assertEqual(self.slow.requests[2][1]["id_slot"], 1)

    def test_failover_when_fast_down(self):
        server, base = self._router([self.fast, self.slow])
        http_post(
            base + "/v1/chat/completions", chat_req("A"), headers={"x-session-id": "A"}
        )
        self.assertEqual(len(self.fast.requests), 1)
        self.fast.alive = False
        server.router_state.probe_once()
        st, raw = http_post(
            base + "/v1/chat/completions", chat_req("A"), headers={"x-session-id": "A"}
        )
        self.assertEqual(st, 200)
        self.assertEqual(len(self.slow.requests), 1)

    def test_all_down_502(self):
        dead = type(
            "Dead",
            (),
            {
                "name": "dead",
                "url": "http://127.0.0.1:1",
            },
        )()
        server, base = self._router([dead])
        st, raw = http_post(base + "/v1/chat/completions", chat_req("x"))
        self.assertEqual(st, 502)
        self.assertIn("error", json.loads(raw))

    def test_slot_action_global_to_local_mapping(self):
        server, base = self._router([self.fast, self.slow])
        st, raw = http_post(base + "/slots/3?action=erase", None)
        self.assertEqual(st, 200)
        self.assertEqual(self.slow.requests[-1][0], "/slots/1?action=erase")
        st, raw = http_get(base + "/slots/2")
        self.assertEqual(json.loads(raw)["upstream"], "gpu0")

    def test_prefix_hash_session_through_http(self):
        server, base = self._router([self.fast, self.slow])
        first = {
            "model": "m",
            "messages": [
                {"role": "system", "content": "sys long prompt"},
                {"role": "user", "content": "question one"},
            ],
        }
        second = {
            "model": "m",
            "messages": first["messages"]
            + [
                {"role": "assistant", "content": "answer one"},
                {"role": "user", "content": "question two"},
            ],
        }
        http_post(base + "/v1/chat/completions", first)
        http_post(base + "/v1/chat/completions", second)
        self.assertEqual(len(self.fast.requests), 2)
        self.assertEqual([r[1]["id_slot"] for r in self.fast.requests], [0, 0])

    def test_explicit_global_id_slot(self):
        server, base = self._router([self.fast, self.slow])
        http_post(base + "/v1/chat/completions", chat_req("x", id_slot=3))
        self.assertEqual(len(self.slow.requests), 1)
        self.assertEqual(self.slow.requests[0][1]["id_slot"], 1)

    def test_router_log_file(self):
        with tempfile.TemporaryDirectory() as td:
            logf = os.path.join(td, "router.log")
            server, base = self._router([self.fast, self.slow], log_file=logf)
            http_post(
                base + "/v1/chat/completions",
                chat_req("log me"),
                headers={"x-session-id": "L"},
            )
            with open(logf) as f:
                line = json.loads(f.readline())
            self.assertEqual(line["upstream"], "gpu1")
            self.assertEqual(line["slot"], 0)
            self.assertEqual(line["reason"], "free-fast")
            self.assertEqual(line["session"], "hdr:L")


if __name__ == "__main__":
    unittest.main()
