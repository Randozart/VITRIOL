# Briev defect analysis — fix and merge notes

**Date:** 2026-12-12 21:10
**Mode:** RESEARCH (read-only; nothing but markdown touched)
**Pin:** `briev-lang` `191bcc23d` (the `briev-infer/toolchain.toml` pin).
**Companion reports (repros):** `2026-12-12-2010` (local array ⇒ invalid IR),
`2026-12-12-2025` (`main` + callee ⇒ silent no-op), `2026-12-12-2045` (`println!`
literal-first drops args).

**What this note adds:** the *code paths* behind each defect, the evidence from the
emitted IR, the smallest experiment that confirms each hypothesis, the invariants to
pin so they cannot come back, and where the tests go. Hypotheses are labelled as such —
this note never rebuilt the compiler, so nothing here is a "proven cause" unless the
section says so.

---

## 0. Method and its limits

Read: `src/analysis/{defn_liveness,lifecycle,needs_state_projection,export_abi}.rs`,
`src/backend/llvm/{emit_toplevel,emit_expr,emit_stmt,builder,context}.rs`,
`src/plugin/print_plugin.rs`, `config/syscall-table.toml`.

Ran (read-only probes, scratch dirs only): 20 small `.bv` programs through
`brievc build`, `--llvm`, `--keep-all-defns`, plus one `brievc test` pass over
`briev-infer/src`.

**Not done:** rebuilding the compiler, adding debug prints, or reading the state-projection
call graph end to end. Where that matters it is called out, with the one command an owner
can run to settle it.

---

## 1. Defect D1 — a second top-level `defn` makes `main` a silent no-op

### Repro (6 lines; the *uncalled* helper is the point)

```briev
defn dead(x: Int) [x >= 0][term == x] -> Int { term x; };
defn main() [true][term >= 0] -> Int {
    println!("u1 works");
    endprogram 0;
};
```

`brievc build` succeeds. `./u1` prints nothing and exits 0. `brievc test` fails with
`multiple definition of '_start'`.

### The discriminator is *any second defn*

| probe | helper relationship | result |
|---|---|---|
| `u1` | second defn **never called** | silent |
| `u2` | `export defn`, never called | silent |
| `u3` | `export defn`, called | silent |
| `n1` | `defn id`, called | silent |
| `m1`/`m2`/`m3`/`r1` | helpers with loops / recursion / globals | silent |
| `p1`,`q1`,`q2`,`r2`,`r3`,`p4c` | **no second defn** | run correctly |

So "callee" was the wrong word in the earlier report: **the mere presence of a second
top-level definition** is what breaks it. That also explains the coverage hole —
`grep -l "defn main" tests/tier1/*.bv | wc -l` → `1`, and that file has no second defn.

It is not liveness-gated: `--keep-all-defns` still prints nothing.

### Evidence from the emitted IR (this part is proven)

Failing `u1.ll`:

```
228: @str.34 = private unnamed_addr constant … c"u1 works\00"
231: define void @init_state(ptr … %state)   {  ; two stores, ret
239: define i32 @main(i32 %argc, ptr %argv)  {  ; the hosted wrapper
```

The string constant exists, but there is **no `@__briev.script.main` and no `@dead`** —
the Briev body was emitted nowhere. Working `p1.ll`, by contrast:

```
4178: define i64 @__briev.script.main(ptr … %state)
4226: define void @init_state(ptr … %state)   ; has __briev_region_suspend/restore
4271:   %t13 = call i64 @__briev.script.main(ptr %state)
```

Also: `u1`'s `%State` has **one** field (`i64`), `p1`'s has **two** (`i8` + `i64`) and is
wrapped in region suspend/restore. The state shape differs, which is the thread to pull.

### Causes found — proven, 2026-12-12 22:00 (fix shipped as `briev-lang 6c859e0ed`)

The gate is **not** `definition_symbol`. It is the script classifier:

`src/plugin/script_plugin.rs` → `is_script_style()`:

```rust
!has_node_or_txn && !has_other_defn && !has_explicit_entry(program)
```

A module with `main` **plus any other defn** was therefore not a script, so no
`script_main` one-shot node was synthesized, liveness had no roots, and the `main` body
was never emitted. `BRIEV_DEBUG_LIVENESS=1` shows it without any rebuild:

```
p1  (main only)          liveness roots (1): ["script_main"]
u1  (main + helper)      liveness roots (0): []          <- before the fix
u1  after the fix        roots ["script_main"], binary prints "u1 works"
```

The clause is **not accidental**: it exists for issue #209 (2026-12-05), where a library of
`export defn`s plus file-scope `const`s synthesized a `script_main` that then collided with
the importing program's own `node main`. It is correct for a unit **without** `main` and
wrong for one **with** it — and both shapes were indistinguishable under the old predicate.

The shipped predicate splits them: with `defn main` present only a node/txn or an explicit
`entry!` disqualifies; without `main`, a non-main defn still disqualifies.

`definition_symbol` (`emit_toplevel.rs:5237-5246`) was a red herring: its
`defn_needs_state` conjunct is downstream of liveness, so a dead `main` never reached it.
Gate `--keep-all-defns` failing to help was the clue — liveness, not emission gating.

### Why no diagnostic fired

`src/analysis/defn_liveness.rs:22-27` documents a **soundness net**: the backend scans the
final IR for calls to program defns not marked live and fails the compile. But the entry
itself is not covered — a `defn main` that is dropped is not "a call to a dead defn", it is
*the absence of one*. That gap is why this fails silently.

### Fix options

- **A (preferred, smallest).** Make the script-entry decision explicit and independent of
  state analysis: `name == "main" && !self.ctx.is_shared_lib`
  (plus "there is a top-level `defn main`"), and ensure the State struct is built from
  every live defn's needs regardless of which let-class set is used. The state map then
  stops being a proxy for "is the entry".
- **B (defensive, orthogonal).** Never drop a definition silently: if the symbol would
  collide with a compiler-generated symbol, rename the *generated* one, and assert in the
  soundness net that **if a top-level `defn main` exists, its symbol is defined and the
  hosted entry calls it**.

A and B are complementary; A fixes the cause, B fixes the class.

### Tests to add

Rust (precedent: `src/backend/llvm/crash_regressions.rs`, `src/backend/llvm/tests.rs`):

```
main_with_unrelated_defn_still_runs        — u1 shape; assert module has __briev.script.main
main_with_called_helper_runs               — n1 shape
main_symbol_never_collides_with_hosted     — assert no bare `@main` definition for the Briev body
defn_main_dropped_is_a_compile_error       — the net, once B lands
```

Golden (tier1 style, `tests/tier1/<name>.bv` + `.golden`): `main_calls_helper.bv` printing
a line. This is the missing coverage that let the defect ship.

---

## 2. Defect D2 — a local fixed-size array produces invalid IR

### Evidence (proven; the verifier names it)

`p4b.ll` around the reported line:

```llvm
%t0 = alloca [8 x float]
%t1 = bitcast i32 1069547520 to float
%t3 = load [8 x float], ptr %t0, align 8        ; the aggregate VALUE
%t5 = getelementptr [8 x float], ptr %t3, …     ; GEP on a value, not a pointer
store float %t1, ptr %t5
```

`brievc`'s own message: *`%t3` is defined as `[8 x float]` but this instruction uses it as
`ptr`* … *this is a compiler defect, not a mistake in your program*. Read-only locals fail
too (`p4e`), so it is not about stores.

### Localized path (strongly indicated)

`src/backend/llvm/emit_expr.rs:911` (`HirExprKind::Index`) emits the receiver once
(`emit_hir_operand`) and passes the **register** to
`emit_index_with_obj` (`src/backend/llvm/emit_expr.rs:3644`), which dispatches over masks,
tier-2 `At`, struct images, heap seqs. The address helper for identifiers already exists:
`emit_addr_of_identifier` (`src/backend/llvm/emit_expr.rs:596`).

Hypothesis: for an lvalue index the emitter needs the **place** (the alloca slot), but the
generic operand path yields the **value** — which for an aggregate means
`load [N x T], ptr %alloca`. Globals are unharmed because `@g` is already a pointer, which
is exactly the pattern in the probe matrix (global array OK, local array broken).

Fix: index lowering must take an address, not an operand value. Where the receiver is an
identifier bound to a local aggregate, use `emit_addr_of_identifier`; where it is a
struct image/list slot, keep the current place logic. The invariant: **a GEP's base is an
alloca/GEP/parameter pointer, never the result of loading an aggregate**.

### Tests

Golden: `local_array_read_only.bv` (`p4e`), `local_array_index_write.bv` (`p4b`),
`local_array_foreach_write.bv` (`p4a`); keep `global_array_foreach_write.bv` (`p4c`) as a
regression pin. Rust: an IR-shape assertion that no `getelementptr` in the module takes a
`load` result as its base.

Note: D2 is *loud* (the IR verifier rejects the module, and `ir-verify.yml` exists in CI),
which is why it ranks below D1.

---

## 3. Defect D3 — `println!` with a literal first argument drops the rest

### This one is documented behaviour, not a lowering bug

`src/plugin/print_plugin.rs:12-24` states the contract — two forms:

- `print!("literal {0} {1}", a, b)` — Rust-style format string;
- `print!(value)` / `println!(value)` — the legacy single-value form.

A literal first argument is the **format path**: `expand_format` parses `"A "`, finds no
placeholder, consumes zero arguments, and prints only the literal — the surplus is silently
discarded (with a stderr warning nobody reads). Probe matrix (§`s3`): literal-first
truncates; variable-first prints everything; a pre-built `String` prints correctly.

Rust's own `println!` "uses the same syntax as `format!`" for *every* call
(<https://doc.rust-lang.org/std/macro.println.html>), so the two-form split is what makes
Briev surprising here.

### Fix options

- **A.** Treat a string-literal first argument as a format string, always (Rust-compatible):
  `println!("x ", 42)` works, `println!("x")` still works, and `{` needs `{{`. A literal
  containing no placeholder and no surplus args is unchanged, so this is
  behaviour-compatible for every correct program.
- **B.** Keep the two forms but make surplus arguments a **warning** at minimum (the format
  form already warns on surplus, per the same header) — or an error. Silent truncation is
  the one outcome that must not survive; logs are how the *other* defects were found.

### Tests

```
println_literal_first_then_arg.bv        — println!("a ", 1 as String) → "a 1"
println_literal_first_then_string.bv     — println!("a ", s, " b")
println_surplus_arg_warns               — Rust test in src/backend/llvm/tests.rs (precedent:
                                           test_println_out_of_range_placeholder_errors, :9386)
println_built_string.bv                  — regression pin for the single-value form
```

---

### Status (2026-12-12 22:30)

**D2 fixed in `8ba41b4b6`.** The confirmed cause is narrower than "the index dispatch is
tangled": the *operand* for a local aggregate is `load [N x T], ptr %alloca`, and the index
branch GEPs that value. Two call sites needed the fix — the read path
(`emit_index_with_obj`'s vector branch) and the store path (`emit_assign_statement`'s
`Index` arm) — and one helper (`index_base_address`) now substitutes the binding slot for
caller-scoped local aggregates only. `158/158` tier1 modules pass the IR verifier and the
corpus is `55 passed, 0 failed`.

**D3 fixed in `8d41f4ba0`.** The chosen shape is the error (Rust-compatible), not the
warning: an unused argument is a programming mistake whose old symptom (nothing printed)
is indistinguishable from a legitimately empty value.

**D1 fixed in `6c859e0ed`** (see §1).

All three are pinned by tier1 goldens plus Rust tests; see the plan's outcome section for
the command-by-command verification.

## 4. Merge path (what "fixed and merged" looks like here)

- **Golden tests** live in `tests/tier1/<name>.bv` with a sibling `<name>.golden`;
  `brievc test <file|dir>` compiles and compares stdout (this is what `briev-infer` uses).
  That is the cheapest place for all three regressions from the language side.
- **Rust-level tests**: `src/backend/llvm/tests.rs` (unit) and
  `src/backend/llvm/crash_regressions.rs` (IR-shape regressions) — D1 and D3 belong in the
  former, D2's IR-shape assertion in the latter.
- **CI** (`.github/workflows/`): `ci.yml`, `ir-verify.yml`, `closed-region-proof.yml`,
  `memory.yml`, `stress-nightly.yml`, `verification-nightly.yml`, `fuzz.yml`,
  `native-release-candidate.yml`. D2 is already covered by the IR verifier; D1 is not
  covered by anything, because the build succeeds — a *runtime* golden is mandatory.
- **Rules that bind the fix** (`AGENTS.md`): the Operating Contract ("correct for **all**
  programs … 'probably fine' is a critical failure"); Golden Rule 1 CONTRACT-FIRST; Golden
  Rule 2 MAXIMUM EFFICIENT DEFAULT (a fix must not require a keyword); Golden Rule 3, the
  `--no-stdlib` dividing line; the architecture-pillar rule "does this add knowledge the
  compiler must carry forever, or push it into config/stdlib".
- **Pin discipline**: `briev-infer/toolchain.toml` holds `commit = "191bcc23d…"`. After a
  fix lands, bump the pin and re-run `brievc test src` there — that is the downstream
  acceptance for all three.

## 5. Priority and effort

| defect | severity | why | rough shape |
|---|---|---|---|
| **D1** | **critical** | silent success; every factored program | entry-symbol decision + state-map independence; one gate in the soundness net |
| **D2** | high | invalid IR, but loud; blocks any local buffer | index lowering must take a place, not a value |
| **D3** | medium | silent data loss in logs; workaround trivial | one branch in `print_plugin.rs`, plus a warning |

Do D1 first: it is the only one that produces a *broken binary that reports success*, and
it is the one that makes the other two harder to find.

## 6. Open questions for the owner

1. **D1 fix shape:** is "script entry" the right concept at all (vs. "every hosted program
   gets a generated entry that calls `main` by name")? If the latter, the `needs_state`
   coupling disappears by construction.
2. **Should `defn main` be rooted unconditionally in `defn_liveness`?** Its root list
   (`src/analysis/defn_liveness.rs:10-27`) does not name `main`; that is either an
   intentional gap covered elsewhere or the bug itself.
3. **D2:** is a local fixed array *meant* to be an `alloca [N x T]`, or a `Ptr<T>` payload
   (the `bootstrap.bv` `Slice<T>` shape)? That decides whether the fix is "GEP the alloca"
   or "materialise a slice".
4. **D3:** adopt Rust's always-format semantics (A), or keep two forms with a surplus-arg
   diagnostic (B)? Both are defensible; the current silence is not.

## 7. Citations

Local (`briev-lang`):
- `src/backend/llvm/emit_toplevel.rs:5237-5246` — `definition_symbol`, the `needs_state`
  conjunct.
- `src/backend/llvm/context.rs:134` — `defn_needs_state: HashMap<String, bool>`.
- `src/analysis/export_abi.rs:34` — `compute_defn_needs_state`.
- `src/analysis/needs_state_projection.rs:111` — projection over the **plain** let set.
- `src/analysis/defn_liveness.rs:10-27` — the root list (no `main`) and the soundness net.
- `src/analysis/lifecycle.rs:1-22, 95-135` — the termination walk and its diagnostic text.
- `src/backend/llvm/emit_expr.rs:911` (Index), `:3644` (`emit_index_with_obj`), `:596`
  (`emit_addr_of_identifier`).
- `src/plugin/print_plugin.rs:1-24` — the two print forms, stated as the contract.
- `config/syscall-table.toml` — unrelated here, but the model for "a row, not an intrinsic".
- `tests/tier1/` (goldens), `src/backend/llvm/tests.rs:9386` (println test precedent),
  `src/backend/llvm/crash_regressions.rs` (IR-shape precedent), `.github/workflows/*.yml`.

Emitted artifacts (produced this session, scratch only): `p1.ll` (works: `@__briev.script.main`
at :4178, 2-field State, region suspend/restore), `p4b.ll` (invalid aggregate GEP at :4579),
`u1.ll`/`n1.ll` (string constant present, **no** script symbol, hosted `@main` only).

Web: <https://doc.rust-lang.org/std/macro.println.html> — "This macro uses the same syntax
as `format!`", i.e. a literal is always a format string. (One fetch; everything else above
is local evidence.)
