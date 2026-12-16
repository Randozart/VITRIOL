# Plan — work we can do while upstream finishes #273 (2026-12-16 13:45)

**Mode:** PLAN (research complete, no code written yet)
**Compiler baseline (observed):** `briev-lang` `HEAD == origin/main == 061d5a1b4`
(2026-12-16 12:18). The local `target/release/brievc` (13:15) is a **mid-edit build of a dirty
tree** (54 modified files, incl. `src/backend/llvm/*`, `src/backend/bad/*`) made by the
concurrent briev-lang agent — do not pin against it.
**Repos:** `briev-infer` `dc3b521` (clean), `VITRIOL` `bba9544` (clean).

## 1. What is and isn't possible right now

| area | state at `061d5a1b4` | evidence |
|---|---|---|
| Sequential suite (`brievc test src`, 41 top-level files) | should pass unchanged | gate-state note; needs re-pin (WP0) |
| Sequential heavies (`src/heavy/` minus the 6 threaded reactors): `q12_fwd`, `q13_chain`, `q13_kv_parity`, `q13_e2e`, `q13_prefill`, `q16_bcheck`, `q17_mtp_parity`, `q35*` libs | expected PASS | no thread-gate changes touch them |
| Threaded reactors: `q14_thread_spike`, `q14_reactor_fwd`, `q15_reactor`, `q16_reactor`, `q17_mtp`, `q18_chat` | **still rejected** | ordered eligibility landed (`9ce34f246`, `ebcbcc50d`) for *provable ordered scalar guards*, but upstream's own plan note says the coactive **worker-0 phase write** (Q15's publishing step) has no completion handoff yet; native ordered dispatch for `sync<group>` is tracked by #273 (roadmap row 273 = qualify on the four reactors) |
| `sync<group>` + publish-node protocol | design decided, native dispatch **not landed** | language-decisions-2026-12-16 §"Reactive joins"; `concurrency-and-modifiers.md` "See the reconcile for the native dispatch follow-up" |
| Atomics / inline (#276/#277) | bugfixes landed (`a77d04cc1` monotonic relaxed RMW; derived-inlining *decision* only) | our workarounds (`Load#` inlined, `AtomicAdd#`+poll) stay |
| GPU prepared session | **#271 closed** (upload ordering on launch stream); #272/#280/#281 open | fix `cf4ef7517`, verified on both 3060s at `061d5a1b4` |
| GPU docs | `docs/guides/running-abv.md` has §"Prepare once from native Briev" + `examples/gpu/prepared/{host.bv,reduce.abv}`; still no thread-geometry statement (work item = CUDA thread, 64-thread blocks) or coalesced GEMV example (#284) | read 2026-12-16 13:30 |

### Key correction to A4+ research (drives WP1)

The prepared-session **reuse path exists and is documented** (`running-abv.md`):
> "Uploads copy from caller storage during the call. The first execution uploads the initial
> device projection. Later uploads replace only the named input. Each execution restarts the
> host scheduler with its initial scalars and retains device arrays, including weights and
> prior outputs. ... Repeated executions can reuse a device recording ..."

A4+ §R2 measured only the **first** `gpu.execute()` — which by design primes/uploaded the 4 MiB
projection to the device (`exec_ns` 5–33 ms) — and inferred "execute re-seeds the projection
every call; no resident-weight execute loop". That inference is wrong for executions 2..N: the
probe never ran a second execute. Upstream's #280 evidence confirms reuse works (their reduce
fixture: 100 checked executions, **one** 8,672-byte projection upload, 200 kernel invocations,
200×8-byte scalar copies, 100×8-byte readbacks, on both 3060s) and asks for exactly:
> "Measure a representative GEMV and qualify its per-launch timing before calling the issue
> delivered." (#280 execution-plan note)

So WP1 is the highest-value thing we can do now: our `tools/a4p_gemv.*` (parity-clean
`A4P_BAD=0`, warp-coalesced 32-lane partials, avoids #272 by writing `part[i]` linear in `i`)
becomes the representative GEMV measurement for #280.

## 2. Work packages

### WP0 — Pin a clean compiler + re-pin the baseline gate (quick, before anything else)

Problem: `briev-infer/README.md` invokes `../briev-lang/target/release/brievc`, but that binary
is rebuilt in place by the concurrent agent from its dirty tree. Do **not** run against it for
evidence.

1. Materialize a pristine source snapshot of the pinned revision **without touching the
   briev-lang repo** and build it under `/scratch` (never `/tmp`):
   `git -C .../briev-lang archive 061d5a1b4 | tar -x -C /scratch/briev-builds/briev-infer-pin-src`
   then `cd /scratch/.../src && CARGO_TARGET_DIR=/scratch/briev-builds/briev-infer-pin-target cargo build --release --bin brievc`
   → binary `/scratch/briev-builds/briev-infer-pin-target/release/brievc`. Record its path + source
   revision in the note; if `origin/main` has moved by then, re-check and record the new hash.
2. Baseline gate with the pinned binary (from `briev-infer`):
   - `brievc test src` → expect **41/41 PASS**;
   - sequential heavies: `brievc test src/heavy/{q12_fwd,q13_prefill,q13_chain,q13_kv_parity,q13_e2e,q16_bcheck,q17_mtp_parity}.bv`
     → goldens unchanged (compare `<name>.golden`, as README documents);
   - record results + compiler revision + binary path in a VITRIOL note.
3. Acceptance: gate output recorded; no `src/` edits in this round.

### WP1 — #280 prepared-session GEMV reuse probe (main deliverable)

New probe pair, committed under `briev-infer/tools/` so the A4+ one-shot baseline stays
untouched:

- `tools/a4p_reuse.abv` — warp-coalesced f32 GEMV (`async node gemv_parts`), same eligibility
  shape as `a4p_gemv.abv` (`part[i]` write linear in work item `i`; reads affine). One geometry
  large enough that per-launch time is work-bound rather than launch-bound: **M=16384, K=1024**
  (16.7M MAC = 33.5 MFLOP per launch; A = 64 MiB f32; 524288 work items; 32-lane partials).
  Keep the already-measured M=1024/K=1024 `a4p_gemv` as the small-geometry baseline reference.
- `tools/a4p_reuse.bv` — host driver (`gpu.prepare/upload_a/upload_x/execute/read_part/close`):
  1. `upload_a` once, `upload_x` (x1) once. Time the **first** `execute` separately
     (`Q280_FIRST_EXEC_NS`) — this includes the initial projection upload.
  2. **Resident steady-state loop**: `ROUNDS` (default 100, `Q280_ROUNDS` env) timed
     `execute` calls, no uploads between them. Record per-iteration ns via
     `ClockMonotonicNs#`; print min/median/mean/total and
     `Q280_GMAC_PER_S` (= `M*K*rounds / total_ns`, and per-median launch).
  3. **Correctness across rounds**: separate verification pass — 8 rounds of
     `execute`+`read_part`, full/ sampled host parity vs reference (bit-exact/≤5e-4 like A4P);
     print `Q280_PARITY_BAD=0`. This is the #271 determinism regression check for repeated
     resident launches.
  4. **Input-update control**: after the 100 resident rounds with x1, `upload_x(x2)` (4 KiB),
     `execute`, read, verify result == x2 reference — proves named-input replacement while
     weights/other arrays stay resident (also the control for "array input change").
  5. Explicit failures: non-zero exit with a named reason if `prepare`, any `upload_*`,
     `execute`, `read_part`, or `close` returns non-zero; `A4P_BAD`-style parity count.
  6. Output lines all prefixed `Q280_` (golden-stable fields; timings can be excluded in
     golden or the probe kept out of `brievc test src` — CUDA tests are not in the default
     suite anyway).
- Transfer counts: one run under `/usr/bin/nsys profile --stats=true -o /tmp/q280 ...` (present
  on host) to report HtoD/DtoH counts and kernel invocations per execution, matching upstream's
  reduce-fixture format (expected: 1 projection upload at first execute, small per-round scalar
  copies, 1 dispatch/round). If nsys capture is noisy/unavailable, record timing-only evidence
  and say so explicitly (no silent fallback).
- Acceptance / evidence: VITRIOL note `2026-12-16-XXXX-q280-prepared-gemv.md` with exact
  geometry, pinned compiler revision, both GPUs (or the single card used), per-launch min/median
  ns, GMAC/s, first-exec contrast, parity lines, nsys counts; a concise evidence comment posted
  on `Randozart/briev-lang#280` (the measurement upstream asked for).
- Out of scope: claiming GMAC/s vs llama.cpp; derived-local write-index kernels (blocked by
  #272 — note it as still open if relevant); byte-port kernels (#281).

### WP2 — Design-only: `sync<group>` + publish-node migration for one Q15 stage (waits for #273)

Deliverable: a short plan section (or separate note) specifying the sanctioned protocol
migration so it is ready to execute the moment native ordered sync dispatch lands:
- Protocol (from language-decisions-2026-12-16): worker nodes join via `sync<group>` (fired
  members' writes visible together); a regular publication node becomes eligible at the next
  guard sample and advances the phase, guarded by explicit completion facts (e.g.
  `[rph == 2 && phaseDone == 1]`); keep the gate's write-overlap checks intact.
- First target: Q15 phase 2 (`ain` — 4 worker nodes + thread-0 `amid` gather/advance); port one
  phase in `tools/gen_q15_reactor.py`, keep the other phases as-is until validated.
- Invariants/tests: Q15 golden step lines unchanged; `sync<group>` negative control (two
  coactive writers in the same group to one global still rejected); unpinned worker-0 loophole
  stays closed (use explicit `on thread w` pins); regenerate + rerun sequential `q12_fwd`/suite.
- No code committed for this until the native path compiles; record in the plan as
  ready-to-execute.

### WP3 — Housekeeping / sharing

- Addendum to `2026-12-16-0832-a4plus-research.md`: correct §R2/R4 (the re-seed observation was
  the first-execute prime; the reuse path is documented and #271 is fixed; residual blockers
  become #272 + #281 + doc/qualification once WP1 measures).
- Comment on #284 with the concrete docs audit gaps found while reading
  `docs/guides/running-abv.md`: missing thread-geometry statement (1 work item = 1 CUDA thread,
  64-thread blocks, grid = ceil(N/64)), missing eligibility summary (writes linear in counter,
  no derived locals per #272), no coalesced GEMV example (point to `tools/a4p_gemv.*` once
  WP1 qualifies the reuse form).
- Memory update with compiler-pin path, probe results, and A4+ correction.

## 3. Invariants (for the whole round)

- **I1:** No edits to `briev-infer/src/` or `src/heavy/` or `.golden` files this round; probes
  live in `tools/`. Pinned by `git status`/diff and the suite 41/41 re-run.
- **I2:** Existing `tools/a4p_gemv.bv` still produces `A4P_BAD=0` on the pinned compiler (the
  small-geometry baseline stays intact and comparable).
- **I3:** Every reported timing carries geometry, round count, pinned `brievc` revision/binary
  path, GPU name and units, and is reproducible from one command in the note.
- **I4:** No silent fallbacks: non-zero session returns / parity failures print the failing
  step and exit non-zero; absent GPU or unsupported session prints an explicit error; if nsys
  evidence is missing, the note says so.
- **I5:** We never modify `briev-lang` (read-only: `git archive`, `git show`, docs read); any
  compiler defect found is filed as an issue per standing rule.

## 4. Named verification tests

1. `WP0-gate`: `brievc test src` = 41/41 with the pinned binary; sequential heavy goldens
   unchanged (`q12_fwd`, `q13_prefill`, `q13_chain`, `q13_kv_parity`, `q13_e2e`, `q16_bcheck`,
   `q17_mtp_parity`).
2. `WP1-parity`: `a4p_reuse` 8-round repeated-execute parity `Q280_PARITY_BAD=0`; x-update
   control line matches; exit 0.
3. `WP1-timing`: `Q280_ROUNDS=100` run prints `Q280_FIRST_EXEC_NS`, per-launch min/median/mean,
   `Q280_GMAC_PER_S`; same numbers reproducible within stated noise on repeat run.
4. `WP1-trace`: nsys run shows expected kernel invocations and copy counts per round (one
   projection upload in the first execute; small scalar copies per round).
5. `WP2` (when #273 lands): one migrated Q15 stage compiles, Q15 golden step lines unchanged,
   negative sync-group coactive-writer control still rejected.
6. `WP0-again`: after all work, `brievc test src` still 41/41 (no accidental src diff).

## 5. Order and rough cost

WP0 (pin build + gate, ~5–15 min) → WP1 (probe design/code/run/nsys, ~1–2 h) → WP2 design note
(~30 min) → WP3 notes/comments/memory (~15 min). WP1 is the deliverable that moves a real
frontier; WP0 protects every number we produce.

## 6. Risks / notes

- The concurrent briev-lang agent rebuilds `target/release/brievc` from a dirty tree — never
  trust that binary; re-check `origin/main` before finalizing evidence and re-run WP0 if the pin
  moved.
- `ClockMonotonicNs#` per-execute wall includes the stream sync inside submit (real
  per-token-style latency); also report a "back-to-back total" to expose sync cost.
- Probe uses one GPU (GPU 0); note the device name/UUID in evidence. The host has another
  agent's load — compare repeats, not absolute cross-machine numbers.
- `brievc` is not on PATH; always invoke the pinned binary explicitly (README's
  `../briev-lang/target/release/brievc` is the unpinned one).
