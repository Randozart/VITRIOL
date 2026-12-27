# VITRIOL Configuration Reference

Every flag, what it does, when to use it, and when not to.

---

## `--memory-mode on | off` (env: `VITRIOL_MEMORY_MODE`, config: `memory.mode`, default: `off`)

**What it does:** Activates the Python Flask shim. The shim intercepts every chat request, retrieves relevant context from a per-project SQLite memory database, injects it as a system message, forwards to llama-server, then stores the conversation turn (user + assistant) back into the database. Enables cross-session persistent memory.

**Port behaviour:**
- `off`: llama-server listens directly on port 8279.
- `on`: llama-server moves to port 8278, shim listens on 8279. OpenCode config never changes (still points to 8279).

**Use when:** You want the model to remember context across OpenCode sessions — yesterday's bugfix conversation, project-specific knowledge, recurring patterns. The memory DB accumulates episodes per project and uses Hebbian weight updates to strengthen frequently co-occurring relationships.

**Don't use when:** You need maximum throughput. The shim adds ~19% overhead (5.03 vs 6.21 tok/s) from Flask routing, JSON parsing, SQLite reads/writes, and context injection. For single-session coding tasks where you don't need cross-session recall, leave it off.

**Requires:** `libvitriol/hermetis/` — 7 Python modules (always present, only loaded when mode is on).

---

## `--kv-mode standard | offload | sparse` (env: `VITRIOL_KV_MODE`, config: `kv.mode`, default: `standard`)

### `offload`

**What it does:** Moves the KV cache from GPU VRAM to page-locked host RAM (`CUDA_Host` buffer type). The GPU reads/writes KV cache entries over PCIe DMA instead of GDDR5. Frees ~470 MiB of VRAM for a 24K-token context on a 10-layer model.

**Use when:** You need larger context windows on a VRAM-constrained GPU. With the 12 GB model already using 1.3 GiB VRAM for weights + compute buffers, the remaining ~6.7 GiB can hold ~280K tokens of KV cache in host RAM vs ~78K in VRAM. Also produces **2 graph splits** instead of 17, reducing scheduling overhead.

**Don't use when:** Your GPU has sufficient VRAM for the context you need (e.g., 24 GB cards). The PCIe round-trip for KV reads adds ~0.4 tok/s overhead (5.80 vs 6.21).

### `sparse`

**What it does:** Enables attention-score-based KV eviction inside llama.cpp's `llama-kv-cache.cpp`. Every cache cell tracks its attention score. When the cache fills, `evict_sparse()` preserves the first 4 tokens (attention sinks) + a recent window, then drops low-scoring middle tokens. Provides 4-8x effective compression.

**Use when:** You want extreme effective context length. Composes with `offload` for maximum reach. The eviction is position-based, so no attention-score CUDA kernel modifications were needed.

**Don't use when:** Your prompts require perfect recall of every token in the middle of a long context. Extremely old or low-attention tokens may be evicted.

### `standard` (default)

Pure VRAM KV cache. Maximum generation speed, minimum context window. Default for a reason — use this unless you need one of the above.

---

## `--frozen-prompt on | off` (env: `VITRIOL_FROZEN_PROMPT`, config: `frozen_prompt`, default: `off`)

**What it does:** Identifies system and tool messages at the start of the conversation as a "stable prefix." These messages are kept byte-identical across requests — never truncated, never metadata-stripped. llama.cpp's prompt cache recognizes the unchanged prefix and skips re-evaluation on subsequent requests.

**Use when:** You stream many requests to the same model in the same session. The first request pays full prefill cost; subsequent requests reuse the cached KV prefix. At 20K tokens, this drops prefill from ~16 minutes to ~1 minute. Complements `--memory-mode on` (the shim already keeps frozen messages intact).

**Don't use when:** Your system prompt changes frequently, or you only make one request per session. No benefit if there's nothing to cache.

**Requires:** Any messages designated as "frozen" must be byte-identical across requests. The shim identifies `system` and `tool` roles automatically.

---

## `--semantic-mode on | off` (env: `VITRIOL_SEMANTIC_MODE`, config: `memory.semantic_mode`, default: `off`)

**What it does:** Replaces Jaccard keyword overlap with cosine similarity (via sentence-transformers `all-MiniLM-L6-v2`) for relevance scoring in the memory retrieval path. Embeddings are computed lazily and cached in the memory DB's `embeddings` table (keyed by SHA-256 content hash).

**Use when:** You're using memory mode and want better retrieval quality. Keyword overlap fails on synonyms and paraphrased queries; cosine similarity captures semantic meaning. Especially valuable once the memory DB has hundreds of episodes.

**Don't use when:** `sentence-transformers` is not installed (it's an optional dependency). The first inference will download the ~80 MB model. Small projects with <50 episodes won't see a meaningful difference from keyword search.

**Requires:** `pip install sentence-transformers numpy`

---

## `VITRIOL_PREDICTIVE_PREFETCH=1` (env var only, no CLI flag, default: off)

**What it does:** Inside `ggml_cuda_mul_mat_id`, records which expert indices were used in the current MoE layer call. Before the next call, fires async DMA (`vitriol_lru_prefetch`) to load the same experts into the LRU VRAM cache while the `ids` tensor is being copied from GPU to host. The heuristic assumes adjacent MoE layers tend to activate similar expert sets (60-70% hit rate).

**Use when:** You want every last drop of throughput. On cache hit, the expert is already in VRAM before the matmul starts — hiding the ~100ms PCIe load behind the ~30ms `cudaMemcpyAsync` + synchronize at the start of `ggml_cuda_mul_mat_id`. Estimated +10-20% tok/s gain.

**Don't use when:** You're on battery power or have a very weak CPU. The predictor loop iterates over up to 256 experts per layer, adding ~5% CPU overhead per token. On i7-3770 this is negligible; on a laptop Celeron it may be meaningful.

**Requires:** `--kv-mode offload` or RAM Shot mode (any mode with the LRU VRAM cache active).

---

## `--verbose` / `VITRIOL_VERBOSE=1`

**What it does:** Prints detailed VITRIOL diagnostics: LRU cache stats (hits, misses, evictions), buffer allocation sizes, config dump, and per-request logging from the shim.

**Use when:** Debugging performance issues, tuning LRU cache size, or verifying that VITRIOL modes are active.

**Don't use when:** You don't need the log noise. Adds ~10 lines of output per inference request in memory mode.

---

## Per-slot progress-log cadence (env only, default: throttled)

The engine still emits the same `prompt processing, n_tokens = …` and `n_gen = …, tg = …, tg_3s = …` timing lines (TUI gauges, request metrics and Officina's decode widget parse them); only the cadence is throttled so a long prefill/decode no longer floods the log.

| env | default | meaning |
|---|---:|---|
| `VITRIOL_LOG_PP_INTERVAL_MS` | `5000` | minimum spacing between `prompt processing` lines; `0` emits every iteration (legacy) |
| `VITRIOL_LOG_PP_STEP` | `0.10` | emit when prompt progress advances by at least this fraction; `0` disables the step trigger |
| `VITRIOL_LOG_TG_INTERVAL_MS` | `5000` | minimum spacing between `n_gen = …` decode lines (still only after `n_gen ≥ 100`); `0` emits every token |
| `VITRIOL_LOG_TIMING_MODE` | `throttled` | `full` restores the legacy cadence (every prompt iteration + 3 s decode lines) |

The final `prompt processing` line (progress `1.00`), the completion lines (`prompt eval time =`, `eval time =`, `total time =`, `graphs reused =`), `draft acceptance` and checkpoint lines are never throttled. The first prompt line of a request is always emitted once prompt time ≥ 3 s. Values are read once at process start.

---

## Decode path: `VITRIOL_INKLING_BANDED_DECODE` (default: on, `=0` disables)

Inkling 2 decode (`n_tokens ≤ 32`) uses the banded attention op (1–32-row kernel, q4_0/f16/q8_0 K/V, KV split + merge) with the sequence's own contiguous KV cell run or explicit positions, instead of the dense `kq_b` fallback over the whole unified-pool extent. `VITRIOL_INKLING_BANDED_DECODE=0` restores the dense fallback (rollback / A-B compare). Multi-sequence decode batches and non-contiguous cells without positions automatically fall back to the dense path. Measurements (2026-12-25, RTX 3060, `vram_cells=16384`, depth 40k): 6.75 → 13.40 t/s decode; shallow sibling on a deep card: 6.72 → 32.24 t/s.

---

## Speculative `ngram-simple` trial (opt-in; `[spec] type = ngram-simple`)

The fork supports ngram speculative decoding without a draft model
(`ngram-simple`, `ngram-mod`, etc.; see
`docs/reference/reference-speculative.md`). In a VITRIOL profile set
`[spec] type = ngram-simple` and keep `[lookup] tokens = 0` (the lookup
option also appends `ngram-simple` to `--spec-type`; using both can duplicate
the type). The launcher passes `--spec-type ngram-simple` and fingerprints
`spec=ngram-simple:0`. Performance and correctness are gated by
`scripts/test-speculative-spike.sh` (tolerance + semantic checks + ≥5% decode
gain on the repetitive prompt); no compatible separate draft model is
installed or auto-downloaded.

---

## Optional decode-priority prefill quantum: `VITRIOL_PREFILL_CHUNK_WHEN_DECODE` (default: `0` / off)

When a prompt-prefill slot shares a card with a slot already generating
(`SLOT_STATE_GENERATING`), the engine currently fills up to `n_ubatch` (256)
prompt tokens per iteration, which stretches decode latency. Set
`VITRIOL_PREFILL_CHUNK_WHEN_DECODE=64` (or another token count `1..65536`) to
cap only the prefilling slot's chunk for that iteration via the pure helper
`vitriol_runtime::prefill_quantum(n_ubatch, has_decoding_slot, knob)`. `0`/unset
keeps the existing fair-share `n_ubatch` behavior; the cap is no-op when no
slot is generating, and `n_batch`/`n_ubatch` model buffers and checkpoint
offsets are unchanged. Invalid values are ignored and reported in `/runtime`
as `runtime.prefill_chunk_when_decode` plus the
`prefill_chunk_when_decode_env` check; default stays off until a scratch
prefill/decode quantum gate chooses the latency trade-off.

Per-card profile configuration: `[server] prefill_chunk_when_decode = 0`
(integer `0..65536`; invalid values are rejected by the launcher). When
non-zero, the launcher exports `VITRIOL_PREFILL_CHUNK_WHEN_DECODE` and appends
`pq=<value>` to the launch fingerprint; `0`/unset exports nothing and keeps
argv/env/fingerprint unchanged. A changed value takes effect on engine
restart. This allows e.g. GPU0 only to opt in while GPU1 keeps full prefill.

Adaptive completion-timed variant: `[server] prefill_iter_target_ms = 0`
(integer `0..60000` ms; env `VITRIOL_PREFILL_ITER_TARGET_MS`; `0`/unset = off).
When non-zero, the server uses actual completed iteration time (`decode` +
`post_decode`) to size the next prefill chunk via
`vitriol_runtime::adaptive_prefill_chunk(...)`: shrink proportionally when the
last iteration exceeded the target, grow by 25% when at least 10% under target,
seed at 32 tokens, clamp to `[1, prefill_chunk_when_decode or n_ubatch]`, and
return full `n_ubatch` with reset state when neither slot is generating nor
two or more slots are mid-prompt. The adaptive path is armed whenever any
slot is generating OR two or more slots are mid-prompt; with only one
prefill slot active and no decode running, it stays off. The launcher
exports `VITRIOL_PREFILL_ITER_TARGET_MS` and appends `pqa=<value>` only when
non-zero; invalid values are rejected and `/runtime` reports
`runtime.prefill_iter_target_ms` plus the `prefill_iter_target_ms_env` check.
This is a scratch-gated, default-off control (see plan
`.opencode/plans/2026-12-26-2043-prefill-decode-controller-plan.md`); it does not
change the fixed `prefill_chunk_when_decode` contract.

Adaptive thermal guard: `[server] adaptive_thermal_guard_c = 0` (integer
`0..90` °C; env `VITRIOL_ADAPTIVE_THERMAL_GUARD_C`; `0`/unset = off). When
armed together with a non-zero `prefill_iter_target_ms`, the server samples the
launched card's temperature (10 s cache; `CUDA_VISIBLE_DEVICES` selects the
device, `nvidia-smi` query, unknown temperature = guard inactive) and falls
back to a documented floor quantum (`min(n_ubatch, prefill_chunk_when_decode)`
when that fixed knob is set; `min(n_ubatch, 32)` when it is 0 — never the full
`n_ubatch`) while temperature ≥ guard; it logs
`adaptive thermal guard engaged|released (temp_c=… guard_c=…)` and resets the
controller seed to the fixed chunk while engaged. Pure helper
`vitriol_runtime::apply_thermal_guard(...)`; launcher exports
`VITRIOL_ADAPTIVE_THERMAL_GUARD_C` and appends `pgt=<value>` only when
non-zero; invalid values are rejected; `/runtime` reports
`runtime.adaptive_thermal_guard_c` plus the `adaptive_thermal_guard_c_env`
check. Default off — does not change any live behavior.

Green-context prefill partition: `[server] prefill_gc_sm = 0` (integer
`0..1024` or comma-separated per-device integers; env `VITRIOL_PREFILL_GC_SM`;
`0`/unset = off). When non-zero, the engine creates a CUDA green context with
that many SMs for the prefill partition (multi-token ubatches) and runs
decode-class work on the primary context; cross-partition boundaries are
ordered by a host-side drain of the sibling stream (CUDA forbids
`cudaStreamWaitEvent` across contexts). SM cap on a card disables the split on
that card (I3). The launcher rejects non-integers, leading zeros and values
above 1024 (stderr + exit 2), exports `VITRIOL_PREFILL_GC_SM` and appends
`pgsc=<value>` to the launch fingerprint only when non-zero. Default off —
does not change any live behavior (plan
`.opencode/plans/2026-12-27-1130-gc-split-prefill-decode-plan.md`).

## Scratch profiling trace: `VITRIOL_PERF_TRACE` (default: off / `0`)

`VITRIOL_PERF_TRACE=1` emits opt-in aggregate timing lines for scratch
profiling only: `[vitriol-perf] phase=server ...` from the server batch loop
and `[vitriol-perf] phase=ubatch ...` from graph execution (with a sync after
compute so GPU time is included). `0`/unset preserves the existing behavior
and zero overhead in normal production runs. Reported in `/runtime` as
`runtime.perf_trace`; use only in idle-window scratch probes, never leave
enabled in production argv.

---

## Optional cross-GPU split: `VITRIOL_PIPELINE_PARALLEL` (default: on; `=0` disables)

**Live 2026-12-25 evening is per-card dual servers (2 × 184,320 slots each,
`vram_cells=196608`); the split server below is the retained all-VRAM fallback.**
Layer-split servers use `--tensor-split` / `[gpu] tensor_split`. Scheduler pipeline-parallel async overlap is enabled by default; the split Inkling 2 4-slot/ubatch 256 reserve fits (585 MiB CUDA0 + 1,471 MiB CUDA1 compute, 30 MiB host pinned in the 2026-12-25 gate) and improved decode ~9% and concurrent 2-slot prefill ~9%. Set `VITRIOL_PIPELINE_PARALLEL=0` to restore the serial scheduler path. Per-device SM caps for split servers: `sm_cap = 0.65,1.0` (see the SM cap section above). Cross-GPU `-ts 12,13` puts physical layers 0–11 (4,151.4 MB) on device 0 and 12–23 + output head (4,643.5 MB) on device 1 (24/24 layer visits, 4/4 full-attn KV slots each).

---

## `vitriol config` TUI settings

Accessed via `vitriol config` at the terminal. All settings are persisted to `~/.vitriol/config` in INI-style format.

| Menu | Setting | Values | Description |
|------|---------|--------|-------------|
| GPU | Device Index | 0-7 | CUDA device to use |
| GPU | Exclude Secondary | true/false | Exclude GTX 960 (CC 5.2) |
| Model | Path | file path | GGUF model location |
| Model | Context | 512-32768 | Context window (tokens) |
| Model | Threads | 1-32 | CPU threads for prompt processing |
| Model | GPU Layers | 1-99 | Layers to offload to GPU |
| VITRIOL | Operation Mode | stream/sync/async/off | RAM Shot + LRU (stream) or alternatives |
| VITRIOL | LRU Cache | 0-4096 MB | VRAM pool for hot expert caching |
| VITRIOL | Verbose | true/false | Debug logging |
| Memory | Memory Mode | on/off | Cross-session persistent memory |
| Memory | Semantic Search | on/off | Sentence-transformers retrieval |
| Context | KV Mode | standard/offload/sparse | KV cache placement + eviction |
| Context | Frozen Prompt | on/off | Stable prefix KV caching |
| Server | Host | IP | Bind address |
| Server | Port | 1024-65535 | API port |
| Server | Parallel | 1-8 | Concurrent request slots |

---

## Kintsugi per-card dual servers (live 2026-12-25 evening)

The live daily driver is two full-model servers, one per card, each with
`parallel = 2`, `slot_context = 184320` (pool 368,640) and host-tier KV
(`vram_cells = 196608`):

- **GPU1** `vitriol-server.service` on :8281 uncapped, profile
  `kintsugi-inkling2-mini` (`device=1`, `exclude_secondary=true`,
  `slot_save_path=/scratch/kvtier-inkling2`). `vitriol config load
  kintsugi-inkling2-mini` selects it.
- **GPU0** `vitriol-server-gpu0.service` on :8280, SM-capped `0.65`, isolated
  HOME `/home/randozart/vitriol-gpu0` (config has `device=0`, `port=8280`,
  `sm_cap=0.65`, `vram_cells=196608`,
  `slot_save_path=/scratch/kvtier-inkling2-gpu0`).
- Router :8279 two upstreams (`gpu1` priority 0, `gpu0` priority 1) spreads
  sessions 2+2; autosave sidecars follow each engine directly (8281 and 8280).

Each server carries a full ~8.4 GiB weight copy (~10.5–10.8 GiB used/card);
one deep session (≤196k KV cells) fits entirely in the 196,608-cell VRAM head,
while the 2-slot host tail (~1.48 GiB/card) sits in the 39 GiB host RAM. The
previous single split server (`kintsugi-inkling2-split`, `-ts 12,13`, 4 ×
184,320 all-VRAM KV) is retained as an offline fallback with config/router/
affinity backups under `/scratch/*.split-*`.

## Kintsugi on GPU1 (superseded; rollback profiles)

`vitriol config load kintsugi-reference-gpu1` selects the 229,376-token
**superseded** Kintsugi-27B reference profile (rollback). It serves **Lapis Occultus** on GPU1
with MTP and lookup drafting and 112,640 GPU-resident KV cells. The
launcher uses the local runtime and chat template under
`~/kintsugi/Kintsugi-27B`. Set `VITRIOL_KINTSUGI_REFERENCE_DIR` to point
to another copy of this runtime.

`vitriol config load kintsugi-gpu1` selects the 65,536-token DFlash n7
profile. Both profiles use [`serve-kintsugi.sh`](../scripts/serve-kintsugi.sh)
and read the model from `~/kintsugi/models` by default. Set
`VITRIOL_KINTSUGI_MODELS` to change the model directory. The DFlash
profile also reads its separate drafter from that directory.

The config menu lists both profiles under Load Config Profile. Review
the flags with `vitriol serve --dry-run`, then use
`vitriol service restart` to apply the selection. The existing systemd
entry point reads the profile on each start. The sidecar follows the
running server, using `~/.vitriol/checkpoints-kintsugi-reference` for
224K and `~/.vitriol/checkpoints-kintsugi` for 65K. A direct-launch
systemd override bypasses profile selection.

## `[gpu] rpc_servers` (config key, no CLI flag / env)

Row-split layer offload to a remote machine over the llama.cpp RPC backend.
Comma-separated list of `host:port` (e.g. `100.x.y.z:50052`).

Requirements:
- **Both** ends built with `-DGGML_RPC=ON` (else `--rpc` is rejected and the
  RPC device never appears). See `docs/DISTRIBUTED_INFERENCE.md` for the full
  setup, the op-count/protocol version fix, and the box B `ggml-rpc-server`
  systemd unit.
- A remote `ggml-rpc-server` listening on the mesh (box B), reachable from
  box A.
- `tensor_split` becomes a **3-way** split with one entry per device:
  `[boxB, GPU0, GPU1]` summing to 1.0. RPC devices land at the FRONT of the
  device list, so box B's layers process every token (position does not
  amortize the cost).

Impact on the fingerprint: `rpc=<host:port>` is appended when set (both serve
paths and `config bless`). Topology-bearing — the flag-provenance rule
(AGENTS.md) requires it in every launch fingerprint.

Trade-off: decode ~10-11 t/s vs ~19 t/s local; prefill is box-B
DDR5-bandwidth-bound (~6-20 t/s). The win is capacity — box B's large unified
memory holds KV/context box A's VRAM cannot. Load the `qwen38-distributed`
profile for a measured split.

---

## `sm_cap` (`[server]` config key, env: `VITRIOL_GPU_SM_CAP`, default: `1.0`)

SM cap fraction `0 < f ≤ 1.0` — limits the engine's CUDA context on the backing
physical GPU to a fraction of the device's SMs via a CUDA **green context**
(`cuDevSmResourceSplitByCount` + `cuGreenCtxCreate`, driver API; on sm_86 the
partition rounds to a multiple of 2 SMs). Purpose: display-safe background tier —
an engine sharing its GPU with the compositor (kwin) can use at most `f` of the
SMs, leaving the rest free for frame work. Promoted to `main` 2026-12-24
(was `dream-inference-engine` / `VITRIOL-dreams`); `VITRIOL_GPU_SM_CAP` is
unset (= 1.0) on the GPU1 daily lane.

- Launcher: `[server] sm_cap = 0.65` → exports `VITRIOL_GPU_SM_CAP=0.65` on serve
  (only when ≠ `1.0`); fingerprint token `smcap=0.65` (emitted only when ≠ 1.0,
  so blessed-vs-launch diffs stay clean). Since 2026-12-25 `sm_cap` may be a
  comma-separated per-physical-device list (`0.65,1.0` caps GPU0 only, GPU1
  uncapped — needed by the cross-GPU split server, plan 1450 C2). A single
  value keeps the legacy all-devices meaning.
- Engine: `ggml_cuda_get_green_context()` lazily creates + caches one green context
  and one green stream per physical device. Green contexts provision no default
  stream (`cuGreenCtxStreamCreate` requires `CU_STREAM_NON_BLOCKING`), so host-side
  buffer ops use the green stream explicitly; the green switch happens at the top
  of `ggml_backend_cuda_init`, before per-device context/stream construction.
- Failure policy: any step that fails (unsupported driver, partition error)
  logs a WARN and the engine runs on the full device — the cap is opt-in and
  never hard-fails. Default `sm_cap = 1.0` changes nothing.
- Evidence (2026-12-24, Kintsugi-Inkling-2-Mini, display-owning GPU0, cap 0.65):
  33.26 t/s engine-side decode over 256 tokens, e2e bench 8.34 vs 11.11 t/s uncapped,
  compositor unaffected, no aborts.

## `slot_context` (`[server]` config key) and the unified-KV pool arithmetic (2026-12-24)

With `--kv-unified` (the launcher always passes it) the engine's `-c` is the
**total KV pool across slots** (`cparams.n_ctx_seq = n_ctx`) and `--kv-unified-per-slot N`
caps the per-slot admission window. `[server] slot_context = N` is that per-slot
window:

- launcher emits `-c (parallel * slot_context)` (pool) and `--kv-unified-per-slot
  slot_context`; primary flag/env: `--kv-unified-per-slot` / `LLAMA_ARG_KV_UNIFIED_PER_SLOT`
- unset `slot_context`: argv is unchanged from the legacy behaviour (`-c context`,
  no cap) — legacy profiles keep their exact flags
- fingerprint: `c=` is the `-c` pool; `slots=` is the per-slot window (e.g. daily
  lane `c=368640 par=2 slots=184320` — two 184,320-token slots)
- engine refuses to boot (`load_model` error) when
  `n_parallel * n_ctx_capped > llama_n_ctx()` (kv_unified + per-slot cap set),
  so an over-subscribed pool can no longer start silently

Daily-lane settings (2026-12-25 evening, per-card): `context = 368640` pool from
`slot_context = 184320`, `parallel = 2`, `vram_cells = 196608` on both GPU1 and
GPU0 (one active deep session ≤196k cells stays all-VRAM; the second slot spills
its tail to host RAM). `ctx_checkpoints = 8` on both lanes (one checkpoint ≈
48.7 MiB host; 8 × 8,192 = 65,536 tokens of in-session overshoot cover —
Inkling2's hybrid/SWA memory needs a checkpoint older than `pos_next − n_swa`,
so a 1-entry ring forced a full re-prefill every GPU0 turn).

Related hardening shipped 2026-12-24:
- `ggml_gallocr_reserve_n` failure now fails closed (no SEGV on a NULL buffer
  placement; regression test `test_sched_reserve_failure_no_segv` in
  `engine/tests/test-alloc.cpp`).
- Banded attention works for any unified-pool cell layout (contiguous run offset
  `cell_start == position 0's cell`; otherwise the banded op's explicit
  `pos_q`/`pos_kv` inputs). Regression: `scripts/test-banded-unified.sh`.
- Per-HOME engine log: a lane with an isolated `HOME` (e.g. `vitriol-gpu0`)
  writes `$HOME/.vitriol/logs/vitriol_gen.log`; the main lane keeps
  `/tmp/opencode/vitriol_gen.log` (TUI readers). `COPULA_LOG_DIR` still overrides.
- Crash-loop containment: `StartLimitIntervalSec=300` / `StartLimitBurst=3`
  (`scripts/systemd/vitriol-server.service.d/startlimit.conf` + gpu0 unit).
- Officina background lane (patch reviewer) honours `VITRIOL_BG_BASE_URL`
  (`~/.vitriol/officina/env` sets it to `http://127.0.0.1:8280` — the GPU0 tier).
- Unit install / refresh: `scripts/install-dream-units.sh` (sudo; installs the
  StartLimit drop-in + gpu0 units + polkit rule; removes the superseded
  `kv-per-slot.conf` env drop-in).

## 4-slot front-door router (`~/.vitriol/router.toml`, user unit `vitriol-router.service`)

`scripts/vitriol-router.py` fronts all four slots on `127.0.0.1:8279` —
GPU1 fast engine (`8281`, priority 0) and GPU0 SM-capped engine (`8280`,
priority 1). Completion requests (`/v1/chat/completions`, `/v1/responses`,
`/v1/completions`, `/completion` + the non-`/v1` engine aliases) get
llama-server's `id_slot` injected: a session keeps a preferred
`(upstream, slot)` (affinity via session headers or a hash of the session
head), new sessions spread 2+2 (fast first), preferred affinity is preserved
across busy-card/down overflow (active placement tracked separately in
`__placements__`), and the session returns to preferred when it has capacity.
All-busy queues stay on the preferred card. Optional `kv_port = true` with
per-upstream `slot_save_dir` opportunistically saves/copies/restores slot KV
(plus `.ckptring`) across cards when `/runtime` schema-1 identities match and
both slots are idle, falling back to fresh routing on any error/timeout;
in-flight slots are leased during routing/migration. Decode-aware placement
(`prefer_decode_isolation = true`) avoids a decoding card when another card
has free capacity; `promote_sole_to_fast = true` promotes a lone capped-card
session to an idle uncapped card via the KV port (no-op without kv_port and
matching `/runtime` identities/dirs; failed migration rolls back to the old
slot; `promote_cooldown_s` hysteresis). Aggregates `/health`,
`/slots` (global ids 0..3 + `upstream`/`upstream_slot`), `/metrics`,
`/metrics/per-upstream`, `/props`, `/v1/models`; diagnostics at
`GET /router/status` and `~/.vitriol/router.log`; additive read-only
`POST /route/preview` returns local capacity/affinity metadata for the
Caduceus local-first overflow proxy without mutating router state.

Deployment: GPU1 `[server] port = 8281`; `vitriol-autosave.service.d/router-port.conf`
sets `VITRIOL_PORT=8281` (sidecar stays direct); Civilis gets
`CADUCEUS_VITRIOL_URL=http://127.0.0.1:8279` and quoted
`CADUCEUS_VITRIOL_MODEL=Lapis Occultus` (model id `civilis-vitriol`).
Officina `probeAdmission` reports `busyCount` and treats the pool as contended
only when every slot is busy. Full reference: `docs/vitriol-router.md`;
plan `.opencode/plans/2026-12-24-1913-vitriol-slot-router-plan.md`.

## Caduceus local-first free overflow (`cloud-free-*`)

`officina/scripts/caduceus-overflow.mjs` is an additive loopback proxy
(`127.0.0.1:8285`, user unit template
`scripts/systemd/vitriol-caduceus-overflow.service`) fronting the local router
`:8279` for model `local-first` and spilling to `cloud-free-openrouter/*`,
`cloud-free-groq/*`, `cloud-free-gemini/*` / `cloud-free-auto` only when all
four local slots are occupied/leased and the request has no local affinity.
`local_wait_ms` (0..5000, default 0) optionally waits briefly for a local
slot before spilling an all-busy `local-first` request; local-only privacy
never spills. Config example: `officina/scripts/caduceus-overflow.example.json`; full
documentation: `docs/CADUCEUS_OVERFLOW.md`. Key env additions:
`OFFICINA_LOCAL_ONLY_PATHS` (session path prefixes/globs for
`X-Caduceus-Privacy: local-only`), `OPENROUTER_API_KEY`, `GROQ_API_KEY`,
`GEMINI_API_KEY`; quota-scoped cooldown state/cache is mode 600 and contains
no keys or prompts. Cloudflare/NVIDIA/Mistral and `/v1/responses` are deferred.

## Responses API conversion for Codex (`VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES`, default `32768`)

`server_chat_convert_responses_to_chatcmpl` (`engine/tools/server/server-chat.cpp`)
makes Codex's Responses requests usable by the chat template:

- `type:"namespace"` tools flatten into chat function tools: the default
  `functions` namespace keeps the bare inner name, other namespaces become
  `<ns>.<inner>` (chatcmpl name); `strict` defaults to `true`. Codex-hosted
  connector apps (`mcp__codex_apps__*`, ~720 KiB of schemas per request) are
  always skipped and counted as `namespace(codex-apps)`. Remaining namespaces
  flatten first-come in request order under a per-request JSON byte budget (env
  override `VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES`, default 32768 = 32 KiB;
  over-budget entries count as `namespace(over-budget)`). Captured Codex 0.180
  request: 24 namespaces / 495 tools / 740 KB → the 5 small namespaces (`goals`,
  `multi_agent_v1`, `mcp__node_repl`, `message_user`, `mcp__caduceus_dispatch` =
  17.4 KB, 14 tools) flatten; 19 codex-apps namespaces + `web_search` skip.
- Input `function_call` items carrying `namespace` get the same `<ns>.<inner>`
  name so history matches the tool list.
- Output `function_call` items (final, stream final and
  `response.output_item.added`) split a `<ns>.<inner>` name back into `namespace`
  + `name` fields (`server_chat_split_namespaced_tool_name`).
- `web_search_call` history items (Codex never resends results) become a compact
  assistant text note (`[web_search] search: "..." (completed)`), clamped at
  2 KB.
- Skipped tool types and skipped input item types each emit at most ONE
  aggregated warning per request: `Responses: skipped unsupported tool type(s):
  'namespace(codex-apps)' x19, 'web_search' x1`.
- Civilis catalog (`caduceus-standalone/src/gateway.rs`) advertises
  `context_window`/`max_context_window` 184,320 for `civilis-vitriol`
  (`CADUCEUS_VITRIOL_CONTEXT_WINDOW` override).

## Recommended Configs by Use Case

### Max throughput (daily OpenCode use)

```bash
vitriol serve --detach
# 6.21 tok/s, 1.3 GiB VRAM, no memory overhead
```

### Long context coding sessions

```bash
vitriol serve --detach --kv-mode offload --frozen-prompt on
# 5.80 tok/s, 20,000+ token context, prefill cached after first request
# 2 graph splits (optimal scheduling)
```

### Persistent memory (multi-session projects)

```bash
vitriol serve --detach --memory-mode on --semantic-mode on
# 5.03 tok/s, cross-session recall, semantic retrieval
```

### Maximum everything

```bash
VITRIOL_PREDICTIVE_PREFETCH=1 vitriol serve --detach \
  --memory-mode on \
  --kv-mode offload \
  --frozen-prompt on \
  --semantic-mode on
# 4.5-5.0 tok/s, 20K+ context, persistent memory, semantic search, prefetch, cached prefill
```

### Chimera dual-backend (max throughput)

```bash
vitriol serve --detach --chimera-mode auto --spec-type mtp --spec-draft-n-max 2 --pin-layers 8
# 23.3 tok/s, CUDA+Vulkan hybrid, expert MoE on CUDA, dense ops on Vulkan
# Auto-detected when both backends available (default)
```

### Chimera tuning

| Flag | Options | Effect |
|------|---------|--------|
| `--chimera-mode` | auto, cuda, vulkan, off | Backend routing mode |
| `--pin-layers N` | 0-32 | Expert tensors cached in VRAM (default 8) |
| `--predictive-prefetch` | on, off | Overlap expert DMA with compute |

### V cache quantization (advanced, risky)

**⚠️ WARNING:** Setting `--kv-quant-v` to `q8_0` or `q4_0` may produce garbage output
with VITRIOL expert offloading. The `--cache-type-v` flag corrupts output due to an
interaction between VITRIOL's buffer type and llama.cpp's flash attention for the
qwen35moe architecture (see EXPERIMENT_LOG.md Experiment 17).

Default: `f16` (safe). Only change if you have verified it works with your model.

---

## Cost-Benefit Quick Reference

| Flag | tok/s | VRAM saved | System RAM used | Best for |
|------|-------|------------|-----------------|----------|
| (none — standard) | 6.21 | ~8.7 GiB* | ~10 GiB* | Daily use |
| `--kv-mode offload` | 5.80 | +0.5 GiB | +0.5 GiB | Long contexts |
| `--memory-mode on` | 5.03 | — | +~10 MB | Cross-session recall |
| `--semantic-mode on` | ~5.0 | — | +80 MB | Large memory DBs |
| All of the above | ~4.5-5.0 | ~9.2 GiB | ~10.6 GiB | Max capability |

*\*RAM Shot baseline: expert weights in host RAM (10 GiB), non-expert weights in VRAM (1.3 GiB).*

For detailed test methodology and measured numbers, see `TEST_REPORT_2026-05-17.md`.

---

## Post-split runtime knobs and telemetry (2026-12-25)

| Knob | Default | Meaning |
|---|---|---|
| `VITRIOL_CKPT_RING_MAX_MIB` | `512` | Per-slot checkpoint-ring sidecar budget (`slot*.bin.ckptring`); oldest entries dropped; 0 disables |
| `VITRIOL_CKPT_RING_PERSIST` | `1` | Set `0` to disable writing/reading checkpoint-ring sidecars |
| `VITRIOL_TEST_UBATCH` | — | Test-only ubatch override used by `scripts/test-split-gpu.sh` |

- **Checkpoint ring persistence:** `POST /slots/:id?action=save` writes
  `<slot>.bin.ckptring` next to the state file (bounded, atomic) and restore
  rehydrates the ring; periodic mid-prompt checkpoints are retained so prefix
  divergence can roll back to a persisted checkpoint instead of re-prefilling
  from token 0. Old `.bin` files without sidecars still load. Note: automatic
  prompt-cache disk mirrors (`cache-*.bin`) do **not** yet carry a checkpoint
  ring; only slot save/restore sidecars do (separate follow-up).
- **Live telemetry:** `/slots` adds `n_prompt_tokens_total`, `prompt_tps`,
  `decode_tps` (`n_prompt_tokens` remains the currently filled prefix). `/metrics`
  adds gauges `llamacpp:prompt_tokens_inflight`,
  `llamacpp:prompt_live_tokens_per_second`,
  `llamacpp:decode_live_tokens_per_second` (mirrored under `vitriol:`), and
  `requests_processing` now reflects active processing slots in the cached
  non-blocking scrape.
- **Runtime contract (`GET /runtime`, additive schema 1):**
  `{"schema":1,"ok":bool,"build":{"info":...},"model":{basename,desc,ftype,
  n_ctx_train,n_embd_inp,n_params,size_bytes},"runtime":{n_ctx,n_parallel,
  slot_window,kv_unified,kv_unified_per_slot,cache_type_k,cache_type_v,
  flash_attn,n_ubatch,n_ctx_checkpoints,checkpoint_min_step,cache_ram_mib,
  ctx_resize,kv_vram_cells,ckpt_ring_persist,ckpt_ring_max_mib,
  responses_namespace_budget_bytes,kv_cache_max_gb,kv_disk_trim_x,
  pipeline_parallel_env},"topology":{n_devices,split},"sm_cap":[...],
  "pipeline":{"enabled":bool,"reason":"enabled|single_device|env_disabled|
  not_all_layers_offloaded|not_layer_split|kv_offload_disabled|
  tensor_overrides|backend_no_async_events|reserve_fallback"},"checks":[...]}`.
  Model path is reduced to basename; no prompt/secret data. Critical runtime
  knobs are parsed once in `engine/include/vitriol-runtime.h`; a static check
  verifies no direct critical `getenv` remains. Pipeline decision is pure
  (`engine/include/vitriol-pipeline.h`) and logged once at context init;
  per-card single-device servers report `disabled (single_device)`, split uses
  the env/default gate.
- **Decision counters (`llamacpp:` + `vitriol:` mirrors):**
  `prompt_cache_pure_append_total`, `prompt_cache_restored_total`,
  `prompt_cache_checkpoint_restore_total`, `prompt_cache_full_reset_total`,
  `pinned_busy_defer_total`, `restore_reject_total`. Router affinity state
  writes `"__schema__": 1` (legacy bare mapping readable); sidecar identity
  writes `"schema": 1` (legacy readable).
- **Smart TUI (`vitriol tui`):** btop-style visual Dashboard. Discovers engines
  from the front-door router (`VITRIOL_ROUTER_URL`, default
  `http://127.0.0.1:8279`; explicit `VITRIOL_GEN_PORT` forces direct
  single-engine mode) and polls each upstream directly in parallel. The shared
  status header and router line show engine/slot counts, pooled prefill/decode
  t/s, router pips/reserved sessions and warnings; one header per engine shows
  cap/placement and compact `Done` totals; all gauges are single-row vertical
  8-dot braille time-series rasters (no block sparklines, no horizontal gauge
  fills, no second graph row): filled cells use continuous theme `BrailleRamp`
  colour by intensity, Activity running vivid green→cyan, active graphs full
  ramp, inactive phases dimmed 20% toward the background (never flat gray),
  baseline zero cells faint `⣀`. Engine header keeps one persistent single-row
  `▲ pre`/`▼ dec` graph line (separate histories, shared per-engine sticky
  rounded fixed rate ceilings from tracked peaks; no window-peak rescaling),
  slot rows are sorted by `slot.id` with fixed columns across idle/prefill/
  decode and always show the context-fill history raster at fixed 0..1 plus
  `ctx NN%`, phase/rate, count and task; slot histories reset on new concrete
  task acquisition (`id_task` change while processing; transient missing
  `id_task` preserves the last known task) so old traces do not bleed across
  tasks. The focus pane (selected with `↑`/`↓` or `k`/`j`) shows one row of
  per-slot prefill/decode/context rasters plus exact raw
  prompt/done/restore/KV/TTFT facts; at width ≥110 it adds a
  `scale pre N t/s · dec M t/s` note exposing sticky rate ceilings. Histories
  are in-memory, cap 120 samples (~4 min at 2 s polls), never phase-mixed,
  reset on engine/GPU identity change or slot task acquisition, and remain
  visibly dimmed-ramp coloured when inactive. Per-engine autosave units are
  discovered from `/proc/<pid>/cgroup` so GPU0 checkpoint I/O uses
  `vitriol-autosave-gpu0.service`; wide engine headers show a compact
  `KV save|restore` badge. GPU hardware gauges (VRAM/util/temp/power/clocks)
  and host memory use braille rasters and compact on short terminals.
  `Now` is live `/slots`+gauges; `Done` is per-engine `/metrics` completed
  counters; pool values sum per-engine values (never router flattened
  `/metrics`). `vitriol-tui --dump` remains the exhaustive plain-text one-poll
  view. Fallbacks: router down → direct active-profile port with warning;
  one-upstream split topology → one engine with four slots. Per-engine logs
  come from `/proc/<pid>/fd/1`; slot keys are `upstream:local_slot`.
  `/router/status` upstreams include `reserved` (unexpired `session_ttl_s`
  sessions). The router's flattened `/metrics` remains unchanged and is not
  used for per-card token figures.
- **Split-aware `vitriol serve --plan`:** calls `scripts/vitriol_split_plan.py` to
  read GGUF loop/sliding-window/tensor geometry and report per-card physical
  layers, visits, full-attn KV visits, weights, KV estimate and output head
  (falls back to the legacy heuristic for non-GGUF fixtures).
- **Split + SM-cap observability:** engine startup log emits `split topology:` and
  per-device `split device N ... SM cap X applied/not applied`; `/props.split`
  exposes the same data plus weights and applied SM-cap target/total SMs.
- **Profile switching:** `vitriol <profile>` writes `~/.vitriol/active-profile`
  and restarts `vitriol-server.service` then `vitriol-autosave.service` as two
  single-unit calls (polkit-safe). Aliases: `split`/`inkling2-split` →
  `kintsugi-inkling2-split`.

---

*Last updated: 2026-12-25*
