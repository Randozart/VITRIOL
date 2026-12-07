# RS replay port — plan (2026-12-06)

Implements the replay-rollback path that `LLAMA_RS_REPLAY` already asks for, so the recurrent-state
cache stops carrying `1 + n_rs_seq` full S planes. Research and measurements:
`rs-replay-port-research-2026-12-06.md`. Prior art: `kintsugi-engine-8f12baacf` (MIT), which ships this
path in production.

## Why

The lane profile (`-c 229376 -np 1 --spec-draft-n-max 3`) needs 598.50 MiB of recurrent state that the
reference engine does not need, because it runs replay and we gate it off. `LLAMA_RS_REPLAY=1` +
`VITRIOL_RS_REPLAY_OP=1` measures **171.05 MiB** at the same shape: **−427.45 MiB**. The flip failed by
62 MiB. `n_rs_seq = spec.n_max` (`common/common.cpp:1800`), so every speculative profile on this host
pays the same multiplier, including the blessed MTP-2 daily driver.

## Invariants

| # | property | pinned by |
|---|---|---|
| **I1** | Replay off (unset/0) ⇒ recurrent sizes, state bytes and greedy output identical to today | `test-rs-replay-sizes` (sizes), `check-one-engine.sh golden_corpus` (8 prompts), state-write golden hash |
| **I2** | At `n_seq_max=1, n_rs_seq=3`: RS total 598.50 → 171.05 MiB ±5 MiB | `test-rs-replay-sizes --replay` |
| **I3** | A state saved with a non-zero rejected count restores and continues identically to an uninterrupted run | `check-one-engine.sh rs_replay_roundtrip` |
| **I4** | Non-GPU / non-raw-gate config refuses replay with a warning and keeps working via the snapshot path; never aborts | `test-rs-replay-gate` (CPU + offload cases), manual `-ngl 0` repro |
| **I5** | A plain state read by a replay engine, or a replay state read by a plain engine, is rejected with an error (no silent corruption) | `test-rs-replay-gate --mismatch` |
| **I6** | Kintsugi still loads and decodes ≥ 12 t/s with replay on | `check-one-engine.sh kintsugi_loads` |
| **I7** | Golden exactness not worse than today (7/8) | `check-one-engine.sh golden_corpus` |

## Stages

### P1 — refusal gate (no behaviour change when replay is off)

`llama_memory_recurrent` ctor: the replay decision must be a single predicate that also requires the
preconditions the kernel actually has, and must fall back with a warning instead of asserting later.

Current: `replay_decided = rs_replay_op_ready && rs_replay_want && n_rs_seq > 0 && n_seq_max == 1 &&
hparams.ssm_d_state > 0 && hparams.ssm_dt_rank > 0` (`engine/src/llama-memory-recurrent.cpp:96-107`).

Add: every recurrent layer must be offloaded (`offload` and `model.dev_layer(il)` is a GPU device for all
filtered layers) and raw gates must be activatable (the same condition `delta-net-base.cpp:560` asserts).
Remove the `VITRIOL_RS_REPLAY_OP` stage gate; `LLAMA_RS_REPLAY` becomes the opt-in and
`VITRIOL_RS_REPLAY=0` the kill switch.

Test: `engine/tests/test-rs-replay-gate.cpp` — constructs contexts on CPU and asserts replay is off and
`get_replay() == false`, with the intended warning; asserts no abort.

### P2 — state serialization (correctness core)

Ours hardcodes `s_trans = 0` (`:1048`) and has no pending plane in `state_write_data`/`state_read_data`
(`:1046`, `:1245`). The lane saves slots, so this is mandatory.

Port from the reference (`src/llama-memory-recurrent.cpp:780-1300`): `cell_ranges_s`, `cell_masks`,
`s_trans = 2` when replay, pending rows, and the bidirectional refusal of a mismatched `s_trans`
(`:1151-1152`). Keep the byte layout identical to the reference so a reference checkpoint is readable
(the cheapest independent check of the format).

Test: `test-rs-replay-gate --mismatch` (I5) plus `rs_replay_roundtrip` in the harness (I3).

### P3 — enable

Default path unchanged (replay off unless `LLAMA_RS_REPLAY` is truthy). Document the env in
`docs/` and emit one INFO line on engagement:
`llama_memory_recurrent: replay rollback active: S plane 1×, pending P=<n_rs_seq> tokens/seq, −<MiB>`.
Because INFO is suppressed without `-lv 5`, engagement must also be observable as a VRAM/size delta.

Test: `test-rs-replay-sizes` (I2).

### P4 — prove

1. Port `examples/rs-rollback/{rs-rollback.cpp,rs-rollback-multi.cpp,CMakeLists.txt}` from the reference
   (193 + 249 lines). They compare a rollback+replay run token-for-token against a no-rollback run — the
   real proof that replay reproduces the snapshot semantics.
2. Add to `engine/tests/check-one-engine.sh`:
   - `rs_replay_sizes` — assert 598.50 → 171.05 MiB at the lane shape (I2)
   - `rs_replay_golden` — 8-prompt corpus with replay on (I1/I7)
   - `rs_replay_roundtrip` — save with a rejected count, restore, continue (I3)
   - `rs_replay_refusal` — `-ngl 0` + `LLAMA_RS_REPLAY=1` warns and serves (I4)
3. Decode A/B with and without replay at 4k on GPU0 (expect neutral; rollback only costs on rejection).

These are harness checks, **not ctest gates**, because they need a real model — the matvec lesson.

### P5 — flip the lane

Only if P1–P4 are green and the measured headroom is positive: stop the lane, set their exact profile,
restart, then the endpoint checklist (`/health`, `/kv-policy`, `/ctx/resize`, decode, needle at depth).
Rollback snapshot + 41 profiles remain the escape hatch.

## Out of scope

- `--spec-draft-n-max-tail` (separate blocker, `6a27f86`).
- The `state_rows` / `gated_delta_net_rows` ring-path optimization in the reference: a decode-speed
  feature, independent of memory, and it changes the op signature. Not needed for this port.

## Risks

- Rollback becomes O(P) per-token GDN work instead of a memcpy. Only on rejection; measure.
- Replay runs pending tokens through the per-token kernel. It **may** reduce the 7/8 greedy drift;
  treated as a hypothesis (measured in P4), never as a promise.
- Model/arch scope: GDN hybrids only (`qwen35`, `inkling2`, future GDN). Non-GDN models must keep the
  snapshot path (I4).

---

# Results (2026-12-06, same day)

Commit `13487c6`. Four files: `engine/src/llama-memory-recurrent.{cpp,h}`,
`engine/src/llama-graph.{cpp,h}`.

## Stage status

| stage | state | evidence |
|---|---|---|
| **P1 refusal gate** | done | `LLAMA_RS_REPLAY=1 -ngl 0` used to abort at `delta-net-base.cpp:560`; it now warns (`LLAMA_RS_REPLAY ignored (preconditions unmet …)`) and serves via the snapshot path |
| **P2 serialization** | written, compiles | `s_trans = 2` + pending rows + `cell_masks`, bidirectional refusal; **never exercised** — no save/restore round-trip has run |
| **P3 enable** | partial | engagement observable via the size line and `VITRIOL_RS_TRACE=1`; the promised single INFO line was not added (the size line carries it) |
| **P4 prove** | **blocked** | harness checks not written; `rs-rollback` examples not ported; prefill defect below |
| **P5 flip** | not attempted | correctly — see below |

## Measurements (Kintsugi-27B-12G, `-np 1`, MTP n=3, GPU0)

| quantity | replay off | replay on |
|---|---|---|
| recurrent state (R+S+P) | **598.50 MiB** | **171.05 MiB** |
| golden corpus vs no-spec | **7/8** identical | not measured |
| prefill, 12 tokens | **862 ms** | **255,216 ms** ← defect |
| decode | 18.4 t/s | 29.4 t/s (draft variance, same process) |

`−427.45 MiB` confirms **I2** with room to spare: the flip failed by 62 MiB. The state is
`O(slots) × (1 + n_rs_seq)`, so the saving applies to every speculative profile on this host —
including the blessed `mtp2` daily driver, which pays a 3× multiplier today.

**I1** (replay-off parity) holds where measured: the 7/8 corpus result is unchanged from the
pre-port baseline. **I3, I5, I6, I7 under replay** are unmeasured. **I4** (refuse, never abort) is
verified for the CPU case.

## The blocking defect

Prefill with replay is 296× slower, and it is **not** kernel cost: GPU utilisation is 1% with a
single host thread spinning, while decode in the same process is fast. The replay op is being placed
on the CPU for the prefill graph. The reference engine at the same shape does 740 ms with replay on.
Recorded as BUGS.md #7 with the ordered next checks (`GGML_SCHED_DEBUG=2` on the prefill graph;
whether the host-resident `s_pinfo` input drives the split; the prefill ubatch split, which the
trace suggests is not `llama_memory_recurrent::init_batch`).

An earlier reading of the same data — "the replay kernel is 296× slower" — was wrong. A path at 1%
GPU utilisation is not compute-bound; the owner caught it. Recorded here so it is not re-derived.

## Two bugs the port exposed (both fixed, BUGS.md #8 and #9)

1. **Hybrid inputs skipped the replay planes.** `llm_graph_input_mem_hybrid*` duplicated the
   `s_copy` fill and never wrote `s_pinfo`/`s_copy0`, so the op read an uninitialised info tensor.
   Fixed by adopting the reference's `set_input_rs()`.
2. **The S gather used snapshot indices on a one-row plane.** `s_copy()` returns
   `rs_idx*size + src0`; valid for R (4 rows), out of bounds for a replayed S (1 row). The trace
   caught `idx=3` immediately before the illegal access. Fixed by routing on plane height.

## Process hazards found (worth remembering)

- **The fork's format hook runs `clang-format` on engine sources after an edit.** It injected
  ~25 lines of unrelated churn into `llama-memory-recurrent.cpp` twice. Engine files must be
  patched by script (`python3` + exact-string replacement), never through the edit tool.
- **`compute-sanitizer` leaks**: its `TreeLauncherSubreaper` survives killing the server and held
  ~7.9 GiB on GPU0. Clean up with `pkill -9 -f "TreeLauncherSubrea[p]er"` — the bracket keeps the
  pattern from matching the killing shell.
- **`ptrace_scope=1` blocks gdb attach**, so host-vs-device attribution has to come from
  `nvidia-smi` utilisation plus `/proc/<pid>` thread state, or from in-process traces.

## Next session, in order

1. Fix the prefill placement (BUGS.md #7). No flip, no harness work before it.
2. Then P4: port `examples/rs-rollback/{rs-rollback,rs-rollback-multi}.cpp`, add the four harness
   checks, measure I3/I5/I7, and the decode A/B.
3. Then P5: the lane flip with the reference profile and the endpoint checklist.

## Post-commit verification (same day)

The engine's own state test is the closest check to I1/I3 available without new code:

- **`test-save-load-state` — 8/8 PASS** on GPU0 (Kintsugi-27B, `-ngl 99 -c 2048 -np 1`,
  `LLAMA_HEAD2=512`). Every case exercises the rewritten `state_write_data`/`state_read_data` in its
  plain (`s_trans = 0`) form: baseline, sequence-removal isolation, state load, host/device seq copy,
  both scatter variants, blob round-trip. So the serialization refactor did not disturb the
  non-replay path, and the new mismatch refusal does not reject a legitimate plain state.
  (On CPU the same test is unusable — 27B at ~0.3 tok/s — which is why the first attempt looked
  like a hang.)
- **`test-recurrent-state-rollback` — cannot run on this card, by allocation.** The test hard-codes
  `n_rs_seq = 8` (`engine/tests/test-recurrent-state-rollback.cpp:14`), i.e. nine S planes:
  it asks for a **1346.62 MiB** RS buffer beside 9.2 GiB of weights and dies in `cudaMalloc` before
  any assertion. Not a regression — the snapshot form has always cost that — and it is precisely
  the case replay removes: one S plane is 144.00 MiB, so the same test should fit once replay is
  correct. Worth wiring as the first replay-vs-snapshot equivalence test after BUGS.md #7.

The `ctest` suite as a whole does not run on this host: `test-generate-models` fails on a model
fixture (`key not found in model: inkling2.attention.qk_clip`), which blocks its dependants
(`test-save-load-state`, `test-recurrent-state-rollback*`) as "Not Run"; the tokenizer/quant/backend
targets fail for missing vocab/model data. None of these touch the files in `13487c6` — the fixture
failure reproduces on model *loading*, before any memory module is constructed.
