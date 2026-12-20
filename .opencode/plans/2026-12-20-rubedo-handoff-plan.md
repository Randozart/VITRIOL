# Rubedo Handoff Plan — All Work Ahead (2026-12-20)

> **23:22 CET update. Track B passes the fixed Q18 prompt.**
> Supersedes the padding-only diagnosis and earlier next steps below.
> See Rubedo docs/perf-evidence.md and docs/plans/2026-12-20-225117-mixed-q18.md.
> Mixed execution keeps non-IQ4_XS rows on CPU. Nine tokens match with
> finite SSM outputs. CPU remains faster. Next compare logits across
> prompts and profile transfers before expanding device coverage.
> G-E1 also passes on CUDA with the Briev PTX index selection change.
> This remains a partial projection check for Escha.

> **21:03 CET update. Track A has passed for the real K=2 QKV partial.**
> Use Briev 311f44f94 or later. Skip the older #334 investigation, host
> instructions and tasks 1–6 below. See Rubedo docs/plans/2026-12-20-205310-escha-projection.md
> and docs/escha-decode.md for evidence and reproduction. The aligned GGUF
> reads remove the apparent 307 NaNs. All 10,240 pre-transform FP32 values
> matched the independent table decoder on Vulkan. PTX and full-model
> parity remain open. Next take Track B and recheck the separate SSM issue
> before drawing conclusions about its cause.

This is the complete handoff for a new agent picking up the Rubedo Briev-native
engine. It is NOT a "next fix" doc — it is the full remaining scope, organised so
the work is traceable. Read the roadmap first (`rubedo/docs/briev-engine-roadmap.md`,
mirrored here) for the phase structure and invariants; this doc is the **status +
remaining work** as of 2026-12-20.

---

## 1. What Rubedo is (one paragraph)

Rubedo is a Briev-native inference engine, compiled by `brievc` (LLVM). It is a
**forcing function** for `briev-lang` compiler improvements: every time the Briev
code cannot express something, the fix is a **compiler change**, not a workaround.
The goal is to beat Kintsugi's operating point (34.14 t/s ≈ the memory roofline for
IQ3_S) on both speed and literal storage, on a single RTX 3060 (12 GB, 360 GB/s,
sm_86, PHB).

**Core principle:** parity before performance. Every phase is gated on bit-exact
(or tolerance-pinned) parity vs the CPU oracle before any speed claim.

---

## 2. What is DONE (the foundation a new agent builds on)

### 2.1 Compiler issues fixed in this session (briev-lang)
- **#328 / #329** — `Copy#`/`Fill#`/`VolatileStore#` with global arrays produced
  invalid IR (`inttoptr` then used as an aggregate). Fixed in
  `src/backend/llvm/intrinsics.rs::emit_addr` (commit `1bb766d22`).
- **#326** — thread gate too conservative: compound `And` guards were not
  recognised as exclusive. Fixed in the thread-gate logic (commit `5376c95f0`).
  Workaround `ra4q` exclusivity guard documented (commit `646a6fae8`).
- **`record_value_width`** added to `emit_addr` (part of the Copy#/Fill# fix).

### 2.2 Rubedo ladder (all committed)
- **A1–A8** — the full scalar fixture ladder (loader, plan, session, forward,
  generate, long-context, SWA mask). All pass `brievc test src`.
- **Q12–Q21** — the quant/reactor ladder (IQ4_XS decode, MTP, chat, batch).
- **P1** — README truth pass.
- **Step 2a** — `a4q_iq4_xs` re-geometrised to reactor Q-projection width (5120
  cols), `ra4q` exclusivity guard, `gpuq` node extended to all 7 projections.
- **P2** — coalescing analysis (G001/G002 layout-inherent, accepted as known
  limitations).
- **P3+P4** — partial residency design + perf evidence (GPU 212.9s vs CPU 292.8s).
- **q18 golden** — re-captured deterministically (commit `bb6a54f`); full
  briev-lang lib suite 4401 passed, 0 failed, 2 ignored.
- **Rename** — `briev-infer` → `Rubedo` (commits `e3c699d`/`e42bb7e`).

### 2.3 Phase 0 (Escha decode) — committed (`dfca8f6`)
- **Computable funnel-shift decode** derived from `escha-moe.cu`'s dense kernel
  (the dep-table path is DEAD — it's a different encoding).
- `tools/escha_oracle.py` — the CPU oracle (computable decode, no dep table).
- `tools/escha_oracle_golden.txt` — golden (10240 values, 307 NaNs from `rout`).
- `src/escha_decode.abv` — the staged PTX kernel (one work item = one output
  element; `ld.global` for code/u/codebook, funnel shift via `shl`+`or`, `match`
  for w0/w1, precomputed codebook table to avoid the missing `add.f16`).
- `src/escha_oracle.bv` — the host driver skeleton.
- `tools/gguf_probe.py` — GGUF arch keys + Escha tensor dims/offsets.
- `tools/escha_u.bin` / `tools/escha_codebook.bin` — binary fp32 oracle data.
- `docs/escha-decode.md` — the decode reference.

### 2.4 PTX inventory (verified)
- **Present**: `mma.sync.aligned.m16n8k16` (f32.f16.f16.f32 and
  f16.f16.f16.f16), `ldmatrix.sync.aligned.m8n8.x2/.x4` (trans), `shfl.sync`
  (bfly/down/idx), `ld.global` (u8/u16/s8/f32/v4.f32), `st.global`, `bar.sync`,
  `shl.b32`, `shr.u32`, `mul.lo.u32`, `and/or/xor.b32`, `lop3.lut`.
- **Missing**: `funnelshift`, `dp4a`, `ld.global.u32`, **`add.f16`**.
- The missing ops are **only needed for the inline codebook**; the LUT path (the
  shipped `escha_lut`) and the host-precomputed codebook table avoid them.

---

## 3. What is BLOCKED right now (the immediate blocker)

### 3.1 The `.abv` import port-detection defect (#334)

**Symptom:** `brievc build escha_oracle.bv` fails with:
```
invalid operation 'method call '.upload_code()'' on type type 'AbvModule_gpu' has no member 'upload_code'
```

**Root cause (diagnosed):** `seed_field_names` (src/backend/spirv/runner.rs)
filters array fields by: the **first txn** that touches the array must **READ**
it (via `schedule.reads` + `schedule.array_first_use`). For reads through
**dynamic indices in nested loops**, the **import** context's schedule analysis
does not record them, so `code`/`u`/`codebook` are not seeded → not input ports →
no `upload_<port>`. The **standalone** context records them (different
schedule-analysis pass), so the ports appear in the standalone build.

**Evidence:** the standalone `escha_decode_runner.c` has `abv_fields` with
`code`/`codebook`/`u` as input (flag 1) and `part` as output (flag 1). The import
build's `AbvModule_gpu` has **no** `upload_code`.

**This is a compiler defect** (issue #334, filed 2026-12-20). **The fix belongs in
`briev-lang`**, making the import-context schedule analysis record
dynamically-indexed reads the same way the standalone context does. **This is NOT
to be worked around** — Rubedo is the forcing function; the fix is the next
compiler improvement.

**Secondary blocker (same build):** `node run_escha` needs a real contract
(`[beginprogram][true]`), and importing `gguf.bv` brings in a second
`beginprogram` node (`main_entry`) that conflicts. The host must be
**self-contained** (inline the GGUF reader, like `gguf_12g.bv` does) OR import
`gguf.bv` as a function-only library.

---

## 4. The full remaining work (organised by track)

### Track A — Unblock G-E1 (the immediate path)

**A1. Fix the import port-detection defect (#334) in `briev-lang`.**
- Locate exactly where the import-context schedule analysis diverges from the
  standalone context (likely in the schedule-analysis pass that populates
  `array_first_use` / `reads` for `.abv` imports vs. standalone kernels).
- Make dynamically-indexed reads in nested loops be recorded as read-first in the
  import context, so `seed_field_names` includes them and `project()` generates
  `upload_code`/`upload_u`/`upload_codebook` + `read_part`.
- **Gate:** the `escha_oracle.bv` host builds and the `AbvModule_gpu` exposes the
  four ports. Rebuild the host; confirm `upload_code` resolves.

**A2. Fix the host driver (`src/escha_oracle.bv`).**
- Make the host self-contained: inline the GGUF reader (copy from `gguf_12g.bv`)
  OR import `gguf.bv` as a function-only library (strip its `main_entry` node).
- Give `node run_escha` a real contract: `[beginprogram][true]`.
- Load `u`/`codebook` from the binary oracle files (`tools/escha_u.bin` /
  `tools/escha_codebook.bin`) via `map_ro` + `Load#(PtrAdd#(ptr, 4*i), 4) as
  Float32`. Load `code` from the GGUF (the `escha_code` tensor, int16 → `Byte`
  array).
- Drive the kernel: `prepare` → `upload_code`/`upload_u`/`upload_codebook` →
  `execute` → `wait` → `read_part`.
- **Gate:** the host builds and runs, producing `PART i <v>` lines.

**A3. G-E1 diff (bit-exact + aligned NaNs).**
- Capture the `part` output (10240 values) from the host run.
- Diff against `tools/escha_oracle_golden.txt`: finite values must be **bit-exact**;
  NaN indices must be **aligned** (the 307 NaNs from `rout` must be at the same
  positions).
- **Gate G-E1:** one-projection decode, bit-exact vs oracle.
- Commit G-E1 (host fix + binary data + evidence).

### Track B — The SSM NaN fix + full GPU path (Phase 2 groundwork)

**B1. Fix the SSM NaN in `gpuq`.**
- The SSM NaN comes from worker 3 holding only 1024 valid rows while `bgather`
  reads 2560 (padded rows carry the previous projection's data).
- With the `Fill#` fix now in, **zero-init** the padded rows (`aw` buffer) so
  `bgather` reads zeros, not stale data.
- **Gate:** the GPU path produces the CPU token chain (attention + SSM both valid).

**B2. Replace the byte-by-byte staging with bulk `Copy#`.**
- The current GPU path stages the active slice **byte-by-byte** from the mmap'd
  GGUF into a host `aw` buffer (8.4 MB) via `Load#(…,1)` — **~33.6M individual
  byte loads per projection** — this is the ~3-minute runtime, not the kernel.
- Use `Copy#` bulk copy (now fixed) for the slice staging.
- **Gate:** the staging time drops dramatically; re-measure the full GPU path vs
  the 292.8s CPU baseline.

**B3. Convert `gpuq` error branches `term;` → `endprogram`.**
- The generated `gpuq` still uses `term;` for GPU failures; the decision is to
  make GPU failures **loud** (`endprogram`, not silent `term;`).
- **Gate:** a GPU failure terminates the program loudly.

**B4. Re-bench + update `docs/perf-evidence.md`.**
- Full-GPU path (all 7 projections) vs 292.8s CPU baseline (and the 4m10s
  longer-workload baseline).
- Record the t/s at the roofline for the representation.

### Track C — The Escha/EXL3 codec port (Phase 2, the main lever)

**C1. Replace IQ4_XS (4 bpw) with Escha/EXL3 (2–3 bpw).**
- The current `a4q_iq4_xs` uses IQ4_XS (4 bpw); Kintsugi's speed comes from the
  Escha/EXL3 2–3 bpw codec. Port the Escha decode (the Phase 0 kernel) into the
  full engine, per-projection (mixed K=2/K=3 must be supported).
- **Gate G-E5:** full-model parity vs CPU oracle (token chain identical).

**C2. Per-tensor quant schedule.**
- Escha 2–3 bpw for the bulk projections, Q6_K for the output layer (sensitivity).
- Measure the net storage vs IQ3_S (the rotations `rin`/`rout` add overhead).
- **Gate G-E6:** decode t/s at the roofline — beats Kintsugi's 34.14 for the same
  quant, or matches it with a smaller file.

**C3. VRAM fit.**
- Confirm the 27B at 2–3 bpw fits 12 GB with KV. If not, fall back to per-layer
  CPU placement (the partial-residency doc) and measure the boundary transfers.

### Track D — Phase 1 (the coalesced-tile container)

**D1. Characterise the native EXL3 tile order + GPU access pattern.**
- Which addresses a warp touches per tile; the G001/G002 layout-inherent
  limitations (currently accepted).

**D2. Design + write the coalesced order + Briev writer.**
- Group tiles so a warp's 32 lanes read contiguous addresses. Write the Briev
  **writer** that converts GGUF EXL3 → coalesced tile order; prove round-trip
  parity (contract + CPU diff).
- **Gate G-E3:** round-trip parity (repack preserves values exactly).
- **Gate G-E4:** coalesced kernel strictly faster on the one projection.
- **Decision point:** if G-E4 < 10%, the layout lever is weak; the target is the
  codec + speculation.

### Track E — Phase 3 (speculation, the 2.7×)

**E1. Port DFlash2/MTP into the Briev engine** (the `qwen35_mtp` arch).
- Measure acceptance rate + net t/s vs no-draft at the same filled depth.
- Compare to Kintsugi's DFlash2 (37.7/50.6 t/s @4k/60k).
- **Gate G-E7:** speculation t/s beats no-draft at the target depth; matches or
  exceeds Kintsugi's DFlash2.

### Track F — Open compiler issues (filed, not yet fixed)

- **#334** — import port detection (Track A1 — the immediate blocker).
- **#332** — RBV/Wasm: unwrapping the hosted machine `Result` traps during
  initialisation (wasm handle-width channel; downstream of #300/#177/#191–#195).
- **#323** — meta: comptime env-read primitive for generator migration
  (partial — `907ba7a01` baked Q18 inputs; the comptime env *primitive* is
  undesign).
- **#289** — Learn Briev: embed a sandboxed, editable playground in documentation
  pages (qualified on main; closure pending).
- **#287** — Roadmap: briev-infer-driven language/compiler feature proposals
  (reactor phases, pointers/slices, atomics, tooling, GPU residency).

**Also:** close/comment **#326/#328/#329** with the fix commits (`5376c95f0`,
`1bb766d22`); close **#331/#333** (fixed on main `4ebd6e554`).

### Track G — Housekeeping + provenance

- **Pin refresh:** if Track A1 lands a new `briev-lang` fix, refresh the pinned
  compiler (`pin311-src`) to the newer midlevel-lang commit so Rubedo builds
  against it. (`abv_import.rs` is identical in pinned and main — no API change
  needed for the API, but the port-detection fix will require a refresh.)
- **Docs:** update `docs/perf-evidence.md` after Track B4; update the roadmap
  (`docs/briev-engine-roadmap.md`) as phases complete; mirror plans to
  `VITRIOL/.opencode/plans/`.
- **Measurement protocol:** every record carries argv + engine fingerprint +
  model id + **filled** token count + timestamp. Window ≠ depth.

---

## 5. The environment + constraints (read before acting)

### 5.1 Repos + worktrees
- **Rubedo:** `/home/randozart/Desktop/Projects/rubedo` — `master` at `dfca8f6`
  (Phase 0 committed). Local-only, no remote. Currently dirty with G-E1 edits
  (`src/escha_oracle.bv`, `tools/escha_oracle.py`, + binary data).
- **briev-lang worktree:** `/home/randozart/briev-builds/midlevel-lang` — branch
  `feat/midlevel-metaprogramming`, HEAD `646a6fae8`. `origin/main` advanced to
  `80b5d2f17` (+ GPU/wasm commits). `main` checkout at
  `/home/randozart/Desktop/Projects/briev-lang`.
- **Pinned compiler:** `BRIEV_HOME=/home/randozart/briev-builds/pin311-src/src`,
  binary `/home/randozart/briev-builds/pin311-src/brievc`.
- **New compiler:** `/home/randozart/briev-builds/midlevel-lang/target/release/brievc`
  with `BRIEV_HOME=/home/randozart/briev-builds/midlevel-lang/src`.

### 5.2 Build rules
- **Never build in `/tmp`** (20 GiB RAM-backed tmpfs → linker SIGBUS). Build
  under `/home/randozart/briev-builds/<name>` (or `/scratch/briev-builds/`).
- **`brievc build` takes no `-o` flag**; writes `<x>.spv` + `<x>_runner.c` next to
  the source.
- **Re-copy sources after every edit** into the build dir (stale copies cause
  phantom errors).
- **`brievc check`** is build-time only; `brievc build` runs `run_thread_gate`.

### 5.3 Briev language gotchas (from this session)
- **No ternary `? :`** — use `match <scrutinee> { <pat> => <expr>, _ => <expr> }`
  (prefix form; `_` wildcard; arm terminators `,`/`;`).
- **Top-level code is declarations only** — calls must live in a `node` or `defn`.
- **One `beginprogram` node per program** — `gguf.bv` owns `main_entry`.
- **`node` must declare a real contract** (`[pre][post]`); `[true][true]` is
  rejected as trivial; omitting all contracts errors.
- **`Byte` is a subtype of `UInt8`** (`lib/std/types.bv:6`) — `Ptr<UInt8[N]>` ≠
  `Ptr<Byte[N]>`; requires `import "std/types.bv"`.
- **`Malloc#`** returns `Ptr<Bit<8>>` and does **not** zero-init (use `Fill#`).
- **Guard-op rule:** exclusivity guards use `== 1` vs `> 1`; **never `!=`**.
- **PTX index-arithmetic surface:** only `Add/Sub/Mul/Div/BitAnd/BitOr/BitXor/
  Shl/Shr`; `Mod` unsupported → decompose. **No `add.f16`**.
- **`&global_array` is NOT addressable.**
- **`cargo test --release` > 900s** → use `--lib <module>` + `cargo check/build
  --release`.
- **`git commit -m` with backticks** → shell expands them; use heredoc or `-F`.
- **Python generator f-strings:** escape `{{}}`; `\n` needs `"\\n"`.
- **`edit` oldText must match exactly; ruff reformats `.py`** → re-read then
  `write` full replacement.

### 5.4 Standing environment notes
- `/tmp` is unsafe/full.
- **GPU1 is saturated** by another process (do not schedule GPU work there).
- **`bash_bg` is unavailable.**
- **RESEARCH mode:** may only create/modify Markdown in `.opencode/plans/`.
- **PLAN mode:** same restriction but investigates first.
- **GRIND armed:** work the task list to zero, verify each change, end with
  `GRIND: DONE` (or `GRIND: BLOCKED: <reason>`).

### 5.5 Hardware
- 2× RTX 3060 12 GB, both sm_86, **PHB** topology (no NVLink, ~16 GB/s bridge —
  tensor parallelism is not viable). 360 GB/s per card (7501 MHz × 2 × 192 bit /
  8). One card holds the model; the other runs parallel work. Verify GPU 0's
  PCIe link under load (Gen1 while idle with `gen.max = 3` — likely ASPM
  down-clocking).
- Kintsugi operating point: 34.14 t/s (IQ3_S, 9.82 GiB) — already at the
  memory roofline for that representation. Further speed must come from fewer
  bytes per token or more tokens per byte-pass.

---

## 6. The task list (external truth)

The G-E1 pass (6 tasks, 0/6 done):
1. Fix host driver: `code: Byte[6553600]` + `import std/types.bv` (partially
   done — the `Byte` type change did NOT resolve `upload_code`; the real blocker
   is #334).
2. Update Python oracle: emit `escha_u.bin` + `escha_codebook.bin` (done in
   practice — the binary files exist).
3. Host loads `u`/`codebook` from binary via `map_ro` + `Load#` (edits written,
   not yet compiled).
4. Build + run host, capture `PART i <v>` lines (blocked on #334).
5. G-E1: diff `part` vs golden (bit-exact + aligned NaNs) (blocked on #334).
6. Commit G-E1 (host fix + binary data + evidence) (blocked on #334).

**The real first step is NOT the task list as written — it is Track A1 (fix #334
in `briev-lang`), because tasks 4–6 are all blocked on it.** The task list should
be re-ordered to put the compiler fix first.

---

## 7. The decision points (where the work may fork)

1. **#334 fix scope:** if the import-context schedule-analysis divergence is deep
   (a fundamental difference in how import vs. standalone kernels build their
   schedules), the fix may be larger than a targeted patch. If it's a targeted
   fix, it unblocks G-E1 immediately. If it's deep, consider whether the import
   context can reuse the standalone schedule-analysis pass (a design change).
2. **LUT vs. inline codebook:** Phase 0 used the **host-precomputed codebook
   table** (to avoid the missing `add.f16`). The **LUT path** (the shipped
   `escha_lut`) is the alternative that avoids the inline ops entirely. If the
   host-table approach has a correctness gap, fall back to the LUT path.
3. **IQ4_XS vs. Escha:** the current engine uses IQ4_XS (4 bpw); the Escha/EXL3
   port (Track C) is the main lever. If the Escha decode cannot be made bit-exact
   (MMA fragment layout mismatch), the failure mode is smem staging or
   decode-only comparison.
4. **VRAM fit:** if the 27B at 2–3 bpw + KV does not fit 12 GB, Phase 2 falls
   back to per-layer CPU placement.

---

## 8. The measurement + provenance rules

- Every record carries argv + engine fingerprint + model id + **filled** token
  count + timestamp.
- Window ≠ depth — KV is allocated for the whole window at load; context claims
  must state FILLED token counts.
- Parity is non-negotiable — bit-exact (or tolerance-pinned) vs the CPU oracle
  before any speed claim.
- Plans land in `briev-lang/docs/plans/` AND `VITRIOL/.opencode/plans/`.
- Compiler issues file on `Randozart/briev-lang`.

---

## 9. The immediate next action (for the new agent)

1. **Read this doc + the roadmap** (`rubedo/docs/briev-engine-roadmap.md`).
2. **Read the G-E1 plan** (`VITRIOL/.opencode/plans/2026-12-20-escha-g-e1-wiring-plan.md`).
3. **Diagnose #334 precisely**: trace where the import-context schedule analysis
   diverges from the standalone context (the schedule-analysis pass that
   populates `array_first_use` / `reads`). Identify the minimal fix.
4. **Fix #334 in `briev-lang`**, rebuild the pinned compiler, rebuild the host.
5. **Fix the host driver** (self-contained GGUF reader + real contract + binary
   loads).
6. **Run G-E1**, diff vs golden, commit.
7. **Proceed to Track B** (SSM NaN + bulk Copy#) and **Track C** (Escha port).

**The forcing-function principle:** every blocker is a compiler improvement, not
an obstacle to route around. That is the entire reason Rubedo exists.
