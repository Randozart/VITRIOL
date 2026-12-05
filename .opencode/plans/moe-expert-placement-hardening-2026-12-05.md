# Plan: MoE expert-placement hardening (probe removal, sparse-path clarity, scheduler prefetch)

**Date:** 2026-12-05
**Mode:** PIPELINE (owner: "commit these, make sure your conclusions are documented and get to work")
**Predecessors:** `moe-expert-placement-research-2026-12-05.md`, `moe-cache-stage0-2026-12-05.md`
**Scope (confirmed):** catalogue items **A** (kill the O1b probe), **C** (make the sparse-path switch explicit + advisory), **B** (port scheduler `prefetch_split` + `fast_async_host_input`). Item **D** (MoE cache) is explicitly **out of scope** — it needs PR #33130 merged and a model that exceeds VRAM. Item **E** (Ozaki) is a no-op on this hardware.

---

## 1. Why each item, in one line

| item | evidence | effect |
|---|---|---|
| **A** | `ggml-cuda.cu:6229-6249` builds a `std::string` + static `std::set` insert per `ffn_*` `MUL_MAT_ID` on every `supports_op` call (per graph build, per ubatch) and prints unbounded stderr | removes per-ubatch overhead and log noise; stops future investigations being misled by probe lines |
| **C** | sparse copy requires `USAGE_WEIGHTS && is_host` (`ggml-backend.cpp:1686-1690`); store/lazy buffers fall through to whole-tensor copies (`:1778`); `docs/engine-settings.md` describes `n_cpu_moe` only as a placement hint | users stop silently losing the fast path; `vitriol serve --plan` says so out loud |
| **B** | master has `prefetch_split` (`ggml-backend.cpp:1267`, `:2277`) and `fast_async_host_input` (`:1278`, `:2437`); fork has neither | host-weight copies overlap compute instead of serialising — helps every oversize/partially-offloaded model |

## 2. Stages

### Stage A — remove the O1b probe
- Delete the probe wrapper in `engine/ggml/src/ggml-cuda/ggml-cuda.cu` and point the device interface at `ggml_backend_cuda_device_supports_op_inner`.
- No behaviour change: the probe's return value was already `_inner`'s.

### Stage C — explicit sparse-path semantics
- `docs/engine-settings.md` (E-model.n_cpu_moe): state that `-cmoe`/`-ncmoe` is the switch that puts experts in a host buffer and therefore the precondition for the sparse used-expert copy, and that `VITRIOL_LAZY`/store-backed expert buffers do *not* qualify today.
- `engine/docs/models.md`: one paragraph in the MoE section (same content, engine-facing).
- `scripts/vitriol` `serve --plan`: when the plan verdict is "does not fit" **and** the model is MoE-shaped **and** `n_cpu_moe = 0`, print one advisory line naming `-ncmoe <layers>` as both the placement and the fast-path switch. Advisory only — no config rewrite, no behaviour change, `--plan` still exits 0/2 as today.

### Stage B — scheduler prefetch + fast async host input (PARTIAL: B1 done, B2 deferred)
- Add `caps.fast_async_host_input` to `ggml_backend_dev_caps` (ggml-backend.h), default false; set it true only where `set_tensor_async` is genuinely async (CUDA).
- Port master's structure into the fork's `ggml_backend_sched_compute_splits`: factor the input-copy block into `ggml_backend_sched_copy_input()` **without** the `callback_copy` hook (that is Stage D's business), keep our used-expert range branch intact and byte-for-byte identical in effect, and add:
  - `prefetch_split` / `n_prefetched` / `prefetch_events` / `prefetch_backend_id` state,
  - the `fast_async_host_input` early-async branch.
- Kill switch: `VITRIOL_SCHED_PREFETCH=0` disables both new paths (env read once, into a static). Default on.
- If prefetch proves structurally incompatible with the fork's inline expert branch, stop and report rather than half-porting.

## 3. Invariants

Each invariant is a property, and each is tied to the named test/check that pins it.

- **I1 — Probe is gone.** The string `VITRIOL_SUP` exists neither in the CUDA backend binary nor in any load log.
  *Pinned by:* `check-moe-placement.sh::no_probe` (`strings libggml-cuda.so | grep -c VITRIOL_SUP` == 0, plus a load log grep).
- **I2 — `supports_op` verdicts unchanged.** The device interface still routes `supports_op` to the same implementation that produced the pre-change verdicts (removal is not a behaviour edit).
  *Pinned by:* the whole `test-backend-ops` suite over CUDA (`ctest -R backend-ops`), which exercises `supports_op` for every op.
- **I3 — Sparse copy semantics unchanged.** With prefetch disabled (`VITRIOL_SCHED_PREFETCH=0`), the graph-split input copy behaves exactly as before: same buffers, same order, same expert-range coalescing.
  *Pinned by:* `test-backend-ops` green with the switch off, plus a graph-dump comparison (`VITRIOL_GRAPH_DUMP=1`) of a fixed small model before/after showing identical splits/inputs.
- **I4 — Default-on prefetch is output-identical.** For a fixed prompt and greedy sampling, generated token ids are identical with `VITRIOL_SCHED_PREFETCH=0` and `=1`.
  *Pinned by:* `check-moe-placement.sh::decode_equivalence` (two runs, same prompt, compare token ids from `/completion`).
- **I5 — No regression without host weights.** A fully-resident model (no host weights, e.g. gemma-3-1b `-ngl 99` fully on GPU) produces identical output and no new synchronisation stalls.
  *Pinned by:* the same equivalence check on the dense model.
- **I6 — Advisory is advisory.** `vitriol serve --plan` exit codes and verdict lines are unchanged; the new MoE advice line appears only when the model does not fit **and** `n_cpu_moe = 0`, and never rewrites config.
  *Pinned by:* `check-moe-placement.sh::plan_advisory` (sandboxed HOME, two configs: fits → no advice; oversize MoE → advice; exit codes 0/2 preserved).
- **I7 — Docs match code.** `docs/engine-settings.md` describes `n_cpu_moe` as the fast-path switch; `engine/docs/models.md` states the host-buffer precondition.
  *Pinned by:* `grep` assertions in `check-moe-placement.sh::docs` (the phrases that would have prevented this investigation must exist).

## 4. Named tests / checks

New script: `engine/tests/check-moe-placement.sh` (bash, no GPU requirement except where noted), covering `no_probe`, `docs`, `plan_advisory`; plus C++/ctest reuse for `backend_ops` and the graph-dump comparison. The two GPU checks (`decode_equivalence`, `resident_equivalence`) run only when a free device is detected, and must not touch `vitriol-server.service`.

## 5. Rollback

- A: revert the commit (single file).
- C: docs revert; the advisory line is one `if` in `--plan`.
- B: `VITRIOL_SCHED_PREFETCH=0` restores the old path without a rebuild; full revert otherwise.

## 6. What this plan deliberately does not do

- No MoE cache (needs #33130 + a >VRAM model).
- No `-ngl` behaviour change and no claim about it: the retracted measurement is replaced by `-lv 5` diagnostics, not by code changes.
- No attempt to make store/lazy buffers count as host weights — noted as a follow-up, not done here, because it changes which buffers take the sparse path and needs its own measurement.


---

## 7. Execution record (2026-12-05)

| stage | status | commit | evidence |
|---|---|---|---|
| **A** remove O1/O1b probes | **DONE** | `14af9df` | probes gone from source and `.so`; `test-backend-ops -b CUDA0 -o MUL_MAT_ID` 880/880; `check-moe-placement.sh no_probe` green |
| **C** sparse-path docs + `--plan` advisory | **DONE** | `926d5ab` | `check-moe-placement.sh docs plan_advisory` 11/11; advisory fires only for MoE + short + `n_cpu_moe=0`, exit codes 0/2 preserved |
| **B1** looped-arch `-ngl` warning | **DONE** | this commit | warning fires: `24 physical layers serve 48 execution slots` / `use -ngl 49`; `check-moe-placement.sh looped_warn` green (GPU) |
| **B2** scheduler `prefetch_split` + `fast_async_host_input` | **DEFERRED** | — | see below |

### Why B2 is deferred rather than half-ported

Reading master's implementation (not the earlier summary) changed the shape of the
change: `prefetch_split` is a **D2H prefetch of earlier-split compute results**
(`ggml_backend_tensor_get_async`, master:2265) with guards on `USAGE_COMPUTE`,
"not written by this split", and a host-buffer destination — it is not an H2D
weight prefetch. A faithful port therefore needs:

1. `prefetch_tried/prefetched/n_prefetched/prefetch_events[]` state plus the
   per-split prefetch pass (~60 lines) in `ggml_backend_sched_compute_splits`;
2. the consumer side inside the input-copy path (event wait instead of a full
   backend sync), which in our fork lives **inside** the same loop as the bespoke
   used-expert range copy — i.e. it must be factored out first, in the hottest
   path of a live engine;
3. `fast_async_host_input` requires a new field in `ggml_backend_dev_caps`
   (ABI to every backend) for a gain our fork already mostly gets: it tries
   `cpy_tensor_async` before syncing.

Doing that in one pass, without a 2-card measurement window to prove output
equivalence and a benefit, risks the operator's live lane for an unproven win.
The plan's own rule applies: stop and report rather than half-port.

**Next step when scheduled:** factor `ggml_backend_sched_copy_input()` out of our
`compute_splits` (pure refactor, I3 pinned by a graph dump), then add prefetch in
a second commit behind `VITRIOL_SCHED_PREFETCH`, then measure on the real 2-card
204800 profile.

### Measurement caveat recorded during the work

Same config (`-ngl 24 -ncmoe 24`, Inkling, c=2048, GPU0) measured 0.10 t/s and
then 0.84 t/s in two runs minutes apart. GPU0 is a desktop card (kwin, Discord,
Unity, Electron ~1-2 GiB and CPU contention), and this configuration is
CPU-bound by construction (25 of 49 slots on CPU). No conclusion about the
engine should be drawn from single-card Inkling throughput; only the *placement*
lines (`offloaded 24/49`) are trustworthy there.
