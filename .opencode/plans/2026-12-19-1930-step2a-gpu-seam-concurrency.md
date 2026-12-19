# Step 2a — GPU Seam Concurrency Redesign

**Status: PARKED — Thread gate limitation.** Owner: operator + agent. Date: 2026-12-19.

**PARKED 2026-12-19**: The A4Q GPU seam is parked because the Briev thread gate is too conservative: it flags any pair of workers where one writes to a global and the other writes to a different global. The GPU dispatch (FFI calls to `a4q.*`) writes to opaque pointers that the thread gate can't prove disjoint from the `rbd*` writes. File a GitHub issue on `Randozart/briev-lang` about the thread gate being too conservative. The A4Q GPU seam can be revisited once the compiler is fixed. Current state: `briev-infer` at `4f247ce` (Step 2b complete), A4Q changes reverted.

## Problem

The current `A4Q=1` GPU seam (proof-of-concept, `tools/gen_q18_chat.py` `bjob()`)
emits the same A4Q gate in **all 4 workers** (`bin0..bin3`) for the Q projection
(`kind_idx == 1 and rows_total == 12288`). Each worker calls `a4q_session()`
which touches the shared global `a4q_sess`. The compiler's concurrency rules
reject this: multiple async workers on different threads write to the same
global.

## The Q projection is one logical unit

The Q projection is **12288 rows × 5120 cols**. The GPU kernel (Step 2b,
`4f247ce`) processes the **entire** Q projection in one batch:
- M = 3072 rows per block, NB = 20 blocks → 61,440 work items.
- The kernel reads all 12288 weight rows + all 12288 input rows, produces
  partials for all 12288 output rows.
- Each worker needs its own **3072-row slice** of the output.

The current design has each worker do the **entire** GPU dispatch (upload all
12288 weight rows, execute, read its own 3072 rows). This is redundant: the
same weight matrix is uploaded 4×, the same input vector is uploaded 4×, and
the kernel runs 4× (once per worker). This is both a concurrency violation and
a 4× performance pessimization.

## The correct design

**One worker owns the Q projection's GPU dispatch.** The other workers skip the
GPU path.

### When `A4Q == 1` (GPU path):

- **`bin0`** (worker 0): does the full GPU dispatch:
  1. `gs = a4q_session()` — create/reuse the GPU session.
  2. `a4q_upload_w(gs, m, w00o, 12288, 5120)` — upload all 12288 weight rows.
  3. `a4q_upload_x(gs, HO * 4, 12288)` — upload the input vector.
  4. `a4q_execute(gs)` — run the GPU kernel (61,440 work items).
  5. **Scatter**: read the partials for **all 12288 rows** and write each row's
     reduced result to the correct worker's `rbd` buffer:
     - Rows 0..3071 → `rbd0` (o_base = 0)
     - Rows 3072..6143 → `rbd1` (o_base = 3072)
     - Rows 6144..9215 → `rbd2` (o_base = 6144)
     - Rows 9216..12287 → `rbd3` (o_base = 9216)
  6. `a4q_close(gs)`.
  7. Set `bid0 = 1`, signal `rcntp`.

- **`bin1..bin3`** (workers 1..3): **no Q work**. They skip the Q projection
  entirely and just set `bid{w} = 1`, signal `rcntp`. The Q results are already
  in their `rbd` buffers (written by `bin0`'s scatter).

### When `A4Q != 1` (CPU fallback):

All 4 workers do their own 3072-row CPU GEMV as before (no change).

### Invariants

- **I1**: `A4Q` unset (default) → CPU path is bit-identical to today.
- **I2**: `A4Q=1` → GPU path produces the same output as the CPU path
  (within the 1e-4 relative tolerance measured in Step 1/2b).
- **I3**: No shared global is written by more than one worker.
- **I4**: The GPU session is created/closed exactly once per Q projection
  (not 4×).

## Generator changes

### `bjob()` — the Q projection special case

The current `bjob()` emits the A4Q gate for `kind_idx == 1 and rows_total ==
12288` in **every** worker. Change it so:

- **Worker 0** (`w == 0`): emits the full GPU dispatch with **scatter** to all
  4 `rbd` buffers.
- **Workers 1..3** (`w != 0`): emit **no Q work** when `A4Q == 1`. When
  `A4Q != 1`, they do their own 3072-row CPU GEMV as before.

### `a4q_read_part` → `a4q_scatter`

Replace `a4q_read_part(gs, rbd, rows, cols, o_base)` (which reads one worker's
slice) with `a4q_scatter(gs, rows_total, cols)` which reads **all** 12288 rows
and scatters each row to the correct worker's `rbd` buffer.

### The CPU path

The CPU fallback (`A4Q != 1`) is unchanged: each worker does its own 3072 rows.
The `when a4q != 1` branch in `bjob()` is unchanged for all workers.

## copy_block optimization

The `a4q_upload_w` and `a4q_upload_x` functions stage the weight/input buffers
as per-byte `Load#` loops. With `typed.bv`'s `copy_block` (over `Copy#`/
`llvm.memcpy`):

- **`a4q_upload_w`**: 61,440 blocks × 136 bytes. Current: 8.36M `Load#` calls.
  With `copy_block`: 61,440 `Copy#` calls (one per 136-byte block). **136×
  fewer memory ops.**
- **`a4q_upload_x`**: 61,440 blocks × 1024 floats. Current: 62.9M `Load#` calls
  (reading from `g_bact`). With `copy_block`: 61,440 `Copy#` calls. **1024×
  fewer memory ops.**

This is a **separate, orthogonal optimization** from the concurrency redesign.
It applies to **both** the GPU path and the CPU path (the weight/input buffers
are staged the same way regardless of `A4Q`).

## VRAM footprint

The GPU session is created **once** per Q projection (not 4×):
- Weight matrix: 12288 × 5120 × 1 byte (IQ4_XS) = ~62.9 MB.
- Input vector: 12288 × 4 bytes = ~49 KB.
- Partials: 12288 × 4 × 20 floats = ~3.9 MB.
- Total: ~67 MB per Q projection.

With 20 layers × 2 projections (Q + O) × 4 phases = 160 GPU dispatches per
forward pass, the peak VRAM is ~67 MB (one dispatch at a time, sequential).

## Performance

The GPU path does **one** kernel launch per Q projection (not 4×). The weight
upload is **one** 62.9 MB transfer (not 4×). The scatter is a single read-back
of 3.9 MB (not 4 separate 1 MB reads). This is a 4× reduction in GPU work.

## Verification

1. `brievc check` on the regenerated `q18_chat.bv` — no concurrency errors.
2. `brievc build` — full build succeeds.
3. CPU oracle: `A4Q` unset → bit-identical to the current binary (I1).
4. GPU path: `A4Q=1` → output matches the CPU oracle within 1e-4 relative
   (I2).
5. Parity: the GPU path is faster than the CPU path (the forcing function).

## Out of scope

- The K/V projections (they don't use the GPU kernel — they're small, 256 rows).
- The comptime env-read primitive (issue #323) — this is a separate compiler
  feature.
- The full metaprogramming migration — this is a targeted generator fix, not a
  rewrite.
