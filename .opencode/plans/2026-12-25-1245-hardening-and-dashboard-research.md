# RESEARCH — Hardening VITRIOL against AI-iteration regressions + a decision-level dashboard (2026-12-25 12:45)

Mode: RESEARCH (read-only; this note is the only file created).
Sources: repo code/tests/plans at `main` @ `8ac6c99` (after `d952c02`, `0d70153`,
`220c1de`, `5c4ab2e`), live engine probes (`/props`, `/metrics`, `/slots`), live
`nvidia-smi` queries, and two external references (Prometheus naming, vLLM metrics).

## 0. TL;DR

VITRIOL's recent slow-downs and crashes were not single bad lines; they were **emergent
policy decisions** spread across the launcher, engine (`server-context`, `llama-*`,
`ggml-*`, model files), sidecar (`lull_slot_persist.py`), router (`vitriol-router.py`),
and the operator's live profile/systemd state. Almost none of those interactions are
under CI, and the engine only reports *counters* and *free-text logs*, not **why** it
chose a branch. The hardening answer is:

1. **Make every engine choice a named, pure, deterministic plan** (`prompt_cache_plan`,
   `ubatch_plan`, `attention_plan`, `kv_tier_plan`, …) whose output is executed and
   emitted as a structured decision event — so the same enum drives logs, metrics,
   tests, and dashboard.
2. **Put decisions under contract tests and CI**: the engine isn't even built in
   `.github/workflows/ci.yml` today, and `scripts/test_vitriol_router.py` isn't run
   either; add CPU engine tests + Python router tests + contract fixtures, and keep the
   GPU scratch scripts as a mandatory pre-deploy/nightly gate.
3. **Expose facts, not guesses**: add engine `/runtime`, `/memory`, `/decisions`
   (or extend `/props`/`/metrics`), feed the existing rich `/metrics` + `/cache` +
   router `/router/status` + NVML/PCIe/host probes into `vitriol-tui`, and remove
   reliance on scraping free-text logs.
4. **Show the full resource ledger**: weights / KV in VRAM / KV in host RAM / graph
   arena / checkpoint ring / free VRAM / host MemAvailable; per-GPU PCIe link
   gen/width (current vs max), throughput, and topology; and per-slot "why" lines
   (`pure_append` vs `checkpoint_rollback` vs `full_reset`, ubatch mode, attention
   path, KV tier).

## 1. What the last two days proved (incident inventory)

| incident | symptom | real cause landed at | caught by |
|---|---|---|---|
| 4-slot launch OOM/SEGV (`2026-12-24`) | SIGSEGV in `ggml_gallocr_alloc_graph`; 60k prefill OOM | launcher passed `-c 204800` with 2 × 184,320 per-slot cap; graph reserve failed and stale placement dereferenced NULL (`llama-context.cpp`, `ggml-alloc.c`) | live core dump; W1/W2 fixes (`41904ea`, `e3783b2`) |
| banded dense fallback OOM (`bc232e1`, `d952c02`) | 4.88 GiB CUDA reserve failure → `Compute error.` | Inkling2 `build_attn_banded_rel` refused multi-seq ubatches; dense `kq_b` O(n_kv × ub × heads) | live 22:31 GPU1 log; needed both W1b banded layout and per-seq ubatches |
| decode regression from per-seq split | 2 × 1-token decode became two forward passes | `llama-memory-hybrid-iswa.cpp` always passed `per_seq=true` for Inkling2 | diagnosis of 0.8–1.1 t/s decode; fixed in `d952c02` (>8 tokens gate) |
| stale restored sidecar state (`2026-12-25 11:15`) | first turn re-prefilled 80k/70k from zero (`restored state overshoots the match`) | router restarted/TTL-expired sessions landing on a different slot whose `slotN.bin` held another point; checkpoint ring not persisted | live log lines; fixed indirectly via affinity TTL/persistence (`0d70153`) |
| busy pinned slot cache clobber (`5f7b6c4`) | progress reset 0.48 → 0.09 mid-prefill | `get_available_slot` returned a busy pinned slot, then the similarity/update_cache path ran `prompt_save`/`prompt_load` on the in-flight slot | live scratch/log observation |
| router spill/affinity misplacement (`0d70153`) | both long Codex sessions on GPU1, GPU0 idle; prefill 90–98 t/s per slot | spill gate blocked GPU0 for any `est_tokens > 16384`; expired affinity lost previous card/slot | diagnosis + unit tests only after the fact |
| prompt-cache regression/gate (`d952c02`) | 16–23k token re-prefill every turn despite ring=8 | SWA checkpoint gate rolled back to old user-start checkpoint; `pos_min_thold` rule + py hybrid `seq_pos_min` | live logs + diagnosis |

Every one crossed a component boundary and was only visible from live logs or
`/metrics` deltas. The repo has good unit tests for individual mechanisms
(`engine/tests/test-batch-alloc.cpp`, `test-alloc.cpp`, `test-chat.cpp`,
`scripts/test-banded-unified.sh`, new `scripts/test-pure-append.sh`,
`scripts/test_vitriol_router.py` 36 tests, `vitriol-tui`/`officina` tests), but they
are not wired into a forcing gate.

## 2. Why regressions are easy in the current architecture

### 2.1 Decisions are implicit and distributed, not named/testable units

- `server-context.cpp` is ~6,000+ lines and branches on `n_past`, `pos_min`,
  `pos_max`, `pos_min_thold`, `restored_covered`, `slot.prompt_restored`,
  `ctx_tgt_seq_rm_type`, `n_rs_seq`, `has_new_tokens` inside one slot-start path
  (`engine/tools/server/server-context.cpp:3743-4030`). Only recently did it gain a
  pure-append branch (`:3947`) and a diagnostic line (`:3959-3966`).
- Attention path selection is split between `inkling2.cpp` (`is_swa`,
  `n_tokens > 32`, `flash_attn`, line 702), `llama-graph.cpp` (`build_attn_banded_rel`,
  `get_n_kv_pos_contiguous`, `use_pos`, lines 3328-3445), `llama-kv-cache.cpp`
  (`get_n_kv_pos_contiguous`, tiered KV, lines 1434-1502, 330-368), and
  `llama-memory-hybrid-iswa.cpp` (`split_equal(..., per_seq)`, lines 84-94).
- Prompt cache state/restore is spread over `server-task.cpp` (`disk_find_best`
  scoring/f_keep, `prompt_load`, lines 1929-1986, 2814-2925), `server-context.cpp`
  (`get_available_slot` LCP/LRU/update_cache, lines 1800-1918), the sidecar
  (`scripts/lull_slot_persist.py:174-221`) and the router
  (`scripts/vitriol-router.py:367-430`). Each has its own policy, none share a
  machine-readable contract.
- Environment switches are read directly at scattered static call sites, e.g.
  `VITRIOL_KV_VRAM_CELLS` in `engine/src/llama-kv-cache.cpp:338`,
  `VITRIOL_INKLING_BANDED_LOG`/`VITRIOL_NO_BANDED` in `llama-graph.cpp:3340-3360`,
  `VITRIOL_GPU_SM_CAP` in `ggml-cuda.cu`, `VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES`
  in C++ and mirrored in router `estimate_tokens`
  (`scripts/vitriol-router.py:303-360`). Static locals cache values per process; no
  single runtime manifest says what is active.

### 2.2 CI does not test the engine or the router policy

`.github/workflows/ci.yml` has only:
- `rust` matrix (8 crates, `cargo fmt`/`clippy --all-targets`/`test`) — no `engine/`;
- `node` (`officina`: npm test + typecheck) — lines 49-64;
- `python`: only `ruff E9,F63,F7,F82` + `compileall` — lines 66-78; it does **not** run
  `scripts/test_vitriol_router.py` or other Python tests;
- `shell`: `shellcheck --severity=error scripts/*.sh` — line 86 (syntax only);
- `secrets`/`docs`.

There is **no CI job for**:
- `engine/tests` (42 `llama_build_and_test` targets exist, including our new
  `test-batch-alloc` / `test-chat` / `test-alloc`; `engine/tests/CMakeLists.txt:162-393`);
- router `unittest` suite;
- any GPU/scratch regression (`test-pure-append.sh`, `test-banded-unified.sh`,
  `test-kvtier-smoke.sh`);
- launcher/config/argv contract (`scripts/vitriol`), service unit validation, or
  dashboard golden fixtures.

The `repo-hardening-2026-11-02.md` backlog already noted "self-hosted CUDA engine smoke
workflow" as optional. It is now the gap that lets decisions regress silently.

### 2.3 Cross-component copies drift

- Router `estimate_tokens` duplicates the engine's Responses flattening rules (flat
  `function`, codex-app skip, 32 KiB namespace budget). Any change to
  `server-chat.cpp` must be mirrored by hand.
- TUI parses engine **log text** (`vitriol-tui/src/request_metrics.rs`,
  `poller.rs` decode/perf parsing); log wording changes can silently zero dashboard
  values. Current dashboard model already has slots/prompt counters (`model.rs:43-160`)
  but no decisions.
- Sidecar restore and router affinity are independent state machines; the 11:15
  stale-restore incident happened because router chose a different slot than the one
  holding matching `slotN.bin`.
- Launcher config → argv → engine behavior crosses shell/Python/C++/systemd with no
  single validation contract (pool arithmetic was only caught by a crash).

### 2.4 Runtime fallbacks are silent (no counters/events)

- Dense attention fallback (the 4.88 GiB OOM path), checkpoint rollback, full prompt
  reset, graph reserve retry/failure, and cache restore rejection are visible only as
  log strings (`SRV_WRN`/`SLT_INF`); they are not Prometheus counters or dashboard
  facts. A regression can look healthy (`/health` ok) while re-prefilling 20k tokens
  every turn.
- `server_common.h:440` `server_metrics` is already rich (TTFT/ITL/queue histograms,
  LCP buckets, cache hit ratio, graph capture counts, KV disk counters,
  `engine/tools/server/server-task.cpp:1500-1704`), but there is no
  branch/policy counter or memory-allocation metric.

### 2.5 Dashboard covers averages, not choices or resource ledger

`vitriol-tui` today polls `/props`, `/slots`, `/metrics`, `/v1/models`, plus
`nvidia-smi` (memory/util/temp/power/clocks/processes); `caduceus.rs` separately
polls the Caduceus gateway (20129), **not** the VITRIOL 4-slot router `/router/status`.
The dashboard cards show:
- Engine: service/API/port, running model/profile, placement VRAM, draft acceptance,
  per-slot `filled/window · busy` (`vitriol-tui/src/ui.rs:178-255`);
- Decode: slots active, TTFT, KV I/O from autosave journal, restore, last prompt
  new/cached, timings, cache hit %, last decode, perf (`ui.rs:381-505`);
- GPU: VRAM/util/temp/power/clocks/processes (`ui.rs:257-360`).

It does **not** show:
- which cache branch the engine took per request (`pure_append` / checkpoint rollback /
  full reset / restored) or why; the number of fallbacks;
- ubatch mode / attention path (banded contiguous vs explicit-pos vs dense) or graph
  arena reserve bytes/failures;
- memory allocation breakdown (weights vs KV VRAM vs KV host vs arena vs free);
- KV tier split (VRAM cells vs host cells, per slot), checkpoint ring bytes, host
  `MemAvailable`, sidecar slot-file sizes, `/cache` RAM/disk state (the `/cache`
  endpoint exists at `server.cpp:250`; TUI never polls it);
- router state (`/router/status`: upstreams, slots, sessions, reserved counts, decisions);
- PCIe link gen/width/throughput/topology;
- engine restart count (`NRestarts`), active env/flags (`smcap`, `vram_cells`,
  `ctx_checkpoints`, `per_seq`, `cache_ram`), service build/fingerprint vs configured.

### 2.6 PCIe is only a calibration afterthought

- `vitriol-tui/src/nvidia.rs:24` queries only `index,uuid,name,memory.used,memory.total,
  utilization.gpu,temperature.gpu,power.draw,power.limit,clocks.sm,clocks.mem` — no PCIe.
- `libvitriol/src/probe.rs:57` queries `pcie.link.gen.current` / `width.current` only
  at calibration (`hardware.json`), only current values, not max or throughput.
- `scripts/vitriol:2073-2113` writes pcie gen/width for **GPU 0 only** in
  `hardware.json` at calibration time.
- `vitriol-governor/src/observe.rs:14-65` uses NVML only for free VRAM + foreign
  compute tenant.
- Live query today: both GPUs report `pcie.link.gen.current=3`, `.max=3`,
  `width.current=16`, `.max=16` while busy; `nvidia-smi topo -m` = `PHB`. The AGENTS.md
  note "GPU 0 reports Gen1 while idle, gen.max=3" means a dashboard must distinguish
  **idle link downshift** from a degraded link, not alarm blindly. The engine's
  tiered-KV design puts cells beyond `VITRIOL_KV_VRAM_CELLS` in host RAM
  (`llama-kv-cache.cpp:330-368`), so this link actually carries model traffic at depth.

## 2.6 Logs: complete but noisy — show slot progress, not every 256-token chunk

(Operator follow-up 2026-12-25: "logs are complete-ish, but they show a lot of redundant
information, whereas I just want to see the progress of each slot." See also §2.7 on
output-length caps.)
Measured live noise (2026-12-25 12:20–12:25 logs, 715 lines total for two
engines):

- `/tmp/opencode/vitriol_gen.log` 474 lines, of which **428 are `I slot print_timing`** (440 `I slot`);
- `/home/randozart/vitriol-gpu0/.vitriol/logs/vitriol_gen.log` 241 lines, **179 `print_timing`**
  (214 `I slot`);
- sources: `SLOT_STATE_PROCESSING_PROMPT` calls `slot.print_timings_pp()` on **every decode
  iteration** (`engine/tools/server/server-context.cpp:4087`), and `print_timings_pp()`
  (`:671-683`) emits a line for each 256-token chunk once prompt time ≥3 s — a 60k prefill
  produces ~230 near-identical `prompt processing, n_tokens = …, progress = …, t = … s /
  … tokens per second` lines. Decode likewise calls `slot.print_timings_tg()` from
  `post_decode()` every ≥3 s once `n_gen ≥ 100` (`:650-668`; call sites `:4558,4722`), so
  a 1,900-token generation adds ~180 `n_gen = …, tg = …, tg_3s = …` lines at ~2 t/s.
- Useful signal in the same logs: only **22 `W srv`** (skipped Responses tools, disk
  fetch, overrides), **6 `I srv`**, **2 `I cmn`**, 1 `W slot`; the rest is slot
  timing spam. When a slot runs at 1.9 t/s the log fills with duplicate progress rows
  instead of the decision summary/total.

The fix belongs in the engine log emitter (not just the dashboard parser):

1. **Throttle/summarize progress at the source** (`print_timings_pp`,
   `print_timings_tg`): keep one line per slot per meaningful interval (e.g. 10 s or
   ≥10% prompt progress) instead of every ubatch; print a single final `slot done` line
   with totals (`n_prompt_processed`, `prompt_ms`, `n_gen`, `gen_ms`, `tps`, `cached`).
   A `VITRIOL_LOG_SLOT_PROGRESS=0|1|verbose` env can restore per-chunk lines for
   debugging; default concise. Existing log parsers/TUI (`request_metrics.rs` parses
   `prompt eval time = …` lines) keep working because totals are unchanged.
2. **Keep a structured progress line** at the same cadence (JSON or `key=value`):
   `slot=0 task=17527 phase=prefill processed=166570/81327 (20%) filled=81327 cached=64740
   tps=338 elapsed=53.4s branch=pure_append` / `phase=decode gen=100/… tps=3.44`;
   consumers use `/slots` + `/decisions` instead of scraping text.
3. **Don't duplicate across views**: dashboard should use `/slots` live rows (filled/
   window, phase prefill/decode, cache branch) and show the log tail only in the Logs
   tab; fold repeated `print_timing` lines into the latest per-slot row.
4. Change: `engine/tools/server/server-context.cpp` `print_timings_pp`/`print_timings_tg`
   (cadence + final summary), short integration in `vitriol-tui/src/poller.rs` if
   parsing persists. Verify with a 8k scratch prompt: one `prompt processing` line per
   slot at most every 10%/10 s plus one `prompt eval time` total; no line count growth
   with depth (60k prefill lines <60 vs ~230 today).

Additional log-hygiene opportunities: aggregate `r2c_warn_skips` already done; route
`SRV_TRC`/`SLT_TRC` behind `--verbose`; per-task prefix `[slot 0 task N]` instead of
repeated `id  0 | task 17527 |`; startup banners keep one `VITRIOL-FINGERPRINT` line.

## 2.7 Output-length caps: remove model-level caps where feasible (answer: yes, mostly)

(Operator follow-up 2026-12-25: "we really shouldn't have an output length cap, unless it
really is not at all feasible" — the engine already defaults unbounded; the caps are in
Officina/Catalog layers, so removal is feasible.)

Where the caps live today and whether each is truly the engine:

| layer | cap today | real? | file:line |
|---|---|---|---|
| engine request default | `n_predict = -1` (no limit) | **engine supports unlimited** | `engine/common/common.h:464` |
| engine completion end | stops only at `slot.n_ctx` (184,320) or stop token | true constraint = context; `ctx_shift=false` so stops at window | `server-context.cpp:2196-2205,3413-3420` |
| Officina pi model (local alias) | `maxTokens: 4096` virtual model + `engineMaxTokens = 16384` for ctx ≥32k | **artificial cap**, set in extension | `officina/.pi/extensions/resilient-default/index.ts:1232`, `llama-cpp-provider/config.ts:132-134`, plus `index.ts:229,290,393` |
| Officina pi request build | `options.maxTokens = clampMaxTokensToContext(model, ..., options?.maxTokens ?? model.maxTokens)` | **pi sends `max_tokens` capped at `model.maxTokens`** (16k or Lapis 4,096), even though engine `-1` | `pi-ai/dist/api/simple-options.js:26-37`, `openai-completions.js:534-537` |
| Compaction thinking / markers | `[[officina-think]]` budget derived from `max_tokens` (256 default), reserves `MIN_ANSWER_ROOM=256` | only if thinking marker present | `officina/.pi/extensions/_shared/thinking.ts:35-58,93-110` |
| Civilis Responses / Codex | request `max_output_tokens` forwarded to engine `max_tokens`; no cap injected by Civilis | **only if client sends it**; catalog has `context_window 184_320`, no `max_output_tokens` | `caduceus-standalone/src/gateway.rs` (catalog_model), `server-chat.cpp:536-539` |
| Codex CLI | model cache has `context_window 184320` (`civilis-vitriol`) and `effective_context_window_percent 95`; no `max_output_tokens` in catalog | Codex may still default its own output cap (4000-ish depending on version); catalog has no max-output field today | `~/.codex/models_cache.json` entries, `gateway.rs:prompt catalog_model` |
| Anthropic shim | `if body has max_tokens -> copy; else 4096` | artificial default for Anthropic requests | `engine/tools/server/server-chat.cpp:824-828` |

Feasibility: **yes, remove the cap for local usage**:
- Engine already supports `n_predict = -1`; n_ctx is the only ceiling. 
- Set Officina local model `maxTokens` to the context window (or a huge sentinel
  interpreted as "no cap"), or stop sending `max_tokens` when the request is a local
  completion (`pi-ai` only attaches `max_tokens` if `options.maxTokens` truthy; a model
  `maxTokens = 0` or ≈ctx gives effectively unlimited; `clampMaxTokensToContext` still
  leaves room based on window).
- Codex/Civilis: add `max_output_tokens` (and/or `max_tokens`) to the Civilis catalog
  model equal to `context_window` (or large default), and verify Codex honors it/omits
  its own cap; no engine change needed.
- Keep context safety: `clampMaxTokensToContext` already subtracts input + margin, so
  `maxTokens = context_window` still clamps per request to actual room; discipline only
  for remote/cloud providers stays unchanged.

Concrete change set in the hardening plan: `officina/.pi/extensions/resilient-default/index.ts`
(Lapis virtual `maxTokens`), `officina/.pi/extensions/llama-cpp-provider/config.ts`
& `index.ts` (`engineMaxTokens` to window or `0` sentinel, update its 3 tests
`engine-max-tokens.test.ts`), `caduceus-standalone/src/gateway.rs` catalog field; verify
with a long local completion > current 4k/16k cap (e.g. 20k tokens) succeeds, and no
`finish_reason=length` at old caps. Trade-off: runaway generation consumes context/time
until n_ctx stop; acceptable per operator preference, can keep a high soft cap (ctx).

## 3. Hardening architecture

### 3.1 Make every choice a pure `*_plan` + structured `DecisionEvent`

Extract policy from execution. Minimum policy set (matching this week's incidents):

| plan | inputs | output enum/branch | current location |
|---|---|---|---|
| `prompt_cache_plan` | task tokens hash/len, slot prompt len, n_past/LCP, `pos_min/max`, `pos_min_thold`, ring summary, restored flag, no-overshoot, `n_rs_seq`, `n_swa` | `pure_append` \| `restored_covered` \| `checkpoint_restore(entry)` \| `full_reset`; `n_past` | `server-context.cpp:3827-4030` |
| `ubatch_plan` | arch, `kv_unified`, batch tokens, `n_rs_seq`, `per_seq_ubatch` capability | `per_seq` / `multi_seq` / `equal` / `seq` split | `llama-memory-hybrid*.cpp:84-94`, `llama-batch.cpp:510+` |
| `attention_plan` | arch, layer swa/full, `n_tokens`, `flash_attn`, cell run/use_pos, env override | `banded_contig(c0)` \| `banded_pos` \| `dense` | `inkling2.cpp:702`, `llama-graph.cpp:3328-3445` |
| `kv_tier_plan` | `kv_size`, `n_vram_cells`, layer dtype/props, free VRAM | `vram_cells`, `host_cells`, `bytes` | `llama-kv-cache.cpp:330-368` |
| `admission_plan` | `n_parallel`, `n_ctx`, `slot_window`, pool cells, request `n_tokens` | `admit` \| `reject(reason)` | server admission `~server-context.cpp:3658` + launcher |
| `restore_plan` | token prefix, disk/RAM candidates + `f_keep/f_sim`, ring availability | chosen state / reject + `n_past` | `server-task.cpp:1929-1986,2814-2925` |
| `route_plan` (exists, Python) | session, upstream views, affinity, estimates | `affinity/free-fast/spill/queue/explicit` | `vitriol-router.py:367-430` |

Rules:
- **One enum is the source of truth**: logs, counters, decision events and tests all
  read the same enum value; no branch-specific ad-hoc strings.
- Plans are pure functions (no I/O, no globals); execution code switches exhaustively
  and fails closed on unknown enum values.
- Every plan emits a `DecisionEvent` (bounded JSON, no prompt content/secrets):
  `{seq, ts, request_id, slot, upstream?, stage, plan, branch, reason,
    n_tokens, n_past, cached, position..., bytes?, graph_shape?}`.
- Fallbacks/rollbacks must be first-class: dense attention fallback, checkpoint
  rollback, full reset, graph reserve retry/failure, restore reject, busy-pinned defer,
  spill/queue. Each increments a labeled counter and appears in `/decisions`.

### 3.2 One runtime contract instead of duplicated constants

- Engine emits a versioned **runtime manifest** on `/runtime` (or extends `/props`):
  build hash/version, argv summary, active knobs (`kv_unified_per_slot`, `n_ctx` pool,
  `n_parallel`, `cache_type_k/v`, `flash_attn`, `sm_cap` active/requested,
  `vram_cells`, `ctx_checkpoints`, `per_seq_ubatch`, `responses_namespace_budget_bytes`),
  hardware (GPU count, total/free VRAM, host MemAvailable), and feature flags.
- Router reads/flattens or mirrors a shared JSON contract file (e.g.
  `contracts/responses_tools.json` or a generated header) for the Responses namespace
  budget/flattening rules; a **contract test** feeds the same request fixture through
  C++ `test-chat` and Python `estimate_tokens` and asserts the same tool byte budget.
- Centralize env parsing in one C++ runtime-config module; pass values into plans as
  structs instead of `static` `getenv` locals. Add env knobs to the manifest so the
  dashboard shows exactly what is active.
- Define an `Invariants` checklist in each plan file (already started) and map each
  invariant to an automated test ID; update it in the same commit as any policy change.

### 3.3 Test pyramid + gates that actually run

1. **Pure unit/property tests (fast, CPU, CI)**:
   - prompt-cache planner truth table: exact append, small mismatch > `n_rs_seq`,
     restored overshoot, ring hit/miss, mtmd, n_past=0, has_new_tokens=false;
   - `split_equal` properties (already 34 tests); add `per_seq` gate threshold tests;
   - attention plan truth table (swa, n_tokens<=32, flash_attn off, cell layout
     contiguous/gapped/multi-seq, dense reserve retry);
   - KV tier arithmetic tests (pool cells >= vram cells, per-layer bytes, cap);
   - router policy property tests (existing 36; add randomized state checks for
     no-starvation/spill invariant, `estimate_tokens` vs fixture);
   - launcher arg-generation tests (profile → argv/fingerprint; pool bound check).
2. **Contract tests**:
   - engine `/props`/`/runtime`/`/memory`/`/decisions` JSON shape snapshot fixtures;
     TUI parser tests against those fixtures;
   - router `/router/status` fixture → TUI parser;
   - Responses tool flattening fixture shared C++ ↔ Python;
   - sidecar restore protocol vs engine `/slots/{id}?action=restore` with fake engine.
3. **Engine CI job (new)** in `.github/workflows/ci.yml`:
   - configure CPU build (`-DGGML_CUDA=OFF` or minimal) and run the non-GPU tests:
     `test-batch-alloc`, `test-chat`, `test-alloc`, `test-chat-template`,
     `test-arg-parser`, `test-state-restore-fragmented`,
     `test-recurrent-state-rollback`, `test-kv-tier` (check which need files/GPU; mark
     model tests with labels), plus `ctest` for any fast labels.
   - Python job: add `python3 -m unittest scripts/test_vitriol_router.py` and any
     `*_selftest.py`.
4. **GPU scratch gate (self-hosted or local pre-deploy/nightly)**:
   - `scripts/test-pure-append.sh`, `scripts/test-banded-unified.sh`, `test-alloc`,
     and new `test-pinned-busy-slot.sh` run on idle GPU0 with `VITRIOL_TEST_DEVICE=0
     VITRIOL_GPU_SM_CAP=0.65 VITRIOL_KV_VRAM_CELLS=32768` after stopping GPU0;
   - a local `scripts/verify-all.sh` runs fast tests + router tests + shellcheck;
   - systemd timer/nightly on the host runs scratch tests when GPU0 is idle and writes
     a `last-gates.json` fact file (consumed by dashboard); pre-deploy checklist
     (AGENTS.md) makes it mandatory, like the existing idle-window rule.
5. **Runtime self-checks (fail loud, no silent fallback)**:
   - startup validates cross-config invariants (pool ≥ parallel × per-slot, VRAM budget
     including KV tier + arena, `MemAvailable` floor, router policy/version, slot
     window vs model context) and refuses to start/warns on contradiction;
   - periodic counters check (e.g., `attn_dense_total` > 0 on Inkling2 when banded
     expected; `prompt_full_reset_total` rate; `graph_reserve_failures_total`; engine
     restart count) shown as health badges/alerts.
6. **Policy coverage / mutation**:
   - coverage gate on policy modules (e.g., 90% lines/branches) is cheap and catches
     untested branches; Praetor remains for complexity/intent; add tests for every bug
     fixed in this repo (the incident catalog above becomes regression tests).

### 3.4 Deployment / config hygiene

- One canonical binary + one build tree path in service units (already improved in W4;
  verify no worktree Cargo/host drift); expose `build_info`/git hash in `/runtime`.
- Effective config manifest at startup compared against profile + launcher dry-run
  (`vitriol config bless`/fingerprint), surfaced by the dashboard; no "looks running
  but wrong profile" states.
- Sidecar/router state files versioned (e.g., `router-affinity.json` schema/version);
  restore eligibility includes slot/owner identity and prompt length (avoid stale
  restore mismatches).
- Restart/upgrade drill script as a first-class gate (idle-window wait, TERM/health,
  affinity persistence, slot restore, cache hit). This would have caught the 12:25
  stale-restore full prefill after our restart.

### 3.5 AI-iteration guardrails (practical)

- Every PR/plan touches a policy module only with: unit test + decision event/counter
  if it adds/changes a branch + dashboard/field update if user-visible.
- Prefer deleting flags/paths over adding; record any new env knob in central config +
  `/runtime`.
- Keep log strings out of logic/UI coupling; logs remain human detail, JSON facts are
  the API.
- Required checks: engine CPU tests, Python unittest, shellcheck, Rust/Node matrix,
  plus the local GPU gate for engine/router changes.

## 4. Dashboard: expose all choices + resource facts

### 4.1 Data-source contract ("based on what")

| dashboard item | authoritative source | transport |
|---|---|---|
| route/session choice | router `choose_route` | `/router/status` (`recent`, `sessions`, `upstreams`, `counters`), `/router.log` JSONL |
| prompt-cache branch + n_past/cached | engine `prompt_cache_plan` | new `/decisions` event ring + counters (`prompt_cache_branch_total`) |
| ubatch mode / attention path | engine plans | `/decisions` + counters |
| slot state/prompt tokens | existing `/slots` | already polled; add per-slot `last_decision_id` |
| KV/disk cache | `/cache` (identity, RAM entries, disk list, cap/used, evictions) | endpoint exists `server.cpp:250`; TUI must poll it |
| GPU/engine memory allocation | new `/memory`: weights, KV VRAM, KV host, arena, free/total, tier cells, ring bytes | engine via ggml buffer sizes + CUDA/NVML + `/proc/meminfo` |
| graph reserve | allocator instrumentation | `/memory` + `/decisions` + counters |
| engine flags/runtime | launcher fingerprint + `/runtime` | `/runtime` or extended `/props` |
| PCIe link/topology/throughput | NVML / `nvidia-smi` / sysfs | TUI poller (single query + optional NVML throughput) |
| restarts / service health | systemd (`NRestarts`, ActiveState) / sidecar | poller (existing `service_state`) |
| GPU physical telemetry | `nvidia-smi` (already in `nvidia.rs`) | extend query |

### 4.2 Engine endpoints/fields to add

1. **`/runtime`** (read-only JSON):
   `build`, `argv_hash`/fingerprint, `model`, `n_ctx_pool`, `n_ctx_slot`, `n_parallel`,
   `cache_type_k/v`, `flash_attn`, `kv_unified`, `kv_unified_per_slot`,
   `vram_cells`, `ctx_checkpoints`, `checkpoint_min_step`, `sm_cap` (requested/active),
   `per_seq_ubatch`, `responses_namespace_budget_bytes`, `threads`, `ubatch`,
   `cache_ram_mib`, `slot_save_path`, active capability flags.
2. **`/memory`** (or `/props.memory`):
   - per backend/device: total/used/free VRAM by `cudaMemGetInfo` (or NVML),
     engine-managed buffers: model weights MiB, KV cache VRAM MiB, KV cache host/
     tiered MiB, graph arena reserved/peak MiB, compute workspace, prompt cache RAM
     entries bytes, other processes/other;
   - KV geometry: pool cells, `vram_cells`, host cells, per-slot filled cells and
     whether slot starts/ends inside VRAM tier; cells/bytes by type_k/type_v;
     per-layer tier split config (sampled/dedup);
   - checkpoint ring: count, entries bytes, host RAM estimate;
   - host: MemTotal/MemAvailable/Shmem/Mlocked (from `/proc/meminfo`), disk mirror
     used/cap (`/cache` already has `used_bytes/cap_bytes`).
   - Sources: `llama_context::memory_breakdown` (`llama-context.cpp:3494`) and
     `common_memory_breakdown_print` (`server.cpp:563`, currently startup only);
     `llama_kv_cache` tier config (`llama-kv-cache.cpp:330-368`); `ggml_backend`
     buffer sizes; `server_metrics` additions.
3. **`/decisions`** (ring buffer, e.g. 256 events) + Prometheus counters:
   - events per request/slot: `stage`, `branch/reason`, numeric facts, `bytes`,
     `n_tokens`, `n_past`, `cached`, `pos_min/max/thold`, `checkpoints`, `ubatch_mode`,
     `attn_path`, `restore_candidate` summary;
   - counters: `vitriol_prompt_cache_branch_total{branch=...}`,
     `vitriol_ubatch_mode_total{mode=...}`, `vitriol_attention_path_total{mode=...}`,
     `vitriol_graph_reserve_bytes{shape?}` (gauge/peak),
     `vitriol_graph_reserve_failures_total`, `vitriol_kv_tier_cells{where="vram|host"}`,
     `vitriol_slot_restore_rejected_total`, `vitriol_pinned_busy_defer_total`.
   - existing `/metrics` already has TTFT/ITL/queue histograms, LCP buckets,
     cache_hit_ratio, disk cache counters, graph captures (`server-task.cpp:1500-1704`);
     TUI should parse/show more of these (currently parser drops most: `poller.rs:477+`,
     `model.rs:128-160`).
4. **Router `/router/status`** already exposes upstreams/slots/sessions/counters/recent
   decisions; ensure per-session entries include route reason and last decision age;
   dashboard should poll it (TUI currently polls Caduceus 20129 in `caduceus.rs`, not
   vitriol-router 8279).

### 4.3 PCIe + topology exposure

Add to `vitriol-tui/src/nvidia.rs` query or NVML (prefer NVML in-process via
`nvml-wrapper` as `vitriol-governor` already depends on it, to avoid spawning
`nvidia-smi` every tick; TUI currently spawns 2 `nvidia-smi` calls per poll):
- `pcie.link.gen.current`, `pcie.link.gen.max`; `pcie.link.width.current`,
  `pcie.link.width.max`; `pci.bus_id`/domain (and sysfs `current_link_speed`/
  `current_link_width` for cross-check);
- live PCIe throughput (`nvmlDeviceGetPcieThroughput` TX/RX) or sample delta; show
  effective GB/s alongside theoretical (Gen3 x16 = 15.75 GB/s per direction from
  spec; derive from gen/width);
- topology: `nvidia-smi topo -m` or NVML common ancestor → GPU↔GPU `PHB`/`NODE`/`SYS`,
  NUMA/CPU affinity; surface "PCIe host bridge (PHB) — no NVLink".
- Present link state with utilization: idle Gen1 downshift (`gen.current < gen.max`)
  is normal when GPU idle; if a GPU is busy (util > threshold, or active engine
  request/host-tier KV) and stays below max gen/width, warn. Keep current/max both so
  the operator sees training state.
- Where: new **PCIe / Fabric** card in `vitriol-tui` dashboard (or under GPU card),
  plus optional `scripts/vitriol` fingerprint/hardware.json update to include both GPUs
  current+max gen/width (already has first GPU current only).

### 4.4 Memory allocation display

A new **Memory** card (per GPU + aggregate) in `vitriol-tui`:
- stacked bar/table per GPU: weights / KV VRAM / graph arena / CUDA context / other /
  free (from `/memory` + `nvidia-smi`/NVML); host RAM available/total + pinned tier;
- KV tier row: `VRAM cells / total pool cells`, `host cells`, MiB VRAM/host; per-slot
  `filled / window` and `cache branch`; spill/evict/restore counters;
- prompt cache: RAM entries + bytes, disk mirror used/cap (`/cache`: `used_bytes`,
  `cap_bytes`, `over_cap`, `evicted_total`, `mem`, `disk` count), checkpoint ring
  `ctx_checkpoints × 48.7 MiB/slot` budget, slot files used;
- warning thresholds: free VRAM < next graph reserve; host MemAvailable < floor;
  disk mirror > cap; KV host fraction over e.g. 50%; fallback counters > 0.

Also surface in **Engine** card: NRestarts, active runtime flags from `/runtime`
(smcap, vram_cells, ctx_checkpoints, cache_ram, per_seq, attention flags), build
version, effective config vs selected profile.

### 4.5 "Why" strip / decisions tab

Show last decision chain per active/recent request (join engine decision events +
router decision + `/slots` by request/slot/time):
```
route: gpu0 slot0 (spill, est 65.1k, reserved gpu1=1/gpu0=0)
cache: pure_append (n_past 82,811 / prompt 82,811, cached 82,811, pos_max 82,810)
ubatch: per_seq (batch 256 tok, n_seqs 1)   attn: banded_pos (n_kv 82,811)
kv: 65,536 VRAM / 17,275 host cells  ·  graph reserve 412 MiB (peak)
timings: prefill 1.8k new · 12.5s · decode 3.4 t/s
```
This is the single most useful anti-regression surface: any abnormal fallback is
visible immediately. Include counters for `dense_fallback_total`,
`checkpoint_rollback_total`, `full_reset_total`, `restore_reject_total`,
`graph_reserve_failures_total`, `spill/queue` decisions; render warning badges when
nonzero on active requests.

### 4.6 Dashboard plumbing changes

- `vitriol-tui/src/poller.rs`:
  - add `poll_runtime`, `poll_memory`, `poll_decisions` (incremental by `seq`),
    `poll_cache`, `poll_router_status` with independent short timeouts and graceful
    degradation (existing `Option`/`up:false` pattern);
  - extend `nvidia::query_gpus` with PCIe fields and topology; preferably switch to
    in-process NVML (reuse `nvml-wrapper` like `vitriol-governor`) or keep one
    `nvidia-smi --query-gpu` call with extra columns; add throughput query;
  - stop treating logs as the only source for request metrics; keep log tail for
    operator detail, mark parser output secondary until events cover it.
- `model.rs`: add `RuntimeSnapshot`, `MemorySnapshot`, `DecisionEvent`,
  `RouterSnapshot`, `PcieLink`, `CheckpointStats`; all `Default` + tests parsing raw
  fixtures.
- `ui.rs`: add cards/tabs; keep narrow-terminal layout (current 55/45 split, TUI
  laptop mode in `vitriol-tui-laptop-telemetry-2026-09-07.md`); show degraded fields
  as `—`.
- `officina/.pi/extensions/session-panel/index.ts` / `_shared/engine.ts`: currently
  only `/slots`, `/props`, `/metrics`, `/v1/models` and admission probe
  (`engine.ts:391-435`); add compact engine conflict/route text (e.g. route card,
  cache branch, memory headroom) via new `/runtime`/`/decisions` or facts file, without
  spamming the sidebar.
- `vitriol-tui` currently polls Caduceus gateway 20129 in `caduceus.rs:187-...`, not
  `/router/status` at 8279; add separate 4-slot router panel polling `/router/status`
  through port 8279 (or configured).

## 5. Phased plan shape (recommended order)

- **Phase 0 (immediate, low risk, high leverage)**
  1. CI: add engine CPU test job + Python router unittest + any selftest; keep GPU
     scratch as local/nightly `scripts/verify-gpu.sh` and add pre-commit/pre-push
     reminder.
  2. Add `prompt_cache_branch_total`, `ubatch_mode_total`, `attention_path_total`,
     `graph_reserve_bytes/failures`, `kv_tier_cells`, `restore_reject_total`,
     `pinned_busy_defer_total`; add structured per-request INFO/event line
     (already started with `prompt cache:`; generalize).
  3. Add `/runtime` + `/memory` (including GPU breakdown/KV tier/checkpoint ring) and
     extend `/props` or `/runtime` with flags/NRestarts; add `/cache` polling,
     `/router/status` polling, PCIe fields (NVML/nvidia-smi) and cards in `vitriol-tui`.
- **Phase 1 (decision plans + contracts)**
  1. Extract `prompt_cache_plan`, `ubatch_plan`, `attention_plan`, `kv_tier_plan` pure
     modules with exhaustive unit/property tests; execution code becomes thin.
  2. Shared contract fixture/constants between router `estimate_tokens` and engine
     flattening; contract tests.
  3. Add `/decisions` ring buffer + TUI Why strip; golden fixtures for TUI parsing.
- **Phase 2 (runtime guardrails)**
  1. Startup cross-config validation + periodic health self-checks including fallback
     counters; surface badges in dashboard.
  2. Sidecar/router state versioning + restore identity/slot check; restart/upgrade
     drill script and nightly GPU gate results into dashboard.
  3. Coverage gate on policy modules, `test-pinned-busy-slot.sh` committed, docs of
     invariant→test map.

## 6. Risks / trade-offs

- **Observability overhead**: decision ring must be bounded and lock-light; facts only
  (no token text), fixed-size event or single-writer queue. Sampling allowed for
  high-frequency slots if needed, but branching decisions are low-rate (~1/session/turn).
- **Memory endpoint cost**: `cudaMemGetInfo`/NVML per UI poll can be cached (1–2s TTL);
  avoid running `nvidia-smi` twice per tick — move to NVML in-process or one combined
  query.
- **PCIe downshift false alarms**: idle GPUs downshift (Gen1 vs max Gen3 in AGENTS.md);
  gate warning on utilization/active engine or show both states explicitly.
- **Refactor risk**: extracting plans touches core cache/attention code; do it behind
  pure functions with golden/byte parity tests (existing `test-pure-append.sh`,
  `test-banded-unified.sh`, `test-batch-alloc`, `test-chat`) before flipping execution.
- **No GPU in GitHub CI**: don't block PRs on GPU scripts; keep them mandatory local/
  nightly gates with recorded facts, and keep CPU pure tests blocking.
- **Metrics naming**: follow Prometheus best practice (base units, `_total` counters,
  bounded labels; `https://prometheus.io/docs/practices/naming/`) and vLLM's separation
  of scheduler/cache/throughput metrics (`https://docs.vllm.ai/en/latest/design/metrics.html`);
  avoid unbounded labels (session ids in metric labels would blow cardinality).

## 7. Evidence index (local citations)

- CI: `.github/workflows/ci.yml:17-47` (rust), `:49-64` (node), `:66-78` (python:
  ruff+compileall only), `:80-86` (shellcheck); no engine job / no unittest.
- Engine tests: `engine/tests/CMakeLists.txt:40,68,110,162-165,251-257,312,393`
  (42 `llama_build_and_test` calls); `scripts/test-pure-append.sh`,
  `scripts/test-banded-unified.sh`, `scripts/test_vitriol_router.py`.
- Engine decisions/logs: `engine/tools/server/server-context.cpp:1800-1918`
  (`get_available_slot`), `:3827-4030` (prompt-cache gate/pure append/checkpoint),
  `:4080-4260` (checkpoint creation), `engine/tools/server/server-task.cpp:1929-1986`
  (cache select), `:2814-2925` (`disk_find_best`).
- Attention/ubatch/KV: `engine/src/models/inkling2.cpp:702`, `engine/src/llama-graph.cpp:3328-3445`,
  `engine/src/llama-memory-hybrid-iswa.cpp:84-94`, `engine/src/llama-batch.cpp:510-560`,
  `engine/src/llama-kv-cache.cpp:330-368,1434-1502`.
- Metrics/endpoints: `engine/tools/server/server-task.cpp:1500-1704`,
  `engine/tools/server/server-common.h:440-570`, `engine/tools/server/server.cpp:249-292`
  (`/metrics`, `/cache`, `/props`, `/slots`), `server-context.cpp:943-1005`
  (`get_cache_info`), `:5625` (`get_props`), `llama-context.cpp:3494`
  (`memory_breakdown`), `server.cpp:563` (`common_memory_breakdown_print`).
- Dashboard: `vitriol-tui/src/model.rs:1-280` (snapshot fields),
  `vitriol-tui/src/poller.rs:75-215,391-530` (polls `/props`,`/slots`,`/metrics`,
  `nvidia-smi`), `vitriol-tui/src/ui.rs:178-360` (engine/GPU cards), `:381-505`
  (decode card), `vitriol-tui/src/nvidia.rs:16-135` (nvidia-smi fields),
  `vitriol-tui/src/caduceus.rs:1-240` (Caduceus gateway 20129/status, not 8279 router),
  `vitriol-tui/src/officina/mod.rs:590-615` (REPL MAP VRAM/host RAM only),
  `officina/.pi/extensions/session-panel/index.ts` (sidebar sections; no engine
  decision/memory facts), `officina/.pi/extensions/_shared/engine.ts:391-435`
  (`probeAdmission` only busy/context).
- PCIe/memory probes: `libvitriol/src/probe.rs:50-120` (current gen/width calibration),
  `scripts/vitriol:2073-2113` (hardware.json first GPU only), `vitriol-governor/src/observe.rs:14-65`
  (NVML free VRAM/tenant only); live query 2026-12-25: both GPUs gen 3/max 3, width
  16/max 16; `nvidia-smi topo -m` PHB.
- Sidecar/router: `scripts/lull_slot_persist.py:174-221` (restore_all), `:253-311`
  (save idle), `scripts/vitriol-router.py:303-360` (`estimate_tokens`),
  `:367-430` (`choose_route`), `:724-760` (`route_completion` + persistence).
- Prior plans: `.opencode/plans/2026-12-24-1603-4slot-hardening-plan.md`,
  `2026-12-24-1830-4slot-hardening-report.md`, `2026-12-24-2250-compute-error-and-context-resumption-research.md`,
  `2026-12-25-1140-prefill-slowness-diagnosis.md`, `2026-12-25-1230-prefill-slowness-fix-report.md`,
  `2026-11-02-repo-hardening-2026-11-02.md`, `docs/TUI_DASHBOARD.md`.
- External references fetched 2026-12-25:
  - Prometheus metric/label naming: https://prometheus.io/docs/practices/naming/
  - vLLM metrics design: https://docs.vllm.ai/en/latest/design/metrics.html

## 8. Open questions

- Which policy decisions are highest value to extract first (prompt-cache plan and
  attention/ubatch plan clearly; KV tier next)? Can the server-context plan be a pure
  function without exposing internal `server_slot` fields?
- Is a persistent decision ring (`/decisions` file/HTTP) enough, or do we want an
  OpenTelemetry/Prometheus push exporter for external scraping? Dashboard only needs
  last N + counters; `/metrics` remains the scrape surface.
- Can CI build a lightweight CPU-only engine test target without CUDA/GGML_GPU code in
  GitHub's runner time budget? `-DGGML_CUDA=OFF` likely works; `test-chat` links
  server-context which may depend on CUDA symbols indirectly — measure before wiring.
- Should `vitriol-tui` embed NVML (reuse `nvml-wrapper`) or keep `nvidia-smi` CLI? NVML
  gives PCIe throughput/topology cleanly; `nvidia-smi` already returns PCIe gen/width
  max with simple fields; both need permission/version fallbacks.
- Define warning thresholds for PCIe downshift and KV host-tier share; avoid alarms on
  normal idle Gen1 states.
