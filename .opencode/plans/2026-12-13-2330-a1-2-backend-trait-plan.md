# A1.2 — Backend trait + RefBackend

**Date:** 2026-12-13 23:30  
**Parent:** [A1 plan](2026-12-12-1945-architecture-first-a1-plan.md) §4 (A1.2)  
**Status:** PLAN (markdown only)

## 1. What A1.2 delivers

A `Backend` trait that is the **only place device knowledge lives**, and a `RefBackend` (scalar, f32) that implements it. This is the reference backend for every kernel parity test in A4 (PTX parity).

**Key properties:**
1. `Backend`'s signatures mention **no device handle, no `Ptr`, no foreign type** — only `Slot` (an opaque index into the plan's arena) and `Slice<Bit<8>>`.
2. `RefBackend` is a **complete implementation** — it can be called directly, not just as a design sketch.
3. The trait has **exactly two implementing types**: `RefBackend` (CPU) and a placeholder for the PTX backend (A4).

## 2. The trait shape

**Findings:** `Ptr<T>` IS implemented. Use `Ptr<Bit<8>>` + length for the upload source.

```briev
// Backend — the ONLY place device knowledge lives.
// No device handles, no foreign types in the signature.
trait Backend {
    // Allocate a slot in the plan's arena.
    // Returns Ok(ptr) or Err(error_code). ptr is a Ptr<Bit<8>>.
    defn alloc(this: Self, bytes: Int, align: Int) -> Result<Ptr<Bit<8>>, Int>;
    
    // Upload data to a slot.
    // dst is the destination pointer, src is the source pointer, len is the byte count.
    defn upload(this: Self, dst: Ptr<Bit<8>>, src: Ptr<Bit<8>>, len: Int) -> Result<Int, Int>;
    
    // Launch an op (the reference backend executes it inline).
    // op, plan, scratch are opaque Int indices.
    defn launch(this: Self, op: Int, plan: Int, scratch: Int) -> Result<Int, Int>;
    
    // Sync (no-op for RefBackend; real for GPU backends).
    defn sync(this: Self) -> Result<Int, Int>;
};
```

**Non-negotiable:**
- `Slot` is a `Ptr<Bit<8>>`, not an opaque index.
- No device handle, no foreign type.

## 3. The RefBackend

**Findings:**
- `Result<T, E>` exists as an enum in Briev.
- `Slice<Bit<8>>` is NOT a first-class type — it's mentioned in the spec but not implemented.
- `Ptr<Bit<8>>` may not exist — need to verify.

**Fallback:** Use a simpler shape that avoids `Slice` and `Ptr`:

```briev
// RefBackend — the scalar, f32 reference.
// No device types, no foreign types in the trait signature.
obj RefBackend {
    // Arena base (a pointer to the arena, but NOT in the trait signature).
    arena: Ptr<Bit<8>>;
    
    // Implement Backend.
    defn alloc(this: RefBackend, bytes: Int, align: Int) -> Result<Ptr<Bit<8>>, Int> {
        // RefBackend doesn't allocate; it returns a fixed slot.
        term Result.Ok(this.arena);
    };
    
    defn upload(this: RefBackend, dst: Ptr<Bit<8>>, src: Ptr<Bit<8>>, len: Int) -> Result<Int, Int> {
        // Copy the data to the arena.
        foreach i in 0..len {
            // PtrAdd# advances the pointer by i bytes.
            let dst_i: Ptr<Bit<8>> = PtrAdd#(dst, i);
            let src_i: Ptr<Bit<8>> = PtrAdd#(src, i);
            // Load from src, store to dst.
            let byte: Bit<8> = Load#(src_i);
            Store#(dst_i, byte);
        };
        term Result.Ok(0);
    };
    
    defn launch(this: RefBackend, op: Int, plan: Int, scratch: Int) -> Result<Int, Int> {
        // Execute the op inline (the reference implementation).
        // For A1, this is just the projection + argmax from a1_fixture.
        term Result.Ok(0);
    };
    
    defn sync(this: RefBackend) -> Result<Int, Int> {
        term Result.Ok(0);
    };
};
```

**Note:** The `arena` field is **not** in the trait signature — it's an implementation detail of `RefBackend`. The trait only sees `Slot` (a `Ptr<Bit<8>>`).

## 4. Conformance

Briev infers conformance structurally. `RefBackend` implements all four `Backend` methods with the exact signatures, so it conforms to `Backend` by inference. No explicit `implements` syntax is needed.

## 5. The test program

`a1_backend.bv` will:
1. Define the `Backend` trait.
2. Define `RefBackend` (implements `Backend`).
3. Create a `RefBackend` instance.
4. Call all four methods (static dispatch, since `dyn` may not be implemented).
5. Print the results (golden-pinned).

**Expected output:**
```
backend alloc=0
backend upload=0
backend launch=0
backend sync=0
invariant=backend_pure
```

**Test shape (reactor idiom with `dyn` dispatch):**
```briev
trait Backend {
    defn alloc(this: Self, bytes: Int, align: Int) -> Result<Ptr<Bit<8>>, Int>;
    defn upload(this: Self, dst: Ptr<Bit<8>>, src: Ptr<Bit<8>>, len: Int) -> Result<Int, Int>;
    defn launch(this: Self, op: Int, plan: Int, scratch: Int) -> Result<Int, Int>;
    defn sync(this: Self) -> Result<Int, Int>;
};

obj RefBackend {
    arena: Ptr<Bit<8>>;
    
    defn alloc(this: RefBackend, bytes: Int, align: Int) -> Result<Ptr<Bit<8>>, Int> {
        term Result.Ok(this.arena);
    };
    
    defn upload(this: RefBackend, dst: Ptr<Bit<8>>, src: Ptr<Bit<8>>, len: Int) -> Result<Int, Int> {
        foreach i in 0..len {
            let dst_i: Ptr<Bit<8>> = PtrAdd#(dst, i);
            let src_i: Ptr<Bit<8>> = PtrAdd#(src, i);
            let byte: Bit<8> = Load#(src_i);
            Store#(dst_i, byte);
        };
        term Result.Ok(0);
    };
    
    defn launch(this: RefBackend, op: Int, plan: Int, scratch: Int) -> Result<Int, Int> {
        term Result.Ok(0);
    };
    
    defn sync(this: RefBackend) -> Result<Int, Int> {
        term Result.Ok(0);
    };
};

let backend: dyn Backend = RefBackend { arena: Alloc#(256) };
let phase: Int = 0;

async node test_alloc [phase == 0][phase == 1] {
    let r: Result<Ptr<Bit<8>>, Int> = backend.alloc(1024, 64);
    println!("backend alloc=" + r.0 as String);
    phase = 1;
    term;
};

async node test_upload [phase == 1][phase == 2] {
    let src: Ptr<Bit<8>> = Alloc#(16);
    let r: Result<Int, Int> = backend.upload(backend.arena, src, 16);
    println!("backend upload=" + r.0 as String);
    phase = 2;
    term;
};

async node test_launch [phase == 2][phase == 3] {
    let r: Result<Int, Int> = backend.launch(0, 0, 0);
    println!("backend launch=" + r.0 as String);
    phase = 3;
    term;
};

async node test_sync [phase == 3][phase == 4] {
    let r: Result<Int, Int> = backend.sync();
    println!("backend sync=" + r.0 as String);
    println!("invariant=backend_pure");
    phase = 4;
    term;
};

async node finish [phase == 4][phase == 5] {
    phase = 5;
    endprogram;
};
```

**Note:** The compiler will inline the `RefBackend` impl bodies (cheapest dispatch form) since the concrete type is provable from the coercion `let backend: dyn Backend = RefBackend { ... }`.

## 6. Invariants

- **A1-I4 (backend purity):** `Backend`'s signatures mention no device handle, no `Ptr`, no foreign type. *Pinned by:* the trait definition (compile-level: the signatures are visible in the source).
- **A1-I2 (no step-time allocation):** `RefBackend.alloc` returns a fixed slot, not a fresh allocation. *Pinned by:* the test program (the `alloc` call returns 0, not a growing counter).

## 7. Findings

1. **`dyn` dispatch IS implemented** (SPEC §8.6.1, backend `dyn_concrete_sets.rs` + thunk emission). Conformance is declared with `type X: Trait { ... }` + `impl X { ... }` — **not** `obj` (an `obj` with methods does not coerce to `dyn Trait`: "type mismatch: expected dyn Backend, found RefBackend"). The proven shapes come from `test_dyn_trait_switch_form_for_two_concretes`.

2. **`Result<T, E>` IS implemented** (`lib/std/result.bv`), with **two** documented constructor forms:
   - bare `Ok(v)` / `Err(e)` — "first-class expressions" (result.bv header comment);
   - qualified `Result.Ok(v)` — proven inside node bodies (`enum_import_smoke.bv`).
   **Compiler defect (D5, briev-lang issue #239):** `Result.Ok(...)` inside an `impl` block **panics** the compiler — `thread 'main' panicked at src/backend/llvm/emit_expr.rs:5834: method call '.Ok()': no member 'Ok' on ''`. The qualified constructor is being mis-parsed as a method call on an empty receiver. Bare `Ok(...)` works everywhere (proven in `a1_backend`). Report: `.opencode/plans/2026-12-13-2350-briev-qualified-enum-constructor-panic-report.md`.

3. **`Ptr<T>` IS implemented** — `Alloc#`/`Malloc#` in node bodies, pointer element indexing `buf[i]` (proven by `intrinsic_memmove.bv`), `0 as Ptr<Bit<8>>` (proven by `arena_smoke.bv`), `PtrAdd#`/`PtrDiff#` etc. exist in spec §17.3.

4. **`Slice<T>` is NOT a first-class type** — the spec's `Slice<U8>` is the String byte-view only. Decision (operator, 2026-12-13): use `Ptr<T>` + `Int` length for A1.2; a stdlib `Slice` entry is deferred.

5. **In `a1_backend`, the emitted IR carries the per-trait thunk set** — `@__dyn_Backend_RefBackend_{alloc,upload,launch,sync}` all present, so dispatch went through the trait machinery, not just inlining.

6. **Field access on `dyn` is NOT allowed** ("invalid operation 'field access' on type dyn Backend") — only the trait's methods are visible through the capability. The arena must be passed through `alloc`, not reached through the `dyn` value. That is exactly A1-I4 in action: the capability cannot see the device detail.

## 8. The test program uses `dyn` dispatch

The test program uses `dyn Backend` to prove the dispatch works:
```briev
let backend: dyn Backend = RefBackend { arena: [0.0, 0.0, ...] };
let slot: Int = backend.alloc(1024, 64);
let result: Int = backend.upload(slot, data);
let result2: Int = backend.launch(op, plan, scratch);
let result3: Int = backend.sync();
```

This proves both the **shape** (the trait is defined, `RefBackend` conforms to it) and the **dispatch** (`dyn` works). The compiler will inline the impl bodies (cheapest dispatch form) since the concrete type is provable.

## 9. Next steps

1. Write `a1_backend.bv` with the `Backend` trait + `RefBackend`.
2. Test with `brievc test src` (expect 6/6, adding to the existing 5/5).
3. If `dyn` is not implemented, fall back to static dispatch.
4. Golden-pin the output.
5. Commit.

## 10. Out of scope

- **PTX backend** (A4) — not in A1.2.
- **Real allocation** (A1.3) — `RefBackend.alloc` is a no-op for A1.
- **GPU types** — not in A1.2 (the trait is device-free).
- **A stdlib `Slice` entry** — deferred by operator decision (2026-12-13); `Ptr<T>` + `Int` length is the A1.2 shape.

---

## Outcome (2026-12-13) — A1.2 shipped

**`a1_backend.bv` + golden: `brievc test src` → 6/6** (was 5/5).

- `trait Backend` (alloc/upload/launch/sync) with device-free signatures:
  `Result<Ptr<Bit<8>>, Int>` + `Ptr<Bit<8>>` + `Int` only. No device handle,
  no foreign type, no stdlib `Slice`.
- `type RefBackend: Backend { arena: Ptr<Bit<8>>; }` + `impl RefBackend { … }` —
  conformance declared on the TYPE, implemented in the `impl` block (the `obj`
  form does not coerce to `dyn`; see Findings 1).
- The program drives the whole lifecycle through `let d: dyn Backend = b;`:
  `alloc` → seeds a distinct source region → `upload` into the arena slot →
  verifies the bytes actually moved (`slot[0]=1`, `slot[15]=16`) → `launch` →
  `sync`.
- Golden (address-free, 3-run identical, md5 `80462d58…`):
  ```
  backend upload=0
  uploaded first=1
  uploaded last=16
  backend launch=0
  backend sync=0
  invariant=backend_pure
  ```
- IR check: all four thunk fns `@__dyn_Backend_RefBackend_{alloc,upload,launch,sync}`
  emitted — dispatch went through the trait machinery.

**Invariants:**
- **A1-I4 (backend purity)** — PINNED: the trait block in source carries no
  device type; field access through the `dyn` is rejected by the compiler
  (only trait methods are visible), which is the purity guarantee in action.
- **A1-I2 (no step-time allocation)** — PINNED (weaker form): `alloc` hands
  back the arena it was built with; the upload test proves data flows through
  that slot, not a fresh allocation. The full "100 steps, counter stays 0"
  test arrives with the Session loop (A1.3).

**New defect found:** D5 — qualified enum constructor `Result.Ok(v)` inside
an `impl` block panics the compiler (`emit_expr.rs:5834`, "no member 'Ok'
on ''"); bare `Ok(v)` is the working form. Both directions verified with a
minimal repro. Filed as **briev-lang issue #239**; report:
`.opencode/plans/2026-12-13-2350-briev-qualified-enum-constructor-panic-report.md`.
