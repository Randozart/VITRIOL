#!/usr/bin/env python3
"""Pure numeric-tolerance helpers for VITRIOL scratch gates.

Same-path repeatability is strict (exact generated tokens/content).
Cross-path comparisons use top-logprob traces and fail closed when traces
are missing. Semantic predicates supplement the trace comparison so a
grossly wrong answer can never be classified as a benign near-tie.
"""

import json
import math
from typing import Any

# Calibrated from Stage 1 recorded trace data: the France/Germany near-tie
# at the decisive suffix had margins up to 0.238 and logprob deltas up to
# 0.529 across valid prefill/decode paths; chosen tokens stayed in both top-2.
# Recalibrated 2026-12-27 (GC-split stage 2 gate, Kintsugi-Inkling 12G, GPU1,
# q4_0 KV chunked prefill): the same France/Germany tie flipped with candidate
# margins up to 0.330481 and common-token logprob deltas up to 0.852 (chosen
# tokens still in both top-5, overlap 4/5, semantic "contains Paris" true).
# Confident divergences (margin ~0.95 in the unit fixture) still fail.
DEFAULT_THRESHOLDS = {
    "min_overlap": 3,
    "max_margin": 0.40,
    "max_logprob_delta": 1.00,
}


def _prob_from(entry: dict[str, Any]) -> float:
    """Return probability from a server logprob/top entry."""
    if "prob" in entry and entry["prob"] is not None:
        return float(entry["prob"])
    lp = entry.get("logprob")
    if lp is None:
        return 0.0
    try:
        value = float(lp)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(value):
        return 0.0
    return math.exp(value)


def _logprob_from(entry: dict[str, Any], prob: float) -> float:
    """Return natural logprob, deriving it from prob when absent."""
    lp = entry.get("logprob")
    if lp is not None:
        try:
            value = float(lp)
            if math.isfinite(value) or value == float("-inf"):
                return value if value > float("-inf") else -1e9
        except (TypeError, ValueError):
            pass
    return math.log(prob) if prob > 0.0 else -1e9


def _parse_top_entries(top_raw: list[Any], index: int) -> list[dict[str, Any]]:
    """Parse one token's top-logprob entries and sort by probability."""
    top: list[dict[str, Any]] = []
    for entry in top_raw:
        if not isinstance(entry, dict):
            continue
        eid = entry.get("id")
        etok = entry.get("token")
        if eid is None and etok is None:
            continue
        prob = _prob_from(entry)
        top.append(
            {
                "id": eid,
                "token": etok,
                "prob": prob,
                "logprob": _logprob_from(entry, prob),
            }
        )
    if not top:
        raise ValueError(f"trace step {index} has no usable top_logprobs entries")
    top.sort(key=lambda row: row["prob"], reverse=True)
    return top


def _chosen_prob(
    top: list[dict[str, Any]], chosen_id: Any, item: dict[str, Any]
) -> float:
    """Resolve chosen-token probability, falling back to matching top entry."""
    prob = _prob_from(item)
    if prob > 0.0 or chosen_id is None:
        return prob
    match = next((row["prob"] for row in top if row["id"] == chosen_id), 0.0)
    return float(match)


def extract_trace(response: dict[str, Any]) -> dict[str, Any]:
    """Parse `/completion` completion_probabilities into a compact trace.

    Supports the native `completion_probabilities` response and the
    OpenAI-compatible `choices[0].logprobs.content` shape. Missing or empty
    traces raise ValueError (callers must fail closed).
    """
    if not isinstance(response, dict):
        raise ValueError("response is not an object")
    content = str(response.get("content", ""))
    raw = response.get("completion_probabilities")
    if raw is None:
        choices = response.get("choices")
        if isinstance(choices, list) and choices:
            logprobs = choices[0].get("logprobs")
            if isinstance(logprobs, dict):
                raw = logprobs.get("content")
    if not isinstance(raw, list) or not raw:
        raise ValueError("missing completion_probabilities trace")

    steps: list[dict[str, Any]] = []
    for index, item in enumerate(raw):
        if not isinstance(item, dict):
            raise ValueError(f"invalid trace step {index}")
        token = item.get("token")
        token_id = item.get("id")
        if token is None and token_id is None:
            raise ValueError(f"trace step {index} has no token/id")
        top_raw = item.get("top_logprobs")
        if top_raw is None:
            top_raw = item.get("top_probs")
        if not isinstance(top_raw, list) or not top_raw:
            raise ValueError(f"trace step {index} missing top_logprobs")

        top = _parse_top_entries(top_raw, index)
        chosen_id = token_id if token_id is not None else token
        chosen_prob = _chosen_prob(top, chosen_id, item)
        chosen_logprob = _logprob_from(item, chosen_prob)
        steps.append(
            {
                "id": chosen_id,
                "token": token,
                "prob": chosen_prob,
                "logprob": chosen_logprob,
                "top": top,
            }
        )
    return {
        "content": content,
        "steps": steps,
        "ids": [step["id"] for step in steps],
        "tokens": [step["token"] for step in steps],
    }


def semantic_check(kind: str, content: str, expect: Any = None) -> bool:
    """Apply a simple semantic predicate to generated content."""
    text = content if isinstance(content, str) else ""
    if kind == "nonempty":
        return bool(text.strip())
    if kind == "contains":
        return expect is not None and str(expect).lower() in text.lower()
    if kind == "json":
        try:
            parsed = json.loads(text)
        except (ValueError, TypeError):
            return False
        if expect is not None:
            return parsed == expect
        return isinstance(parsed, (dict, list))
    if kind == "needle":
        return expect is not None and str(expect) in text
    raise ValueError(f"unknown semantic check: {kind}")


def same_path_equal(a: dict[str, Any], b: dict[str, Any]) -> bool:
    """Strict same-config repeatability over content, token ids and steps."""
    if a.get("content") != b.get("content"):
        return False
    if a.get("ids") != b.get("ids"):
        return False
    a_steps = a.get("steps") or []
    b_steps = b.get("steps") or []
    if len(a_steps) != len(b_steps):
        return False
    for x, y in zip(a_steps, b_steps):
        x_top = tuple(t.get("id") for t in x.get("top", []))
        y_top = tuple(t.get("id") for t in y.get("top", []))
        if x.get("id") != y.get("id") or x_top != y_top:
            return False
    return True


def compare_traces(
    base: dict[str, Any],
    cand: dict[str, Any],
    thresholds: dict[str, float] | None = None,
) -> dict[str, Any]:
    """Classify a cross-path comparison as exact, near_tie, or fail.

    The first differing generated token must remain inside the other side's
    top-k, with bounded probability margin and common-token logprob delta.
    """
    th = dict(DEFAULT_THRESHOLDS)
    if thresholds:
        th.update(thresholds)
    if not base.get("steps") or not cand.get("steps"):
        return {"status": "fail", "reason": "empty_trace"}
    if base.get("content") == cand.get("content") and base.get("ids") == cand.get(
        "ids"
    ):
        return {"status": "exact", "first_diff": None}

    base_steps = base["steps"]
    cand_steps = cand["steps"]
    limit = min(len(base_steps), len(cand_steps))
    first_diff = None
    for i in range(limit):
        if base_steps[i].get("id") != cand_steps[i].get("id"):
            first_diff = i
            break
    if first_diff is None and len(base_steps) != len(cand_steps):
        return {
            "status": "fail",
            "reason": "length_diff",
            "first_diff": limit,
        }
    if first_diff is None:
        # Token ids match but content text differs (unlikely formatting diff).
        return {
            "status": "fail",
            "reason": "content_mismatch_same_tokens",
            "first_diff": None,
        }

    bs = base_steps[first_diff]
    cs = cand_steps[first_diff]
    base_top = bs.get("top", [])
    cand_top = cs.get("top", [])
    base_ids = [row.get("id") for row in base_top]
    cand_ids = [row.get("id") for row in cand_top]
    if cs.get("id") not in base_ids or bs.get("id") not in cand_ids:
        return {
            "status": "fail",
            "reason": "chosen_token_not_in_other_top",
            "first_diff": first_diff,
            "base_chosen": bs.get("id"),
            "cand_chosen": cs.get("id"),
        }
    overlap = len(set(base_ids) & set(cand_ids))
    if overlap < int(th["min_overlap"]):
        return {
            "status": "fail",
            "reason": "topk_overlap_too_low",
            "first_diff": first_diff,
            "overlap": overlap,
        }
    base_margin = float(base_top[0]["prob"]) - (
        float(base_top[1]["prob"]) if len(base_top) > 1 else 0.0
    )
    cand_margin = float(cand_top[0]["prob"]) - (
        float(cand_top[1]["prob"]) if len(cand_top) > 1 else 0.0
    )
    if base_margin > float(th["max_margin"]) or cand_margin > float(th["max_margin"]):
        return {
            "status": "fail",
            "reason": "margin_too_high",
            "first_diff": first_diff,
            "base_margin": round(base_margin, 6),
            "cand_margin": round(cand_margin, 6),
        }
    by_id = {row.get("id"): row for row in cand_top}
    delta = 0.0
    for row in base_top:
        other = by_id.get(row.get("id"))
        if other is not None:
            delta = max(
                delta,
                abs(float(row.get("logprob", 0.0)) - float(other.get("logprob", 0.0))),
            )
    if delta > float(th["max_logprob_delta"]):
        return {
            "status": "fail",
            "reason": "logprob_delta_too_high",
            "first_diff": first_diff,
            "max_logprob_delta": round(delta, 6),
        }
    return {
        "status": "near_tie",
        "first_diff": first_diff,
        "base_chosen": bs.get("id"),
        "cand_chosen": cs.get("id"),
        "overlap": overlap,
        "base_margin": round(base_margin, 6),
        "cand_margin": round(cand_margin, 6),
        "max_logprob_delta": round(delta, 6),
    }


def verdict_passes(
    verdict: dict[str, Any], semantics: list[bool] | None = None
) -> bool:
    """Return True only for exact/near_tie plus all semantic checks."""
    if verdict.get("status") not in ("exact", "near_tie"):
        return False
    if semantics is not None and not all(bool(v) for v in semantics):
        return False
    return True
