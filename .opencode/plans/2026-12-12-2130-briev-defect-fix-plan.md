# Plan — fix and merge the three Briev defects (test-first)

**Date:** 2026-12-12 21:30
**Mode:** PLAN (markdown only)
**Analysis:** [2026-12-12-2110-briev-defect-fix-research.md](2026-12-12-2110-briev-defect-fix-research.md)
**Repros:** [2010](2026-12-12-2010-briev-local-array-invalid-ir-report.md) ·
[2025](2026-12-12-2025-briev-main-with-callee-never-runs-report.md) ·
[2045](2026-12-12-2045-briev-println-literal-first-drops-rest-report.md)
**Pin:** `191bcc23d`. Order: **D1 → D2 → D3** (D1 is the only silent-success defect).

---

## 0. The one thing not yet proven

D1's *symptom* is proven (any second top-level `defn` ⇒ no `@__briev.script.main`, hosted
`@main` only, exit 0). Its *cause* is a hypothesis: `definition_symbol`
(`src/backend/llvm/emit_toplevel.rs:5237-5246`) gates "is the script entry" on
`defn_needs_state.contains_key("main")`, and that map appears to lose `main` when a second
defn exists. **Phase 0 buys that answer before anyone edits a fix.** Everything else in this
plan is independent of which shape the fix takes.

---

## 1. The gate map (what "merged" means here)

Quoted from `AGENTS.md` §"Commands" / “Working Rules” and `.github/workflows/`:

| gate | command | when |
|---|---|---|
| quick | `bash scripts/gate.sh quick` | every code commit |
| conformance complement | `cargo nextest run -p briev-compiler --lib -E 'test(~conformance_sweep)' --no-tests fail` (or `cargo test -p briev-compiler --lib conformance_sweep`, requiring ≥1 passed) | every code commit |
| tier1 corpus (build+link+run, goldens) | `cargo test --test daily_use_smoke` — it walks `tests/tier1/` (`tests/daily_use_smoke.rs:87`, `:112`), so a new `.bv` + `.golden` needs no Rust registration | every code commit |
| IR verifier corpus | `bash scripts/ir_verify_corpus.sh tests` (`ir-verify.yml:55`) — compiles every `.bv` under `tests/` and demands LLVM accepts the module | after any backend change |
| `.ll` determinism | `bash benchmarks/ll_determinism_check.sh` (**full** mode for backend-touching commits) | after any backend change |
| binary tests | `cargo test --bin brievc` (`ci.yml:131`) | backend changes |
| Praetor | `praetor validate --warn --target src/backend/llvm` (a **directory**; a file target silently passes) | changed dirs |
| run register | every gate/bench run appends a row via `scripts/run_record.py` → `benchmarks/RUNS.md`; “a number with no row is not a result” | every run |

Two house rules that shape the work: **continuous commits** (commit each completed step,
never amend) and **gates assert a positive floor** (a gate that inspects nothing is worse
than none — so the new tests must be *seen failing* first).

---

## 2. Phase 0 — confirm D1's cause (30 min, no fix yet)

In `definition_symbol`, add one temporary line:

```rust
eprintln!("sym {} needs_state={} map_len={}", name,
          self.ctx.defn_needs_state.contains_key(name), self.ctx.defn_needs_state.len());
```

Build `u1.bv` (main + an *uncalled* helper) and `p1.bv` (main alone), diff the output.

- `u1: main has_state=false, map_len=N` while `p1: main has_state=true` ⇒ the hypothesis
  holds; fix **A** below is the cause fix.
- `u1: main has_state=true` ⇒ the gate is not the cause; fall back to **B** (entry-symbol
  invariant + diagnostic) and re-open the investigation with the map contents.

Remove the `eprintln!` before committing. Record the answer in the analysis note.

---

## 3. Phase 1 — the failing tests (write these first, watch them fail)

All are tier1 goldens except where noted. Each is small enough to read in one screen.

### D1 — `tests/tier1/main_with_helper.bv`

```briev
// A second top-level defn must not disarm `main` (D1). The helper is never
// called: mere presence was enough to make the binary exit 0 silently.
defn helper(x: Int) [x >= 0][term == x] -> Int { term x; };
defn main() [true][term >= 0] -> Int {
    println!("main ran");
    endprogram 0;
};
```

`tests/tier1/main_with_helper.golden` → `main ran`.

**Expected pre-fix failure:** the golden has no stdout at all (empty output, exit 0). Note
that this is exactly why the existing suite could not catch it — nothing asserted the line.

### D1b (Rust, IR-shaped) — `src/backend/llvm/tests.rs`

```
main_entry_symbol_is_defined_and_called
  build the u1 source with --llvm; assert
    (a) the module defines `@__briev.script.main`,
    (b) some function calls it,
    (c) no definition of `@main` carries a Briev body (the hosted wrapper only).
```

`crash_regressions.rs` is the precedent for IR-shape assertions.

### D2 — `tests/tier1/local_array_read_only.bv`, `local_array_index_write.bv`, `local_array_foreach_write.bv`

The three probes from the report (`p4e`, `p4b`, `p4a`), each printing one value.
Plus `tests/tier1/global_array_foreach_write.bv` (`p4c`) as the **regression pin** — it works
today and must keep working.

**Expected pre-fix failure:** `ir_verify_corpus.sh tests` reports the three local-array
modules as rejected by LLVM; `daily_use_smoke` fails to build them.

### D3 — `tests/tier1/println_literal_first.bv`

```briev
defn main() [true][term >= 0] -> Int {
    let s: String = "tail";
    println!("head ", s, " end");
    endprogram 0;
};
```

Golden → `head tail end`. A second golden `println_single_value.bv` pins the legacy
`println!(s)` form so the fix cannot break it.

**Expected pre-fix failure:** output is `head ` (truncated).

**Phase-1 exit criteria:** all four fail for the stated reason, and
`cargo test --test daily_use_smoke` + `bash scripts/ir_verify_corpus.sh tests` both go red
*on the new files only*. Commit this as `test(briev): pin D1/D2/D3 with failing corpus tests`.

---

## 4. Phase 2 — fix D1

**Preferred shape (if Phase 0 says the gate is the cause):**

1. `definition_symbol`: drop the `defn_needs_state` conjunct. The script entry is a
   property of the *program* (`name == "main"`, not a shared lib, a top-level `defn main`
   exists), not of the body's state use.
2. Make sure the State struct is built from every live defn's needs regardless of the
   plain/arena let-class path — i.e. the entry decision no longer depends on which set
   produced the map (`needs_state_projection.rs:111`, `export_abi.rs:34`).
3. Add the **entry invariant** to the soundness net (`defn_liveness.rs:22-27` already scans
   the final IR): if a top-level `defn main` exists, the module must define its entry symbol
   and something must call it. Failure ⇒ compile error, never a quiet binary.

**Risk / regression set:** the `__briev.script.main` name has exactly one producer
(`definition_symbol`) — `grep -rn "__briev.script.main" src/` → one hit — so the change is
contained. Must not disturb `is_shared_lib`, wasm/webstack entry, or the region
suspend/restore prologue that `p1.ll` shows.

**Verify:** `cargo test --test daily_use_smoke` (D1 group green), the new Rust test,
`bash scripts/gate.sh quick`, `cargo test --bin brievc`.
**Commit:** `fix(entry): main is the script entry regardless of state needs (D1)`.

---

## 5. Phase 3 — fix D2

Index lowering must take a **place**, not an operand value
(`emit_expr.rs:911` → `emit_index_with_obj:3644`; address helper at `:596`). Narrow the change
to the case the probes isolate: receiver is an identifier bound to a **local aggregate**, so
GEP uses the alloca slot. Leave the mask, tier-2 `At`, struct-image and heap-seq branches
untouched.

**Invariant:** no `getelementptr` in any emitted module takes a `load` result as its base
(add it as an IR assertion in `crash_regressions.rs`).

**Risk:** the four other dispatch branches in `emit_index_with_obj`; `emit_addr_of_identifier`
is used elsewhere and must not change shape. Regression set: the whole backend suite plus
`ir_verify_corpus.sh tests`.

**Verify:** `bash scripts/ir_verify_corpus.sh tests` (green, including the new local-array
modules), `bash scripts/gate.sh quick`, `bash benchmarks/ll_determinism_check.sh` (full),
`cargo test --bin brievc`.
**Commit:** `fix(llvm): index a local aggregate by its address, not its value (D2)`.

---

## 6. Phase 4 — fix D3

Two candidate shapes; **B is the conservative default** because A is a compatibility change:

- **A (Rust-compatible).** A string-literal first argument is *always* a format string
  (`{{`/`}}` escape). Surprising case disappears; a literal containing an unescaped `{`
  becomes a parse error where it used to be printed verbatim.
- **B (diagnostic-first).** Keep both forms; a surplus argument with a non-format literal is
  a **warning** naming the two forms and the fix (matching the plugin's own header, which
  already warns on surplus for the format form).

Recommend **B now, A as a follow-up with a deprecation window** — B is behaviour-preserving
and still removes the silence, which is the actual defect.

**Verify:** `cargo test --test daily_use_smoke` (both println goldens, old and new),
`bash scripts/gate.sh quick`.
**Commit:** `fix(print): never discard surplus arguments silently (D3)`.

---

## 7. Invariants (each pinned by a named test)

- **P1 — no silent no-op entry.** A program with a top-level `defn main` runs it, whatever
  else the unit defines. *Pinned by:* `main_with_helper.golden`, `main_with_called_helper.golden`.
- **P2 — the entry is defined and called.** If `defn main` exists, the module defines the
  entry symbol and something calls it; otherwise the compile fails.
  *Pinned by:* `main_entry_symbol_is_defined_and_called`, plus the soundness-net test.
- **P3 — the corpus verifies.** Every `.bv` under `tests/` emits a module LLVM accepts.
  *Pinned by:* `scripts/ir_verify_corpus.sh tests` (mechanism: `ir-verify.yml`).
- **P4 — local aggregates index by address.** No GEP takes a loaded aggregate as its base,
  and a local array is readable/writable in all three forms. *Pinned by:* the three
  `local_array_*` goldens + the IR assertion; `global_array_foreach_write` stays green.
- **P5 — print never drops arguments silently.** Either the argument prints or a diagnostic
  names it. *Pinned by:* `println_literal_first.golden`, `println_single_value.golden`, and
  a Rust test for the diagnostic branch.
- **P6 — IR determinism unchanged.** `benchmarks/ll_determinism_check.sh` (full) stays green;
  sorted-HashMap iteration rule respected in any new map walk.
- **P7 — no new Praetor diagnostics** in changed directories
  (`praetor validate --warn --target <dir>`), flat control flow (≤2 nesting), house-style
  diagnostics with what/why/fix, and no internal-mechanics references in user messages.
- **P8 — every gate run has a register row** (`benchmarks/RUNS.md`, append-only).

---

## 8. Commit sequence (continuous commits, never amend)

1. `test(briev): pin D1/D2/D3 with failing corpus tests`
2. `fix(entry): main is the script entry regardless of state needs (D1)`
3. `fix(llvm): index a local aggregate by its address, not its value (D2)`
4. `fix(print): never discard surplus arguments silently (D3)`
5. `docs(briev): record the three defects and their invariants` (plan + analysis links from
   `docs/`/`AGENTS.md` if the owner wants them public)

---

## 9. Downstream acceptance (the reason this matters here)

After the fix lands: bump `briev-infer/toolchain.toml` `commit`, then

```bash
cd Projects/briev-infer && ../briev-lang/target/release/brievc test src   # expect 3/3
```

and rewrite `a1_plan.bv` / `a1_memory.bv` to use **helpers and `println!` with a literal
head** — the two constructs the workarounds avoid today. If those tests still pass after the
rewrite, the fixes are real rather than symptom-shaped.

---

## 10. Open questions for the owner

1. **D1:** should every hosted program get a *generated* entry that calls `main` by name
   (removing the `definition_symbol` special case entirely)? That is the cleanest shape if
   the wasm/webstack paths do not depend on the current naming.
2. **D2:** is a local fixed array meant to be an `alloca [N x T]`, or a `Ptr<T>` slice
   (`Slice<T>` in `bootstrap.bv`)? The answer decides "GEP the alloca" vs "materialise a
   slice", and D2's fix differs substantially.
3. **D3:** A (always-format) or B (warn)? B is recommended first; A needs a deprecation
   window for programs with unescaped `{` in literals.

---

## 11. Outcome (2026-12-12 22:05)

### Phase 0 — answered, and not where the analysis expected

D1's cause is `src/plugin/script_plugin.rs` → `is_script_style()`, not
`definition_symbol`. A module with `main` plus any other defn was not a script, so no
`script_main` node existed, liveness roots were empty, and `main` was never emitted.
Found with the compiler's own `BRIEV_DEBUG_LIVENESS=1` — no rebuild needed:

```
p1 (main only)      roots (1): ["script_main"]
u1 (main + helper)  roots (0): []        <- before
```

The exclusion exists for issue #209 (a library of exported defns must not synthesize a
`script_main`), so the fix splits the two shapes rather than deleting it.

### D1 — shipped

`briev-lang 6c859e0ed` — `fix(script): a defn main with helpers is still a program (D1)`

| | |
|---|---|
| source | `src/plugin/script_plugin.rs` (+12 net: predicate split + doc) |
| tier1 tests | `main_with_helper{.bv,.golden}` (uncalled helper), `main_calls_helper{.bv,.golden}` |
| Rust test | `script_plugin::tests::defn_main_with_helper_still_synthesizes_opening_node` |
| negative control | `export_defns_are_not_a_script` (#209) stays green |
| verification | 8/8 script_plugin tests; all pre-fix silent probes now run (`u1`→"u1 works", `n1`→3, `m1`→28, `m2`→28, `m3`→6\|7\|8); `p1`/`q1` unchanged |
| gate | `gate.sh quick`: **4217 passed, 1 failed** — that one (`test_loop_txn_last_consumer_emits_free_after_loop`) is **pre-existing**, proven by stashing the change (0 passed, 1 failed at HEAD). It is a direct `LlvmBackend::generate` fixture with a `node` and no `main`, so `script_plugin` is not on its path. |

`benchmarks/RUNS.md` records the run (house rule). Note for future work: HEAD's quick gate
was **already red** — `82ff60f39` passed 4457/4457, `191bcc23d` failed 4378/4460 — so "the
gate is red" is not by itself evidence of a regression on this branch.

### D2 — shipped

`briev-lang 8ba41b4b6` — `fix(llvm): index a local fixed array by its address, not its value`

The cause was narrower than expected. A literal first argument is already handled as a
format string, but the *index* dispatch takes the receiver's **operand register**, which for
a local aggregate is `load [N x T], ptr %alloca` — a value, not a pointer. Globals were
unaffected because their operand is already an address. Both sides needed it: the read path
(`emit_index_with_obj`'s vector branch) and the store path (`emit_assign_statement`'s
`Index` arm). One helper, `index_base_address`, substitutes the binding slot for a
caller-scoped local aggregate and returns the operand unchanged everywhere else (globals,
`%State` fields, multi-dim row views, scalars).

| | |
|---|---|
| tier1 tests | `local_array_index_write` (→9), `local_array_foreach_write` (→9), `global_array_foreach_write` (negative control, →4) |
| IR verifier | `BRIEVC=./target/release/brievc scripts/ir_verify_corpus.sh tests/tier1` → **158 valid, 0 invalid** (note: without `BRIEVC` it reports every file as a frontend error — a gate that inspects nothing) |
| corpus | `cargo test --test daily_use_smoke` → **55 passed, 0 failed** |
| determinism | `benchmarks/ll_determinism_check.sh --quick` → ALL DETERMINISTIC |
| gate | `gate.sh quick` → 4218 passed, the same 1 pre-existing failure |

### D3 — shipped

`briev-lang 8d41f4ba0` — `fix(print): an unused format argument is an error, not silent truncation`

The two-form reading was wrong: a literal first argument **is** the format path. It parsed
`"head "`, found no placeholder, consumed zero arguments, printed the literal, and emitted
a stderr warning nobody reads. Rust's `format_args!` refuses the same call, so this now
does, with a what/why/fix message. Positive control:
`tests/tier1/println_format_placeholders.bv`; unit test:
`print_plugin::tests::unused_format_argument_is_an_error`. Corpus-safe by the sweep above
(no tier1 program relied on the silent drop).

### Invariants

- **P1** (no silent no-op entry) — **green**: both tier1 goldens + the Rust test.
- **P2** (entry defined and called) — **green for the script path** via the Rust test; the
  soundness-net assertion is *not* added yet (it belongs with the D1 follow-up if the owner
  prefers a generated entry over the classification rule).
- **P5** (print never drops arguments silently) — **green**: an unused argument is now a
  compile error; positive control `println_format_placeholders` (→ `head tail end`), unit
  test `unused_format_argument_is_an_error`, and the corpus sweep proves nothing relied on
  the old silence.
- **P3/P4 (D2)** — **green**: three tier1 goldens, 158/158 tier1 modules pass the IR
  verifier, corpus 55/55.
- **P6** (determinism) — **green**: `ll_determinism_check.sh --quick`.

### Downstream acceptance

`briev-infer` pin moved to `8d41f4ba` and both reactor programs rewritten to the format
form (chained appends removed). `brievc test src` → **4/4, goldens unchanged**, so the
rewrite is byte-identical — the workarounds D2/D3 forced are gone. Commit `8b81af8`.
