# Plan — green the gate + complete A1-I1 (the round-trip loader)

2026-12-12 23:00 · mode: PLAN · repos: `briev-lang` + `briev-infer`

The three defects are fixed. This plan does two bounded follow-ups:

1. **G1** — fix the one pre-existing gate failure (`test_loop_txn_last_consumer_emits_free_after_loop`).
2. **A1-I1** — complete the round-trip: a loader that parses the canonical dump and
   checks the derived offsets, so `dump → load → dump` is byte-identical.

Both use the existing test infrastructure; both are pinned by new/repurposed tests.

## G1 — the pre-existing gate failure

### What the test says

`src/backend/llvm/tests.rs:11682` builds a countable-loop txn with a heap-backed field
(`let buf: Ptr<Int> = Malloc#(64)`) and a `when` guard in the body, and asserts the
scheduler emits `__briev_free` after the loop. It fails: no `__briev_free` is emitted.

### Root cause (traced, not inferred)

The free plan lives in `src/analysis/global_lifetime.rs::analyze`. A heap field is
scheduled for a free only when its last consumer is in the `foldable` set:

```rust
let foldable = transition_graph.nodes.iter()
    .filter(|n| n.bounded_pre.is_some())
    .map(|n| n.name.clone()).collect();
```

`bounded_pre` is derived in `src/analysis/transition_graph.rs` by matching the pre
condition against the increments **found in the body**. The test's body has:

```
buf[sum % 64] = sum;
sum = sum + 1;
when sum % 5000000 == 0 { buf[sum % 64] = 0; };
```

`detect_increments` / `detect_all_increments` only scan **top-level** `Statement::Assign`s.
The `sum = sum + 1` is top-level, so that should match… but the failing test's shape is
`node life [sum < N][sum == N]` with the `when` guard. The guard is a `Statement::Guarded`,
and `detect_increments` does not descend into it — so if the *only* increment were inside
the guard, no increment is found, `extract_valid_bounded_pre` fails, `bounded_pre` is
`None`, the node is not foldable, and `global_lifetime` refuses to schedule the free.

The test as written has `sum = sum + 1` at top level, so it *should* be foldable. The
failure must be that `simplify_body` or the pre-condition extraction does not match
`sum < N` against the detected increment. This needs a one-shot reproduction: parse the
test's source, run `transition_graph::compute`, and inspect `bounded_pre` for `life`.

**Action:** write a 10-line Rust test (or a `BRIEV_DEBUG` probe) that prints
`bounded_pre` for the failing shape. If `bounded_pre` is `None`, the fix is in
`detect_increments` (descend into `Guarded`) or in `extract_valid_bounded_pre` (match
the pre condition). If `bounded_pre` is `Some`, the fix is in `global_lifetime` or the
emission path.

### Invariants

- **I-G1-1**: a countable loop whose body contains a `when` guard is still foldable and
  still schedules a free after the loop (the test's shape).
- **I-G1-2**: a non-bounded reactive node (no increment) is NOT scheduled for a free
  (the existing `test_non_bounded_reactive_heap_txn_not_scheduled_for_free` stays green).
- **I-G1-3**: the IR emitted for the failing shape passes the LLVM verifier
  (`ir_verify_corpus.sh`).

### Verification

- `cargo test --lib test_loop_txn_last_consumer_emits_free_after_loop` → green.
- `cargo test --lib test_non_bounded_reactive_heap_txn_not_scheduled_for_free` → green.
- `bash scripts/gate.sh quick` → 4219 passed, 0 failed (the one red test turns green).
- `cargo test --test daily_use_smoke` → 55 passed, 0 failed (no corpus regression).

## A1-I1 — the round-trip loader

### What the invariant says

A1-I1: "the plan is data. Dump → load → dump is byte-identical." The dump is already
canonical (`a1_plan.bv` emits 29 lines). What's missing is the **loader**: a program that
reads the dump, reconstructs the tensor table, and re-emits it byte-identically.

### Shape

The loader is a new `a1_loader.bv` in `briev-infer/src/` that:

1. Reads the golden file (`a1_plan.golden`) via `File#` or `ReadLine#` intrinsics
   (whatever the stdlib provides — check `std/file.bv` or `std/io.bv`).
2. Parses each line into a struct (name, dtype, elems, count, off, bytes).
3. Verifies the derived offsets: `off[i] == sum(bytes[0..i])` and
   `bytes[i] == elems[i] * count[i] * 4`.
4. Re-emits the lines in the same order with the same format string.
5. Exits 0 if all checks pass, 1 otherwise.

The golden for `a1_loader.bv` is a single line: `ok` (or the count of verified tensors).

### What this tests

- **D2 shape**: the loader stores into a fixed-size local array (the tensor table) and
  indexes it — this is the first real downstream use of `index_base_address`.
- **D3 shape**: the loader uses the format form with one placeholder per value —
  a miscount would be a compile error, not a silent omission.
- **A1-I1**: dump → load → dump is byte-identical (the loader's re-emission matches the
  original golden).

### Invariants

- **I-A1-1**: the loader's re-emission is byte-identical to `a1_plan.golden`.
- **I-A1-2**: the loader rejects a corrupted dump (a wrong offset) with exit 1.
- **I-A1-3**: the loader uses `index_base_address` (a local fixed array) — the D2 shape.

### Verification

- `brievc test src` in `briev-infer` → 5/5 (was 4/4).
- `BRIEVC=./target/release/brievc scripts/ir_verify_corpus.sh tests/tier1` → 159 valid,
  0 invalid (the loader compiles).
- `cargo test --test daily_use_smoke` → 56 passed, 0 failed (if the loader is added to
  tier1; or 55 if it's only in `briev-infer/src/`).

## Order

1. **G1 first** (unblocks the gate; ~30 min).
2. **A1-I1 second** (the real forcing function; ~1 hr).

Both are independent; G1 does not block A1-I1.

## Commands (exact)

```bash
# G1
cd /home/randozart/Desktop/Projects/briev-lang
cargo test --lib test_loop_txn_last_consumer_emits_free_after_loop
cargo test --lib test_non_bounded_reactive_heap_txn_not_scheduled_for_free
bash scripts/gate.sh quick
cargo test --test daily_use_smoke

# A1-I1
cd /home/randozart/Desktop/Projects/briev-infer
../briev-lang/target/release/brievc test src
BRIEVC=../briev-lang/target/release/brievc ../briev-lang/scripts/ir_verify_corpus.sh src
```

## Not in scope

- The compiler's dispatch-site audit (D2's root cause is a pattern; a systematic pass
  over all index/store/read sites is a separate task).
- A1-I2/I4/I5 (Session loop, backend purity, KV indexing) — these need the Session loop
  and the scalar backend, which are larger.
- The `BUGS.md` dirty file (not ours; left untouched).

## D4 — FIXED (5cea60b)

Const string concatenation (`"a" + "b"`) was emitted as `@S = constant ptr
inttoptr(i64 0 to ptr)` — null — because:

1. `rewrite_plus_concat` (string_concat.rs) only rewrote `Add → Concat` in function
   bodies (Definition, Transaction, Export), NOT in `TopLevel::Constant` values.
   So a const `"a" + "b"` stayed as `BinaryOp(Add, …)`.
2. The constant-global emitter (mod.rs) had no arm for `BinaryOp(Concat)` — it fell
   through to the default `"0"` → `inttoptr(i64 0 to ptr)` → null.

Fix:
- `string_concat.rs`: add `TopLevel::Constant` to `rewrite_plus_concat` so const
  string concatenations are rewritten to `Concat`.
- `mod.rs`: add a `Concat` arm to the constant-global `val_str` match that folds the
  concat to its literal via `fold_string_concat`, then interns it as `@str.N`.
- `mod.rs`: add a `Concat` arm to `collect_strings_expr` that folds the concat to its
  literal so the interned `@str.N` exists.
- `mod.rs`: add `fold_string_concat` helper that recursively folds a concat chain to
  its literal text.

Minimal repro (now works):
```briev
const S: String = "hello\n" + "world";  // was segfault, now len=11
const S: String = "a" + "b" + "c";      // now works
```

Verified: briev-infer 5/5, IR verifier 159 valid/0 invalid (tier1), gate tests pass.
`a1_loader.bv` now uses the concat form (2abba9b).
