# BUGS.md

Bugs and root causes are logged here per `AGENTS.md` §4.6 / §9.6. Timestamped records
are historical — reference them, never edit retroactively. Companion to
`docs/CHANGELOG_2026-08-06.md` and `docs/CURRENT_ARCHITECTURE.md`.

## 2026-08-06 — Copula / runtime bugs found and fixed

### 1. Uncommitted edge write stalled SQLite writes ~5 s (Hermetis store)
- **Where**: `libvitriol/hermetis/db.py` — `store_episode` called `_ensure_edge`
  (edge INSERT) without a commit, leaving an open write transaction that held the
  SQLite write lock.
- **Symptom**: the 3rd sequential `/hermetis/store` request stalled ~5 s
  (`busy_timeout`) under threaded Flask; direct single-thread calls masked it.
- **Fix**: commit after the edge link; `get_or_create_edge` now commits under the write
  lock. Also held `_write_lock` across the entire write (was only around the connection
  fetch).

### 2. `vitriol setup` cleared the capability it just set
- **Where**: `scripts/vitriol` — `setup_caps` (setcap) ran BEFORE `fix_rpath`
  (patchelf), which rewrites the ELF and clears file capabilities.
- **Symptom**: after `sudo vitriol setup`, `getcap` on llama-server was empty.
- **Fix**: reordered — `fix_rpath` first, `setcap` last (`a583047`).

### 3. `VITRIOL_KV_MODE=offload` aborted on CPU-placed layers
- **Where**: `llama.cpp/src/llama-kv-cache.cpp` — the offload branch called
  `ggml_backend_dev_host_buffer_type(dev)` for every layer; CPU-placed layers
  (il >= ngl) have a device whose `get_host_buffer_type` is NULL (ggml-cpu.cpp:489) →
  NULL → `ggml_backend_buft_is_host(NULL)` assert during KV cache init.
- **Fix**: fall back to the normal device buffer type when the host buffer type is NULL
  (submodule `85d01eda8`).

### 4. `get_edge_targets` UNION column mismatch after node-versioning migration
- **Where**: `libvitriol/hermetis/db.py` — `SELECT e.*, ... UNION SELECT n.*, ...`.
- **Symptom**: `sqlite3.OperationalError: SELECTs to the left and right of UNION do not
  have the same number of result columns` — exposed when P3.1 added
  `git_rev`/`superseded`/`superseded_by` to `knowledge_nodes` (column counts diverged).
- **Fix**: explicit matching columns (`_type, id, created_at, content, strength`).

### 5. Clean build fails: cpp-httplib linked without -fPIC
- **Where**: `scripts/build-llama-server.sh` — vendored `cpp-httplib` static lib is
  linked into `libllama-common.so`; a clean configure failed with
  "relocation R_X86_64_TPOFF32 ... recompile with -fPIC".
- **Fix**: `-DCMAKE_POSITION_INDEPENDENT_CODE=ON` added (`cfa0ef9`).

### 6. Stale-build artifacts (two instances)
- **BERT zero embeddings** (P2-era binary): "fast"→norm 0.0, "hello world"→1.0,
  backend- and pooling-independent. **NOT a current-source bug**: a clean rebuild
  produces correct embeddings (norm 1.0, all inputs). Root cause: stale P2-era server
  processes (killed). GGUF-GPU embeddings verified working; backlog closed.
- **Decode regression** (full-launch test): 8–15 t/s vs ~30 baseline. Root cause:
  stale incremental build dir. Clean rebuild yields **37–38 t/s** (better than baseline).
- **Lesson**: after heavy testing/edits, do a clean rebuild (`rm -rf build` + the PIC
  flag) before trusting any measurement.

### 7. Bad model file (not a fork bug)
- `qwen3.6-35b-a3b-instruct-TQ1_0.gguf` produces garbage in every mode (stream + CPU);
  the dense BitNet TQ1_0 substrate is fine in the fork. The file is suspect (bad
  conversion / vision-model tokenizer). Stream/VITRIOL-knob sweep deferred behind a
  known-good stream-requiring model.

## 2026-08-06 — tooling issues (not runtime bugs)

- **Praetor intent rule** rejects valid Python `#` comments (verified with a minimal
  file) — disabled via `.praetor.toml` `[intent] enabled=false` (maintainer decision).
- **Praetor pre-commit hook** flagged the whole repo baseline (38k+ diagnostics) —
  scoped to changed files, then made **diff-aware** (`scripts/praetor_diff.py`): only
  NEW diagnostics relative to the staged version gate commits.
- **fish shell** (`sudo prlimit --pid $$ ...`) — `$$` invalid in fish; use
  `$fish_pid` and `; and`.

### 8. `vitriol stop` failed + launches appeared broken (port phantom + set -e aborts)
- **Where**: `scripts/launch_vitriol_full.sh` / `launch_copula.sh`.
- **Symptom**: `vitriol stop` exited 1 without killing the gen server; launches reported
  "exited immediately" while the model was actually still loading; a stale gen server
  held :8279 invisibly (ss -p/lsof/fuser showed owner "-", inode unclaimed in /proc).
- **Root causes**:
  1. `port_pid` relied on `ss -p`, which cannot attribute pids for our own `setsid`
     servers; the pipeline returning non-zero on a miss **aborted the script under
     `set -euo pipefail`**.
  2. Launch hardening polled for the **port binding**, but the port binds only after the
     ~50 s model load → a healthy loading server was misread as dead.
  3. `log_err` matched the benign "failed to fit params" warning as a fatal error.
- **Fixes**: `port_pid` now falls back ss -> lsof -> **pgrep (cmdline `--port`)** -> fuser
  and always returns 0; hardening polls **process liveness** (`kill -0`), not binding;
  `log_err` uses fatal-marker patterns only; launch treats a healthy port as
  already-running; `stop` kills by pid (or socket as last resort).

## 2026-12-06 — one-engine work (Kintsugi lane on `vitriol-server`)

Context: `.opencode/plans/one-engine-project-2026-12-05.md`. Records kept so the next session does not
re-derive them.

### 1. `-b < 32` hard-aborts the engine (core dump) — FIXED
- **Where**: `engine/common/arg.cpp` `-b/--batch-size` had no validation;
  `engine/src/llama-context.cpp:1786` asserts `n_tokens_all <= cparams.n_batch`.
- **Symptom**: `vitriol-server -b 1 …` loads the model, then `Aborted (core dumped)` with
  `GGML_ASSERT(n_tokens_all <= cparams.n_batch) failed` on the first request. The server submits whole
  prompt chunks, so a 1-token logical batch can never satisfy the assert.
- **Fix**: the flag now rejects `value < 32` with `error while handling argument "-b": batch size must
  be >= 32`; `-ub` rejects `< 1` and its help text states it must be <= the batch size. Verified:
  `-b 1` and `-b 31` error cleanly, `-b 32` parses.
- **Not fixed**: the assert itself is still an abort rather than a returned error. Any future path that
  submits more tokens than `n_batch` still crashes; the CLI guard only closes the user-reachable door.

### 2. MTP speculative decoding is not bit-exact on near-ties — OPEN
- **Where**: `engine/common/sampling.cpp` (`common_sampler_sample_and_accept_n`) and whatever makes a
  4-row verify evaluation differ numerically from a 1-row decode.
- **Symptom**: with `--spec-type draft-mtp --spec-draft-n-max 3`, greedy output diverges from a
  no-draft run on 1 of 8 golden prompts: one token differs, then both continuations stay fluent.
- **Evidence** (`VITRIOL_SPEC_TRACE=1`): the acceptance predicate is **correct** — every accept has
  `draft == target`, every rejection has `target == its own argmax`, and the sampled token equals the
  logged argmax. The accepted margins sort to `0.0066, 0.8070, 0.8790, 2.2802, 2.8569`: the drift
  happens on a **0.0066-logit near-tie**, where any numeric difference between a 4-row verify and a
  1-row decode flips argmax.
- **Refuted along the way** (do not re-chase): attention/quantized-V as the site
  (`VITRIOL_FATTN_TRACE=1` shows the main model's attention always runs 1 row at the real KV length);
  `parallel_blocks` sizing; VEC `cols_per_block`; VEC-vs-MMA dispatch; row-dependent matmul accumulation
  for prompt shapes (`-ub 2`, `-ub 4`, `-ub 128` give identical 32-token generations).
- **Mechanism (measured, same day)**: CUDA `MUL_MAT` is **not batch-invariant for non-quantized
  weights**. Probe `engine/tests/test-matvec-batch-invariance.cpp` (same row, n=1 vs n=4, bitwise,
  CUDA0): **f32 DIFFERS** (max 9.84e-03, 185/256 rows), **f16 DIFFERS** (8.65e-03, 161/256), while
  **q8_0 and q4_0 are BIT-IDENTICAL**. CPU differs for f32 by only 1.05e-05 (nothing material).
  The model's GDN layers are exactly the non-quantized case: 96 F16 `ssm_alpha/beta` [5120,48] and
  48 F32 `ssm_conv1d` [4,10240]. A ~8.7e-03 logit error at 4 rows versus 1 row flips the 0.0066
  near-tie — and only MTP creates multi-row batches through the GDN path, which is why plain decoding
  and lookup never showed it. Quantized KV was a red herring.
- **Mat-vec half fixed and proven** (`c75be42`, `8354b55`): under `GGML_CUDA_BATCH_INVARIANT` the probe
  is BIT-IDENTICAL for f32/f16/q8_0/q4_0 across the synthetic shape *and* the model's real GDN shapes
  (`5120x48` F16 gate projections, `10240x4` F32 conv). Without the flag the F16 projections differ by
  up to 0.11. The engine is also deterministic (two identical runs match), so the residual 7/8 is real.
- **Remaining site is NOT a matmul.** With the matvec provably invariant, what is left are the paths
  that have separate code for 1 token vs 4: the GDN recurrent update and `ssm_conv1d`. Our own imported
  kernel says so in a comment (`gated_delta_net.cu:459-466`): *"The two kernels do not give the same
  bits. Batch-invariant mode: the number of tail tokens is the same with and without rollback"* — i.e.
  the flag equalises the **kernel split**, not the numerics of the two kernels.
- **Status**: open, with the trade-off explicit. Making greedy speculation bit-exact for this
  architecture means either the reference's replay/rollback design (accept drafts without re-running
  the GDN path) or an explicit statement that chunked GDN at n>1 is numerically distinct from n=1, in
  which case the warning is permanent for qwen35-family models. No default was changed.

### 3. `-fa off` with a quantized V cache — NOT A BUG (record corrected same day)
- **First recorded as**: "fails with `failed to create_context` and no cause".
- **Correction**: the engine states the cause plainly —
  `E llama_init_from_model: quantized V cache requires flash_attn to be enabled`
  (`src/llama-context.cpp:3845`). The original claim came from tailing three lines of the log, which
  showed only the downstream `failed to create_context` and the server exit.
- **Lesson**: read the whole load log, not its tail — the same mistake as the HEAD2 misdiagnosis (§6).

### 4. A measurement script leaked a 6.9 GiB engine and poisoned three runs — FIXED (test infra)
- **Where**: `/tmp` harnesses used during S3, and `engine/tests/check-one-engine.sh`.
- **Symptom**: when a run was interrupted (tool timeout), the child server survived; every later run
  then failed with `failed to create MTP context` — indistinguishable from a code regression, and it
  cost ~20 minutes of misattributed OOMs.
- **Fix**: `check-one-engine.sh` keeps a `LAUNCHED_PIDS` list with an `EXIT/INT/TERM` trap and calls
  `require_vram` before every GPU check, so an OOM is attributed to the environment. Verified: a run
  leaves no process and the card returns to baseline.

### 5. `-ngl` on a looped arch silently left the replay pass on the CPU — FIXED
- **Where**: `engine/src/llama-model.cpp` offload reporting.
- **Symptom**: `inkling2_loop` has 24 physical layers but 48 execution slots; `-ngl 24` put the first
  pass on the GPU and the whole replay pass on the CPU (0.1-0.8 t/s vs ~16) with no message.
- **Fix**: the loader now warns `looped architecture: 24 physical layers serve 48 execution slots` and
  `-ngl 24 leaves the replay pass on the CPU; use -ngl 49 to cover every slot` (`2455392`).

### 6. Non-bugs recorded to prevent re-chasing
- **HEAD2 is not inert.** `LLAMA_HEAD2=512` engages: VRAM 9016 -> 8414 MiB, decode 13.35 -> 13.79 t/s,
  logged as `two-stage head: stage 1 q4_0 682.0 MiB in VRAM, exact q8_0 1288.3 MiB in system RAM`. An
  earlier note claiming it was inert was wrong twice: it grepped `head2` where the log says
  `two-stage head`, and it inferred from a missing log line instead of a resource counter.
- **This engine suppresses INFO unless `-lv 5`.** Absence of output is not absence of engagement —
  always confirm with `-lv 5`, a VRAM/RSS delta, or an explicit trace.

### 7. RS replay runs on the CPU in the prefill graph — OPEN
- **Where**: `engine/src/llama-graph.cpp` (`llm_graph_input_rs::set_input_rs`, `build_rs`),
  `engine/ggml/src/ggml-cuda/gated_delta_net.cu` (replay branch).
- **Symptom**: with `LLAMA_RS_REPLAY=1` and MTP n=3 on Kintsugi-27B, a 12-token prompt takes
  **255,216 ms** (21,268 ms/token) against **862 ms** without replay, while decode in the same
  process runs at **29 t/s** and `nvidia-smi` shows **1% GPU utilisation** with one host thread
  spinning. The reference engine (`~/kintsugi/Kintsugi-27B/bin/llama-server`) does the same shape
  in **740 ms** with `LLAMA_RS_REPLAY=1`.
- **Reading**: the replay op is being placed on the CPU for the prefill graph only — the same
  process decodes on the GPU. The reference warns about exactly this failure mode
  (`qwen35.cpp:566-569`: "other GPU backends reject it in supports_op, which would silently move
  the whole recurrent op to CPU"). A one-token prompt stays fast (894 ms total), so the placement
  depends on the prefill ubatch shape.
- **Do not** attribute this to kernel cost: my first reading was "the replay kernel is 296× slower",
  which is wrong — an all-GPU path at 1% utilisation is not a compute-bound one.
- **Next check** (in this order): `GGML_SCHED_DEBUG=2` on the prefill graph to see which node lands
  on `CUDA_Host`; whether `s_pinfo` (a host-resident input) forces the op's split; then compare the
  reference's assignment for the same graph. The prefill ubatch split under replay is also unproven:
  the `ubatch n_tokens` trace never fired, so `llama_memory_recurrent::init_batch` may not be the
  splitter the hybrid memory uses.

### 8. Hybrid graph inputs never filled the replay planes — FIXED (`13487c6`)
- **Where**: `engine/src/llama-graph.cpp`, every `llm_graph_input_mem_hybrid*::set_input`.
- **Symptom**: qwen35 is a hybrid model, so its graphs use `llm_graph_input_mem_hybrid`, which
  duplicated the `s_copy` fill loop and never wrote `s_pinfo` or `s_copy0`. The fused replay op read
  an uninitialised info tensor — `[row, rejected, fresh]` per sequence, garbage.
- **Fix**: adopted the reference's shared `llm_graph_input_rs::set_input_rs()` and deleted the three
  duplicated loops, so every input class fills all planes through one path. Confirmed by
  `VITRIOL_RS_TRACE=1` printing the row indices that were previously never computed.

### 9. The S gather used snapshot indices on a one-row plane — FIXED (`13487c6`)
- **Where**: `engine/src/llama-graph.cpp` `llm_graph_context::build_rs(inp, s, ...)`.
- **Symptom**: `s_copy()` returns `rs_idx*size + src0`, correct for the R planes (they keep
  `1 + n_rs_seq` rows) and **out of bounds** for a replayed S plane, which has one row. The trace
  showed `idx=3` on the step before `CUDA error: an illegal memory access` in
  `k_get_rows_float_vec`, 219 KB past the 171 MiB RS buffer.
- **Fix**: the plane height chooses the row tensor — live rows (`s_copy0_*`) for a one-row plane,
  snapshot rows otherwise. The reference does the same at its S call site (`qwen35.cpp:576` passes
  `s_copy0_main` explicitly); the height rule reaches the same indices without touching every model.
