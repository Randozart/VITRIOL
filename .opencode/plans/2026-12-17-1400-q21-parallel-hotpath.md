# Q21: `parallel` in the Q18 hot path

**Date:** 2026-12-17 · **Repo:** `briev-infer` · **Goal:** Use the new `parallel` iteration keyword to license float-fold reassociation and outer-loop parallelization in the Q18 inference hot path.

## Rationale

The Q18 chat shell's mid phase (`rain0`..`rain3`, `rout0`..`rout3`, `rsso0`..`rsso3`, `rgu0`..`rgu3`, `rdn0`..`rdn3`) is dominated by **dot products** (matvec). Each row of the output is computed by a `q_row_dot` call, which is a **float fold** (sum of products over 5120 or 6144 elements). The outer `foreach r in 0..N` loops write to **disjoint indices** (`aq0[r]`, `ao0[r]`, etc.) — the exact write-surface pattern that `parallel` verifies.

**What `parallel` buys here:**
1. **Float fold reassociation** — the inner dot product can be reassociated (the compiler is licensed to reorder the accumulation, enabling vectorization and overlap).
2. **Outer-loop parallelization** — the row computations are independent (disjoint writes), so the compiler can reorder/parallelize them.

**Why not already done:** The default `foreach` is precise/sequential. The inner dot product is a float fold that is **not** reassociated by default. `parallel` is the opt-in license.

## Scope

- **Rebuild the exec pin** from the new `briev-lang` main (which has the `parallel` keyword). The current pin (`d79a4887e`) predates the `parallel` merge.
- **Mark the hot-path `foreach` loops as `parallel`** in `q18_chat.bv`:
  - The outer row loops in `rain0`..`rain3` (QKV projection: 3072 + 256 + 256 rows per layer).
  - The outer row loops in `rout0`..`rout3` (output projection: 6144 rows per layer).
  - The outer row loops in `rsso0`..`rsso3` (SSM gates: 5120 rows per layer).
  - The outer row loops in `rgu0`..`rgu3` (gate updates: 5120 rows per layer).
  - The outer row loops in `rdn0`..`rdn3` (down-proj: 6144 rows per layer).
- **Verify:**
  - I1 (parity): a run with no `parallel` loops is bit-identical to the current golden.
  - I2 (license): a run with `parallel` loops produces the same token sequence (the float-fold reassociation may change rounding, but the argmax/top-k must agree within the A3R-I6 tolerance).
  - I3 (timing): the mid phase is measurably faster with `parallel` (target: ≥ 10% improvement in `b8mid` / `mid` phase time).

## Invariants

- **I1 (parity):** Default `foreach` loops (no `parallel`) lower bit-identically to today. A run with `Q18_SPEC=0` and no `parallel` loops produces the exact golden.
- **I2 (token parity):** A run with `parallel` loops produces the same token sequence as the `foreach` version. The float-fold reassociation may change rounding, but the argmax/top-k must agree within the A3R-I6 tolerance (max|Δlogit| ≤ 1.0).
- **I3 (write-surface):** The `parallel` loops write to disjoint indices (verified by the compiler). No cross-iteration RAW hazards, no FFI/I/O, no `break`.
- **I4 (no semantic change):** `parallel` only changes scheduling, never the result of an order-independent body.

## Implementation

### 1. Rebuild the exec pin

```bash
cd /home/randozart/Desktop/Projects/briev-lang
git checkout main
CARGO_TARGET_DIR=/home/randozart/briev-builds/briev-infer-exec-target cargo build --release --bin brievc
cp target/release/brievc /home/randozart/briev-builds/briev-infer-exec/target/release/brievc
export BRIEV_HOME=/home/randozart/briev-builds/briev-infer-exec/src
```

### 2. Mark the hot-path loops as `parallel`

In `q18_chat.bv`, change the outer `foreach r in 0..N` loops in the mid-phase nodes to `parallel r in 0..N`. The inner dot product is unchanged (it's a function call `q_row_dot`).

**Example (before/after):**

```briev
// before
foreach r in 0..3072 {
    let rr: Int = 0 + r;
    aq0[r] = q_row_dot(m, w0o + rr * r0, w0t, 5120, HO);
};

// after
parallel r in 0..3072 {
    let rr: Int = 0 + r;
    aq0[r] = q_row_dot(m, w0o + rr * r0, w0t, 5120, HO);
};
```

### 3. Verify

- **Baseline (no `parallel`):** Run `Q18_SPEC=0` and confirm the golden is unchanged.
- **`parallel` run:** Run `Q18_SPEC=0` with the `parallel` loops and confirm:
  - The token sequence is identical (I2).
  - The mid-phase timing is faster (I3).

## Out of scope

- **GPU/PTX lowering** — the `parallel` keyword is a CPU/LLVM licensing change. GPU lowering is a separate work item.
- **Inner dot-product reassociation** — the `parallel` license applies to the **outer** loop. The inner dot product is a function call (`q_row_dot`), and its reassociation is licensed by the `parallel` on the outer loop (the float-fold-idiom lane).
- **Multi-turn prefill** — `rlisten` hardcodes `rph=20` (batch-4). Batch-8 prefill is a separate work item.

## Rollback

- Revert the `parallel` keyword usage in `q18_chat.bv` (change back to `foreach`).
- The exec pin can be rebuilt from the old `d79a4887e` commit if needed.

## Named tests

- **`q18_parallel_parity`** (new): Run `q18_chat` with `parallel` loops and verify the token sequence matches the `foreach` golden (I2).
- **`q18_parallel_timing`** (new): Measure the mid-phase time with and without `parallel` and verify ≥ 10% improvement (I3).

## Files changed

- `src/heavy/q18_chat.bv` — mark the hot-path `foreach` loops as `parallel`.
- (No generator changes — the `parallel` keyword is used directly in the generated `.bv` file.)

## Next steps

1. Rebuild the exec pin from the new `briev-lang` main.
2. Mark the hot-path loops as `parallel` in `q18_chat.bv`.
3. Run the baseline (no `parallel`) and confirm the golden is unchanged (I1).
4. Run the `parallel` version and verify token parity (I2) + timing (I3).
5. Commit + write the verification note.
