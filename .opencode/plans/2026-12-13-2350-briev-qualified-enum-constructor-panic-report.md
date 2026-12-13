# D5 — qualified enum-variant constructor panics the compiler inside `impl` blocks

**Date:** 2026-12-13 23:50
**Found by:** briev-infer A1.2 (`src/a1_backend.bv`), the Backend-trait program.
**Compiler:** briev-lang main (`c6e43fb7d` era, release binary).

## Symptom

Building `a1_backend.bv` with `Result.Ok(...)` (the qualified constructor,
proven in `tests/tier1/enum_import_smoke.bv` **inside a node body**) inside an
`impl RefBackend { ... }` block panics the compiler:

```
thread 'main' (2941028) panicked at src/backend/llvm/emit_expr.rs:5834:13:
method call '.Ok()': no member 'Ok' on ''
```

The qualified `Result.Ok(v)` is being lowered as a **method call `.Ok()` with
an empty receiver** — i.e. the `Result.` prefix is dropped and `Ok(v)` is
resolved against an unnamed type. In a node body the same spelling resolves
against the imported enum (P1-3, qualified payload constructor) and works.
In an `impl`-block body the resolution loses the enum name and panics instead
of diagnosing.

## Minimal repro

```briev
import { Result, unwrap, is_ok } from "std/result";

trait T {
    defn go(me: Self) -> Result<Int, Int>;
};
type X: T {};
impl X {
    defn go(me: X) -> Result<Int, Int> {
        term Result.Ok(0);   // panics: emit_expr.rs:5834
    };
};
```

## Workaround (used in a1_backend)

The bare constructor `Ok(v)` — documented as first-class in
`lib/std/result.bv` ("constructors (`Ok(v)`/`Err(e)`) are first-class
expressions") — works in both node bodies and impl blocks:

```briev
term Ok(0);
```

With the bare form, `a1_backend` builds and passes its golden
(6/6 `brievc test src`).

## Why it matters

The panic is a **soundness defect**: two spellings of the same documented
constructor (`Result.Ok(v)` vs `Ok(v)`) compile differently — one works, the
other crashes the compiler. A user migrating a node body into an `impl` block
(or writing a trait impl against any stdlib enum) hits a panic instead of a
diagnostic. The fix belongs in the frontend/impl-body resolution: when a
qualified variant constructor's qualifier names an imported enum, bind the
variant to that enum's payload constructor instead of emitting a bare method
call. (If the bare-vs-qualified distinction is intentional, at minimum the
qualified form in impl bodies should be a **compile error**, not a panic.)

## Status

- **WORKED AROUND** in `briev-infer/src/a1_backend.bv` (bare `Ok(...)`).
- **OPEN** as **briev-lang issue #239** — no fix committed yet. Candidate
  for the next compiler grind; pin with a tier1 fixture
  `qualified_enum_ctor_in_impl.bv` that compiles `Result.Ok(0)` inside an
  `impl` block.
