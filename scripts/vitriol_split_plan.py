#!/usr/bin/env python3
"""Split-aware VRAM placement plan from GGUF metadata (plan 2026-12-25-1600 §5.3).

Reads the GGUF header/tensor catalog (no model load) and models the looped
Inkling 2 layer-slice layout the engine actually uses:
  * physical layers vs logical visits (num_loops / loop.core_start/end)
  * tensor_split mapping over n_phys + 1 slots (looped) or n_layers + 1
  * full-attention visits from attention.sliding_window_pattern
  * per-device weights (GGUF tensor offsets), output head placement, KV estimate
No model-specific constants are hard-coded; non-looped models keep the legacy
identity geometry.

Usage:
  vitriol_split_plan.py --model PATH --ts 12,13 --pool 737280 --kv-quant q4_0 [--json]
"""

import argparse
import json
import os
import struct
import sys
from bisect import bisect_right

SCALAR_SIZES = {0: 1, 1: 1, 7: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 10: 8, 11: 8, 12: 8}
KV_QUANT_BYTES = {
    "q4_0": 18 / 32,
    "q4_1": 20 / 32,
    "q5_0": 22 / 32,
    "q5_1": 24 / 32,
    "q8_0": 34 / 32,
    "f16": 2.0,
    "f32": 4.0,
}


def _read_fmt(f, fmt):
    n = struct.calcsize(fmt)
    buf = f.read(n)
    if len(buf) != n:
        raise ValueError("truncated GGUF")
    return struct.unpack(fmt, buf)[0]


def _read_str(f):
    n = _read_fmt(f, "<Q")
    if n > 1 << 20:
        raise ValueError("implausible GGUF string length")
    return f.read(n).decode("utf-8", "replace")


def _skip_scalar(f, tval):
    if tval == 8:
        _read_str(f)
        return None
    if tval in SCALAR_SIZES:
        return _read_fmt(f, _fmt_for(tval))
    if tval == 9:
        et = _read_fmt(f, "<I")
        cnt = _read_fmt(f, "<Q")
        for _ in range(cnt):
            _skip_scalar(f, et)
        return None
    raise ValueError(f"unsupported GGUF value type {tval}")


def _fmt_for(tval):
    return {
        0: "<B",
        1: "<b",
        2: "<H",
        3: "<h",
        4: "<I",
        5: "<i",
        6: "<f",
        7: "<B",
        10: "<Q",
        11: "<q",
        12: "<d",
    }[tval]


def _read_value(f, tval):
    if tval == 8:
        return _read_str(f)
    if tval in SCALAR_SIZES:
        return _read_fmt(f, _fmt_for(tval))
    if tval == 9:
        et = _read_fmt(f, "<I")
        cnt = _read_fmt(f, "<Q")
        return [_read_value(f, et) for _ in range(cnt)]
    raise ValueError(f"unsupported GGUF value type {tval}")


def _wanted_key(key):
    if key == "general.architecture":
        return True
    suffixes = (
        ".block_count",
        "block_count",
        ".num_loops",
        ".loop.core_start",
        ".loop.core_end",
        ".attention.sliding_window_pattern",
        ".attention.head_count",
        ".attention.head_count_kv",
        ".attention.key_length",
        ".attention.value_length",
        ".embedding_length",
        ".context_length",
        ".expert_count",
        ".expert_used_count",
    )
    return any(key.endswith(s) for s in suffixes)


def _read_meta_and_tensors(path):
    meta = {}
    tensors = []
    with open(path, "rb") as f:
        if f.read(4) != b"GGUF":
            raise ValueError("not a GGUF file")
        version = _read_fmt(f, "<I")
        if version not in (2, 3):
            raise ValueError(f"unsupported GGUF version {version}")
        tensor_count = _read_fmt(f, "<Q")
        kv_count = _read_fmt(f, "<Q")
        for _ in range(kv_count):
            key = _read_str(f)
            tval = _read_fmt(f, "<I")
            if _wanted_key(key):
                meta[key] = _read_value(f, tval)
            else:
                _skip_scalar(f, tval)
        for _ in range(tensor_count):
            name = _read_str(f)
            n_dims = _read_fmt(f, "<I")
            dims = [_read_fmt(f, "<Q") for _ in range(n_dims)]
            dtype = _read_fmt(f, "<I")
            offset = _read_fmt(f, "<Q")
            tensors.append(
                {"name": name, "dims": dims, "type": dtype, "offset": offset}
            )
        data_start = f.tell()
        data_start = (data_start + 31) & ~31
        file_size = os.path.getsize(path)
    return meta, tensors, data_start, file_size


def _norm_key(meta, suffix):
    """Find `<arch>.<suffix>` (or bare/llama prefix) in metadata."""
    arch = str(meta.get("general.architecture", ""))
    for key in (f"{arch}.{suffix}", suffix, f"llama.{suffix}"):
        if key in meta:
            return meta[key]
    return None


def _num(meta, suffix, default=0):
    """Numeric metadata value; per-layer arrays collapse to their maximum."""
    val = _norm_key(meta, suffix)
    if val is None:
        return default
    if isinstance(val, list):
        vals = [int(v) for v in val if isinstance(v, (int, float))]
        return max(vals) if vals else default
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


def _tensor_sizes(tensors, data_start, file_size):
    ordered = sorted(tensors, key=lambda t: int(t["offset"]))
    sizes = {}
    for i, t in enumerate(ordered):
        start = data_start + int(t["offset"])
        if i + 1 < len(ordered):
            end = data_start + int(ordered[i + 1]["offset"])
        else:
            end = file_size
        sizes[t["name"]] = max(0, end - start)
    return sizes


def _layer_index(name):
    if not name.startswith("blk."):
        return None
    rest = name[4:]
    dot = rest.find(".")
    if dot <= 0:
        return None
    try:
        return int(rest[:dot])
    except ValueError:
        return None


def _visit_phys(visit, n_layer_all, n_phys, loop_n, core_start, core_end):
    if loop_n > 1 and core_end > core_start:
        core = core_end - core_start
        if visit < core_start:
            phys = visit
        elif visit < core_start + loop_n * core:
            phys = core_start + (visit - core_start) % core
        else:
            phys = visit - (loop_n - 1) * core
    else:
        phys = visit
    if n_phys <= 0:
        return 0
    return max(0, min(n_phys - 1, phys))


def _split_device(slot, n_slots, bounds):
    frac = float(max(0, min(slot, n_slots - 1))) / float(n_slots)
    idx = bisect_right(bounds, frac)
    return min(idx, len(bounds) - 1)


def _parse_tensor_split(text, n_cards):
    if not text:
        return [1.0] * n_cards
    parts = [float(x) for x in str(text).replace(" ", "").split(",") if x != ""]
    if len(parts) == 1:
        parts = parts * n_cards
    if len(parts) < n_cards:
        parts += [0.0] * (n_cards - len(parts))
    return parts[:n_cards]


def _layer_geometry(meta, tensors):
    arch = str(meta.get("general.architecture", "unknown"))
    block_count = _num(meta, "block_count", 0)
    n_layer_all = int(block_count)
    layer_ids = [i for i in (_layer_index(t["name"]) for t in tensors) if i is not None]
    n_phys = (max(layer_ids) + 1) if layer_ids else n_layer_all
    loop_n = _num(meta, "num_loops", 0)
    core_start = _num(meta, "loop.core_start", 0)
    core_end = _num(meta, "loop.core_end", 0)
    pattern = _norm_key(meta, "attention.sliding_window_pattern")
    if not isinstance(pattern, list) or not pattern:
        pattern = [1] * n_layer_all
    n_visits = n_layer_all if n_layer_all > 0 else n_phys
    is_full = []
    for visit in range(n_visits):
        val = pattern[visit % len(pattern)]
        # Inkling2: 1 = SWA, 0 = full attention.
        is_full.append(val == 0)
    return arch, n_phys, n_visits, loop_n, core_start, core_end, is_full


def plan_split(
    meta, tensors, data_start, file_size, ts, pool_tokens, kv_quant, n_cards
):
    arch, n_phys, n_visits, loop_n, core_start, core_end, is_full = _layer_geometry(
        meta, tensors
    )
    n_slots = n_phys + 1
    raw = _parse_tensor_split(ts, n_cards)
    total = sum(raw) or 1.0
    bounds = []
    run = 0.0
    for value in raw:
        run += max(0.0, value) / total
        bounds.append(run)

    sizes = _tensor_sizes(tensors, data_start, file_size)
    cards = [
        {
            "device": i,
            "physical_layers": 0,
            "visits": 0,
            "full_attn_visits": 0,
            "weights_bytes": 0,
            "output_head": False,
        }
        for i in range(n_cards)
    ]
    dev_phys = [_split_device(ip, n_slots, bounds) for ip in range(n_phys)]
    for ip in range(n_phys):
        cards[dev_phys[ip]]["physical_layers"] += 1
    out_dev = _split_device(n_phys, n_slots, bounds)
    if 0 <= out_dev < n_cards:
        cards[out_dev]["output_head"] = True
    hops = 0
    prev = None
    for visit in range(n_visits):
        phys = _visit_phys(visit, n_visits, n_phys, loop_n, core_start, core_end)
        dev = dev_phys[phys] if phys < len(dev_phys) else 0
        if 0 <= dev < n_cards:
            cards[dev]["visits"] += 1
            if is_full[visit]:
                cards[dev]["full_attn_visits"] += 1
            if prev is not None and dev != prev:
                hops += 1
            prev = dev

    for name, nbytes in sizes.items():
        idx = _layer_index(name)
        if idx is not None:
            dev = dev_phys[idx] if idx < len(dev_phys) else 0
            if 0 <= dev < n_cards:
                cards[dev]["weights_bytes"] += nbytes
        elif name.startswith("output"):
            if 0 <= out_dev < n_cards:
                cards[out_dev]["weights_bytes"] += nbytes
        elif name.startswith("token_embd"):
            continue  # input/host table
        elif 0 <= out_dev < n_cards:
            cards[out_dev]["weights_bytes"] += nbytes

    n_head = _num(meta, "attention.head_count", 1) or 1
    n_kv = _num(meta, "attention.head_count_kv", n_head) or n_head
    embd = _num(meta, "embedding_length", 0)
    key_len = _num(meta, "attention.key_length", 0) or (embd // max(1, n_head))
    val_len = _num(meta, "attention.value_length", key_len) or key_len
    bpe = KV_QUANT_BYTES.get(str(kv_quant).lower(), KV_QUANT_BYTES["q4_0"])
    if str(kv_quant).lower() not in KV_QUANT_BYTES:
        bpe = 2.0 if str(kv_quant).lower() in ("f16", "f32") else 0.5
    bytes_per_cell_visit = n_kv * (key_len + val_len) * bpe
    for card in cards:
        card["weights_mib"] = card["weights_bytes"] / (1024.0 * 1024.0)
        card["kv_full_mib"] = (
            card["full_attn_visits"]
            * int(pool_tokens)
            * bytes_per_cell_visit
            / (1024.0 * 1024.0)
        )
    return {
        "architecture": arch,
        "n_phys_layers": n_phys,
        "n_visits": n_visits,
        "loop_n_pass": loop_n,
        "loop_core_start": core_start,
        "loop_core_end": core_end,
        "hops": hops,
        "output_device": out_dev,
        "tensor_split": ts,
        "pool_tokens": int(pool_tokens),
        "kv_quant": kv_quant,
        "kv_bytes_per_cell_visit": bytes_per_cell_visit,
        "cards": cards,
    }


def load_plan(path, ts, pool_tokens, kv_quant, n_cards):
    meta, tensors, data_start, file_size = _read_meta_and_tensors(path)
    return plan_split(
        meta, tensors, data_start, file_size, ts, pool_tokens, kv_quant, n_cards
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--ts", default="")
    parser.add_argument("--pool", type=int, default=0)
    parser.add_argument("--kv-quant", default="q4_0")
    parser.add_argument("--cards", type=int, default=2)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    plan = load_plan(args.model, args.ts, args.pool, args.kv_quant, args.cards)
    if args.json:
        print(json.dumps(plan))
        return 0
    print(
        f"architecture {plan['architecture']}: {plan['n_phys_layers']} physical layers, "
        f"{plan['n_visits']} visits, {plan['hops']} hops, output device {plan['output_device']}"
    )
    for card in plan["cards"]:
        print(
            f"card {card['device']}: {card['physical_layers']} phys layers, {card['visits']} visits, "
            f"{card['full_attn_visits']} full-attn visits, weights {card['weights_mib']:.1f} MiB, "
            f"KV(full) {card['kv_full_mib']:.1f} MiB"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
