# `std/os/mem.bv`: requirements and a stdlib sketch (no intrinsic)

**Date:** 2026-12-12 19:30
**Mode:** PLAN (markdown only; nothing else touched)
**Feeds:** Briev's allocator-ownership work (`briev-native-runtime`) and the engine's A2 rung
(GGUF reader). Plan being served: `.opencode/plans/2026-12-12-1710-briev-inference-engine-tranche-1-plan.md` §amendment.

---

## 1. The rule that settles "stdlib or intrinsic"

`briev-lang/AGENTS.md` states the dividing line:

> *"Does this add knowledge the compiler must carry forever, or push it into configuration/stdlib
> where it can evolve? The dividing line is `--no-stdlib`: if it must work without stdlib, it's an
> intrinsic; everything else belongs in config or `.bv` files."*

Mapping a file does not need to work with `--no-stdlib`. **This is stdlib.** There is no intrinsic
in this proposal, and this note deliberately does not invent one.

`lib/std/os/mem.bv` already reserves the name and states the dependency in its own header:

> *"STUB — deliberately unimplemented … Fill order + shape: mmap/mprotect/madvise — needs the
> mmap(2) lane; **the allocator-ownership work (briev-native-runtime plan) decides the shape**.
> Undo: replace this file with real lanes over the posix/syscall.bv idiom … the house pattern:
> pure `.bv`, no frgn, contracts on every callable."*

So the deliverable from the engine side is **requirements plus a call-shape sketch**, explicitly
not a `Mapping` design — that shape belongs to the ownership work.

---

## 2. Verified inventory (what already exists)

| fact | evidence |
|---|---|
| `read_file(path: String) -> Result<String, Int>` **already exists** | `lib/std/os/fs.bv:135` |
| it cannot load weights: `read_whole` grows by `Alloc#` + `Copy#` + doubling, and returns `String` | `lib/std/os/fs.bv:156-175` |
| `mem.bv` is a reserved stub; house pattern is pure `.bv`, no `frgn`, contracts on every callable | `lib/std/os/mem.bv:1-12` |
| `Slice<T>` is already a fat pointer `{ data: Ptr<T>, len: Int }` | `lib/std/types/bootstrap.bv:45` |
| byte pointers are spelled `Ptr<Bit<8>>` in existing code | `lib/std/os/fs.bv` (`s as Ptr<Bit<8>>`) |
| the arena is **mmap-backed, not brk-backed** — the lowering exists | `src/backend/llvm/crash_regressions.rs:766` (`hosted_arena_is_mmap_backed_not_brk`), `emit_mmap_syscall` |
| syscall numbers are **configuration**, resolved by op name | `lib/std/posix/syscall.bv:8-24`, `config/syscall-table.toml` |
| borrow provenance is active work: borrowed HTTP bodies (#230), "keep a borrowed return in its original allocation region" (#235), "carry the source" (S1), escape-check premise retired (S2) | `git log` on `briev-lang` |

### Syscall lanes: six of seven are already rows

`config/syscall-table.toml`, present in **both** `[x86_64]` and `[asm-generic]`:

```
FStat = { n = 5,  hdr = "fstat" }      / asm-generic n = 80
LSeek = { n = 8,  hdr = "lseek" }      / n = 62
Mmap  = { n = 9,  hdr = "mmap" }       / n = 222
Mprotect = { n = 10, hdr = "mprotect" }/ n = 226
Munmap = { n = 11, hdr = "munmap" }    / n = 215
PRead = { n = 17, hdr = "pread64" }    / n = 67
```

`[lookup]` maps `aarch64` and `riscv64` → `asm-generic`, so two rows cover all three targets.
**`Madvise` is absent** (case-insensitive check). Its addition is *data*, not compiler knowledge:

```toml
# [x86_64]        Madvise = { n = 28,  hdr = "madvise" }
# [asm-generic]   Madvise = { n = 233, hdr = "madvise" }
```

That is the entire non-stdlib prerequisite for this surface. Everything else is a `.bv` file.

---

## 3. Requirements

Each is a property, not an implementation choice.

- **R1 — no copy.** Mapping a 12.4 GB file must not raise RSS by more than a few MiB. The test is
  peak RSS while parsing, not code review.
- **R2 — views are borrowed, not owned.** `view(m, off, len)` yields a `Slice<Byte>` whose lifetime
  is tied to `m`; the mapping is its source region. A view must not outlive the unmap, and the
  compiler must reject that rather than leave it to review (see §5).
- **R3 — typed views carry alignment as a contract.** Proto/quant reads want `Slice<T>`, which
  requires `off % align_of(T) == 0`. That is a precondition on the stdlib function, per
  contract-first — **not** an intrinsic and not a keyword.
- **R4 — position-independent reads.** GGUF's header and tensor table must be readable without
  mapping or reading the whole file: a positional read with an explicit destination.
- **R5 — residency control.** Weight streaming needs to tell the kernel "I will need this range"
  and "I am done with it" (`WILLNEED` / `DONTNEED` / `RANDOM`). Without it the paging tier is
  guesswork.
- **R6 — idempotent release.** `unmap` twice, or unmap after a failed map, must not fault.
- **R7 — errors are values.** A failed map returns `Err(errno)`; it must not trap. A missing file
  and an out-of-memory map are the caller's decision.
- **R8 — zero `frgn` in this module.** The house pattern already says so; restating it because the
  engine work is where the temptation to add a C shim will appear.

---

## 4. Sketch (illustrative, not compiling code)

Written in the `fs.bv` idiom: `SysCall#` op names, contracts on every callable. Names are
proposals; the shape is the point.

```briev
// lib/std/os/mem.bv — mapping lane (replaces the stub)

// PROT_* and MAP_* are Linux UAPI, ABI-independent (like AT_FDCWD in syscall.bv).
const PROT_READ: Int  = 1;
const MAP_PRIVATE: Int = 2;
const MAP_FAILED: Int = 0 - 1;

// MADV_* for the residency control (R5)
export const MADV_NORMAL:   Int = 0;
export const MADV_RANDOM:   Int = 1;
export const MADV_WILLNEED: Int = 3;
export const MADV_DONTNEED: Int = 4;

// A read-only mapping. `ptr`/`len` are the whole region; views index into it.
type Mapping {
    ptr: Ptr<Bit<8>>;
    len: Int;
};

// R1/R7: never copies; errors are values; len comes from FStat, not from a guess.
export defn map_ro(path: String) [true][is_ok(term) || is_err(term)]
    -> Result<Mapping, Int> { /* Openat, FStat, Mmap(0, len, PROT_READ, MAP_PRIVATE, fd, 0), Close(fd) */ };

// R6: idempotent; a zero-length mapping is a no-op.
export defn unmap(m: Mapping) [m.len >= 0][true] { /* Munmap(m.ptr, m.len) */ };

// R5: residency hint over a sub-range; out-of-range is clamped to the mapping, not a fault.
export defn advise(m: Mapping, off: Int, len: Int, advice: Int)
    [off >= 0][true] { /* Madvise(m.ptr + off, min(len, m.len - off), advice) */ };

// R2: the view borrows `m`. This is the ONE place the compiler is involved, and only through the
// borrow machinery that already exists (source-region carrying) — not a new intrinsic.
export defn view(m: Mapping, off: Int, len: Int)
    [off >= 0 && len >= 0 && off + len <= m.len][true] -> Slice<Bit<8>> { /* { m.ptr + off, len } */ };

// R3: alignment is a contract, checked at the boundary, not by a keyword.
export defn view_aligned<T>(m: Mapping, off: Int, n: Int)
    [off >= 0 && n >= 0 && off + n * sizeof(T) <= m.len && off % align_of(T) == 0][true]
    -> Slice<T> { /* typed projection of view(...) */ };
```

```briev
// lib/std/os/fs.bv — additions (R4); PRead already has a row in the syscall table

// Read exactly `len` bytes at `off` into `dst`; short reads are reported, not hidden.
export defn pread_at(fd: Int, dst: Ptr<Bit<8>>, len: Int, off: Int)
    [len >= 0 && off >= 0][is_ok(term) || is_err(term)] -> Result<Int, Int> {
    term SysCall#("PRead", fd, dst, len, off);
};

// File size via FStat; the input to map_ro's length.
export defn file_size(path: String) [true][is_ok(term) || is_err(term)] -> Result<Int, Int> { … };
```

`sizeof`/`align_of` are written illustratively; if they do not exist in that spelling, the contract
can be expressed with explicit constants per element type — the *property* (alignment checked at the
boundary) is what matters, not the spelling.

---

## 5. The one open question, and how to settle it cheaply

**Does the borrow machinery already express "this `Slice<Byte>` borrows this `Mapping`"?**

Given #235 ("keep a borrowed return in its original allocation region") and S1 ("carry the source"),
I expect **yes**. Two ways to find out, cheapest first:

1. **Compile test (minutes).** Write `map → view → return the view past `unmap`` and see whether the
   compiler rejects it. If it rejects, R2 is satisfied by construction and nothing else is needed.
2. **If it accepts**, do **not** add an intrinsic. Two cheaper answers:
   - make `view` return a wrapper that carries the mapping (`Slice` + `Mapping`), so ownership is
     explicit in the type rather than in the borrow checker; or
   - record the gap in the allocator-ownership plan as "views over foreign regions are not tracked",
     and keep `view` unsafe-by-contract until it is.

I would try (1) before designing anything. It is the `--no-stdlib`-style test applied to ownership:
let the existing machinery answer, and only then decide.

---

## 6. Acceptance tests (all GPU-free)

| # | test | proves |
|---|---|---|
| T1 | map the 12.4 GB GGUF, walk the tensor table, peak RSS < 100 MB | R1 (no copy) |
| T2 | `pread_at` reads the GGUF header + tensor table from a 64 KiB buffer | R4 |
| T3 | `advise(WILLNEED)` then `advise(DONTNEED)` over a range; observe `Rss:`/`Pss:` movement for the range in `/proc/self/smaps` | R5 is real, not decorative |
| T4 | `view_aligned` with a misaligned `off` fails the contract (trap/compile error, per the contract policy) | R3 |
| T5 | the §5 compile test: a view returned past `unmap` is rejected, **or** the gap is recorded | R2 |

T1 is the gate that matters: it is the difference between "zero-copy by construction" and "we said
zero-copy".

---

## 7. What this asks of the allocator-ownership work

1. Is a view's source region allowed to be a **mapping** (a foreign region outside the allocator), or
   only an allocation? This is the crux of R2.
2. Should `Mapping` participate in the arena model at all, or live beside it as a distinct kind of
   region? (It has a length, an identity and a lifetime, but no growth and no free.)
3. Does adding `Madvise` to `config/syscall-table.toml` conflict with any pending ABI work? It is two
   rows and no semantics.

---

## 8. What this unblocks, and what it does not

- **Unblocks A2** (GGUF reader over a real 9.82 GiB model) and therefore A3 (token-identical CPU
  reference execution).
- **Does not unblock, and does not touch:** A1 (interfaces + `RefBackend` + plan dump) — that needs
  no mapping at all and can proceed in parallel.
- **No performance claim is made here.** The 30.2 t/s roofline work stands on its own; this note is
  purely about making the architecture buildable without copies.

---

## 9. Non-goals

- No intrinsic, no `frgn`, no keyword.
- No `Mapping` design that pre-empts the allocator-ownership plan's shape decision (mem.bv's own
  header reserves that).
- No streaming/paging implementation — only the two calls (`advise`, `pread_at`) that a paging tier
  would need.

---

## 10. Citation index

- `briev-lang/AGENTS.md` — the `--no-stdlib` dividing line; contract-first; "keyword-beaten default
  is a compiler bug"; no-obfuscation-of-special-treatment.
- `briev-lang/lib/std/os/mem.bv:1-12` — the stub and its stated dependency.
- `briev-lang/lib/std/os/fs.bv:135`, `:150-175` — `read_file`, `read_whole` and the doubling copy.
- `briev-lang/lib/std/types/bootstrap.bv:42-49` — `Slice<T>`.
- `briev-lang/lib/std/posix/syscall.bv:1-40` — op-name resolution and the `*at` portability rule.
- `briev-lang/config/syscall-table.toml` — `[x86_64]`, `[asm-generic]`, `[lookup]`; the six present
  rows and the absent `Madvise`.
- `briev-lang/src/backend/llvm/crash_regressions.rs:766` — the arena is mmap-backed today.
- `VITRIOL/.opencode/plans/2026-12-12-1710-…-plan.md` §amendment — A1–A5, I11/I12, G-P7 frontier.
