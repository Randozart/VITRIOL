# parallel scheduler work — pin refresh, not new implementation

**Date:** 2026-12-18 12:30
**Status:** DONE (2026-12-18 12:50)

## Finding

The `parallel` keyword's full infrastructure — frontend analysis (`src/analysis/parallel_loop.rs`),
LLVM emission (`src/backend/llvm/parallel_loop_emit.rs`), and tests — was all shipped in
commit `d0758e06b` ("Lower parallel iteration into LLVM loop licences (#301)"). This includes:

- **Memory-parallel proof**: `inspect_loop()` verifies write disjointness (affine index in the
  loop counter), read-only callees, no read/write overlap.
- **LLVM metadata emission**: `allocate_loop_metadata()` emits `llvm.loop.vectorize.enable = true`
  + `llvm.loop.parallel_accesses` with an access group; `tag_body_accesses()` tags state/global
  memory accesses with `!llvm.access.group`.
- **Float-fold licence**: `parallel` implies `approx` → `reassoc contract` on float ops.

**The execution pin (`/home/randozart/briev-builds/briev-infer-exec/target/release/brievc`)
predates this commit.** Its BRIEV_HOME source tree (`/home/randozart/briev-builds/briev-infer-exec/src/`)
does NOT contain `parallel_loop.rs` or `parallel_loop_emit.rs`. The binary has no `parallel_accesses`
string. So the 56 `parallel` loops in `q18_chat.bv` are currently getting ONLY the float-licence
(`reassoc contract`), NOT the memory-parallel metadata.

**Verification:**
- `strings brievc | grep -c parallel_accesses` → 0
- `strings brievc | grep -c vectorize.enable` → 2 (only the default counted-loop vectorize)
- `grep -c "llvm.loop.parallel_accesses" q18_chat.ll` → 0
- `grep -c 'vectorize.enable", i1 true' q18_chat.ll` → 0

## Plan

### Task 1: Refresh the execution pin

Build briev-lang at `main` HEAD (`e9b251808`) into a fresh build tree, copy the binary to the pin
path, and refresh the BRIEV_HOME source tree:

```
cd /home/randozart/Desktop/Projects/briev-lang
CARGO_TARGET_DIR=/home/randozart/briev-builds/briev-infer-exec-target cargo build --release --bin brievc
cp target/release/brievc /home/randozart/briev-builds/briev-infer-exec/target/release/brievc
# refresh BRIEV_HOME source snapshot
rm -rf /home/randozart/briev-builds/briev-infer-exec/src
cp -r . /home/randozart/briev-builds/briev-infer-exec/src
# cleanup build tree
rm -rf /home/randozart/briev-builds/briev-infer-exec-target
```

### Task 2: Verify the metadata is now emitted

```
BRIEV_HOME=/home/randozart/briev-builds/briev-infer-exec/src
PIN=/home/randozart/briev-builds/briev-infer-exec/target/release/brievc
$PIN build src/heavy/q18_chat.bv --out /tmp/q18ll
grep -c "llvm.loop.parallel_accesses" /tmp/q18ll/q18_chat.ll   # expect > 0
grep -c 'vectorize.enable", i1 true' /tmp/q18ll/q18_chat.ll     # expect > 0
grep -c "llvm.access.group" /tmp/q18ll/q18_chat.ll              # expect > 0
```

### Task 3: Verify token parity + timing

Run `brievc test src` on briev-infer (expect 41/41, with a4_parity as the known flake). Time the
`q18_chat` run and compare to the 2m17s baseline. The memory-parallel metadata may enable LLVM
vectorization of the `q_row_dot` inner loops — a potential measurable win.

### Task 4: Commit

- briev-infer: golden updates if any (token parity should be unchanged — the metadata is a hint,
  and the float-licence was already in the old pin, so the accumulation order is the same).
- VITRIOL: plan update.

## Invariants

- I1: Token parity unchanged — the `parallel` metadata is a *hint* to LLVM; the float
  accumulation order is determined by the `reassoc contract` licence, which was already active
  in the old pin. The new pin adds memory-parallel metadata, which should not change the
  scalar results (LLVM's vectorizer preserves semantics for proven-disjoint accesses).
- I2: All 41 briev-infer tests pass.
- I3: The pin binary contains the `parallel_accesses` string.

## Result

Pin refreshed from briev-lang `main` HEAD (`e9b251808`). New binary sha256
`7022990fcf461c11536d90d8e085c56a7d8d2a95a80a7d4f19fc4b814582efc4` (30,830,128 bytes).

**LLVM metadata verified:**
- `llvm.loop.parallel_accesses`: 112 occurrences
- `llvm.loop.vectorize.enable = true`: 124 occurrences
- `llvm.access.group`: 336 occurrences
- `reassoc contract`: 4 occurrences

LLM's vectorizer attempted vectorization on 50 loops ("loop not vectorized" warnings from the
linker) — the metadata is being consumed, but the `q_row_dot` call inside the loop body prevents
full SIMD vectorization.

**Token parity:** unchanged. `q18_chat` produces the same token chain and reply.

**Timing:** 2m14s vs 2m17s baseline — **~2.5% faster**.

**Test suite:** 41/41 passed (including `a4_parity`, no flake).

## Risk

- The `q_row_dot` call inside the `parallel` loop body prevents LLVM from fully vectorizing the
  outer loop. The metadata is correct and the `parallel` keyword now does what the SPEC says it
  should. Further gains would require either (a) inlining `q_row_dot` into the loop body so LLVM
  can see through it, or (b) the `#274` pointer-param feature so `q_row_dot` can write to a
  per-worker buffer without per-worker kernel duplication.
