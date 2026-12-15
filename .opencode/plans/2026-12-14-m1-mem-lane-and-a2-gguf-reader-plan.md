# Plan — M1 mem lane + A2 GGUF reader (parity vs llama-gguf)

**Date:** 2026-12-14
**Mode:** PIPELINE (plan; implementation in GRIND on confirmation)
**Parent:** [2026-12-12-1710-…-tranche-1-plan.md](2026-12-12-1710-briev-inference-engine-tranche-1-plan.md) §amendment (A1–A5)
**Sibling:** [2026-12-12-1930-mem-lane-requirements-and-stdlib-sketch.md](2026-12-12-1930-mem-lane-requirements-and-stdlib-sketch.md) (R1–R8)

This is the **next leg** after A1 (fully green, 9/9). It delivers the two things
that make A3/A4/A5 buildable: a zero-copy file-mapping lane in the Briev stdlib
(M1) and a GGUF v3 reader over it (A2), proven bit-exact against the engine's own
`llama-gguf` dump.

---

## 1. Scope

**In:**
- **M1 — `lib/std/os/mem.bv`** (replaces the stub): `map_ro`, `view`, `view_aligned`,
  `pread_at`, `advise`, `unmap`, `file_size`. Pure `.bv`, no `frgn`, contracts on every
  callable (the `fs.bv` idiom). Add `Madvise` rows to `config/syscall-table.toml`
  (`[x86_64]` n=28, `[asm-generic]` n=233) — data, not compiler knowledge.
- **A2 — `briev-infer/src/gguf.bv`**: GGUF v3 reader over `mem.bv` — header (magic,
  version, n_tensors, n_kv), KV metadata, tensor table (name, n_dims, dims, type, offset,
  n_elements), mmap views, and the non-uniform quant reality (ISTA-RCO IQ3_S with a
  Q6_K `output.weight` override).
- **Oracle**: `engine/build/bin/llama-gguf <model> r n` (already built) dumps the header +
  KV + full tensor table. A2's output must match it.

**Out (later legs):** A3 (token-identical exec), A4 (PTX parity), A5 (governor + paging),
quant **dequant** tables (A2 reads the table; dequant belongs to the format-parity step),
GPU, performance claims.

**Home:** M1 in `briev-lang` (stdlib), A2 in `briev-infer` (consumes the pin).

---

## 2. The borrow question (settled empirically, first)

The mem-lane doc §5 asks whether the existing borrow machinery expresses "a `Slice`
borrows a `Mapping`". **Before designing anything**, GRIND writes a 5-line probe:
`map → view → return the view past `unmap``. Two outcomes:

- **Compiler rejects it** → R2 is satisfied by construction; `view` returns a plain
  `Slice<Bit<8>>`. No new type.
- **Compiler accepts it** → do **not** add an intrinsic. Make `view` return a wrapper
  `{ data: Ptr<Bit<8>>, len: Int, src: Ptr<Bit<8>>, src_len: Int }` so the source region
  is explicit in the type, and record the gap in the allocator-ownership plan.

This decision is load-bearing for M1's `view` signature and is made in GRIND step 1.

---

## 3. Work packages

### M1 — mem lane (`briev-lang/lib/std/os/mem.bv` + syscall table)

- `MADV_*` constants (`NORMAL=0, RANDOM=1, WILLNEED=3, DONTNEED=4`), `PROT_READ=1`,
  `MAP_PRIVATE=2`, `MAP_FAILED=-1`.
- `type Mapping { ptr: Ptr<Bit<8>>, len: Int };`
- `map_ro(path) -> Result<Mapping, Int>`: `Openat` → `FStat` (size) → `Mmap(0, len,
  PROT_READ, MAP_PRIVATE, fd, 0)` → `Close`. R7: errors are values (`Err(-errno)`).
- `unmap(m)`: `Munmap(ptr, len)`. R6: idempotent — zero-len is a no-op.
- `advise(m, off, len, advice)`: `Madvise(ptr+off, min(len, len-off), advice)`. R5:
  out-of-range clamps, never faults.
- `view(m, off, len) -> Slice<Bit<8>>`: `{ ptr+off, len }`, precondition `off+len <= len`.
  R2: borrows `m` (per §2 outcome).
- `view_aligned(m, off, n, align) -> Slice<...>`: R3 — `off % align == 0` is a contract.
- `pread_at(fd, dst, len, off) -> Result<Int, Int>` (R4, `PRead` already in the table).
- `file_size(path) -> Result<Int, Int>` (FStat; the input to `map_ro`).

**Gate M1-G:** T1 (map 12.4 GB, walk tensor table, peak RSS < 100 MB), T4 (misaligned
`view_aligned` fails the contract), T5 (§2 probe), T2 (`pread_at` reads the header into a
64 KiB buffer).

### A2 — GGUF reader (`briev-infer/src/gguf.bv`)

- Parse magic + version + n_tensors + n_kv.
- Walk the KV section (u32 keylen, key, u32 type, value — 12 value types) and extract the
  fields the plan needs: `general.alignment`, architecture dims (head_count, key/value
  length, embedding_length, block_count, rope base), `general.architecture`.
- Walk the tensor table (u32 nlen, name, u32 n_dims, u64 dims…, u32 type, u64 offset,
  u64 n_elements) into the plan's tensor records.
- Emit the canonical dump: header line, model line, then one `tensor name=… type=…
  offset=… nelem=…` line per tensor, then the data offset. This is A2's "plan".
- **Parity**: the dump must match `llama-gguf <model> r n` line-for-line on the 1B model.
- **Meta-test**: a deliberately corrupted table entry (one offset bumped by 1) must make
  the reader exit non-zero, proving the check has teeth.

**Gate A2-G:** parity vs `llama-gguf` on the 1B gemma model (all 340 tensors); the
meta-test fails on a mutation; a second model (the 12 GB BuffedMod) parses its header +
first N tensors and matches (proves non-uniform IQ3_S + Q6_K `output.weight` is handled).

---

## 4. Invariants (each tied to the test that pins it)

- **M1-I1 — no copy.** Mapping + walking the tensor table keeps peak RSS < 100 MB on the
  12.4 GB model. *Pinned by:* `mem::map_ro_12g_peak_rss_under_100mb` (T1).
- **M1-I2 — errors are values.** A missing file and a failed map return `Err(-errno)`,
  never a trap. *Pinned by:* `mem::missing_file_is_err_not_trap`.
- **M1-I3 — idempotent release.** `unmap` twice, and unmap after a failed map, do not
  fault. *Pinned by:* `mem::unmap_idempotent`.
- **M1-I4 — alignment is a contract.** `view_aligned` with `off % align != 0` is refused.
  *Pinned by:* `mem::misaligned_view_aligned_refused` (T4).
- **M1-I5 — residency is real.** `advise(WILLNEED)` then `advise(DONTNEED)` over a range
  moves `/proc/self/smaps` `Rss`/`Pss` for that range. *Pinned by:* `mem::advise_moves_smaps` (T3).
- **M1-I6 — views borrow the mapping** (or the gap is recorded). *Pinned by:* `mem::view_past_unmap` (§2 probe, T5).
- **A2-I1 — header is exact.** magic `GGUF`, version 3, `general.alignment`, and the
  data offset all match `llama-gguf`. *Pinned by:* `gguf::header_matches_engine_golden`.
- **A2-I2 — tensor table is bit-exact.** Every `(name, type, offset, n_elements)` matches
  the engine dump. *Pinned by:* `gguf::tensor_table_matches_engine_golden` (340 tensors, 1B model).
- **A2-I3 — non-uniform quant is preserved.** The per-tensor `type` field carries IQ3_S
  for the body and Q6_K for `output.weight` (not collapsed to one quant). *Pinned by:*
  `gguf::non_uniform_quant_preserved` (12 GB model).
- **A2-I4 — the meta-test has teeth.** A mutated offset makes the reader exit non-zero.
  *Pinned by:* `gguf::mutated_table_fails`.
- **A2-I5 — no vendored oracle.** `briev-infer` reads the model via `mem.bv`; it vendors no
  engine source and no CUDA kernel. *Pinned by:* `gate::no_vendored_kernels_or_stdlib`.

---

## 5. Gates and stop rules

| gate | passes when | if it fails |
|---|---|---|
| **M1-G** | T1 RSS < 100 MB; T4 contract refusal; T2 header read; T5 probe outcome recorded | fix the lane; do not proceed to A2 on a copy-based map |
| **A2-G** | parity vs `llama-gguf` (1B, all tensors); meta-test fails; 12 GB header+first-N matches | stop; a reader that cannot match the engine dump is not a reader |

**Hard stop:** if M1-G's RSS gate cannot be met without a copy, M1 is not done and A2 is
blocked — do not build a reader over a copy and call it zero-copy.

---

## 6. Measurement / provenance

- T1 records peak RSS (`/proc/self/status` `VmPeak`) + the model path + byte size.
- A2 parity records the model path, n_tensors, and the `llama-gguf` invocation verbatim.
- Build trees under `/scratch/briev-builds/`, never `/tmp` (20 GiB tmpfs, SIGBUS history).

---

## 7. Rollback

- M1: additive stdlib file + two syscall-table rows; reverting the file to the stub and the
  table rows removes the lane.
- A2: additive `src/gguf.bv` + golden; deleting them removes the work.
- The oracle (`llama-gguf`) is a read-only engine binary — untouched.

---

## 8. Non-goals (explicit)

- No dequant tables (that is the format-parity step, after A2).
- No A3/A4/A5, no GPU, no performance claims.
- No new intrinsic, no `frgn`, no keyword (mem-lane doc §9).
