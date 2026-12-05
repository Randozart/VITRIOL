# Port plan: Unsloth Qwen4 + MoE cache features into VITRIOL engine

**Date:** 2026-12-05
**Mode:** PLAN (research-first)
**Trigger:** owner requested a plan to port all Unsloth Qwen4 features.

---

## 1. What's already in our frozen fork

### 1a. Qwen4 model support (COMPLETE)

Our fork already has full Qwen4 (`qwen4exp`) support:

| Component | Status | Location |
|-----------|--------|----------|
| Arch enum `LLM_ARCH_QWEN4EXP` | ✅ | `src/llama-arch.h:48` |
| Arch name `"qwen4exp"` | ✅ | `src/llama-arch.cpp:47` |
| Model class `llama_model_qwen4exp` | ✅ | `src/models/models.h:2396`, `src/models/qwen4exp.cpp` |
| PLE hparams (ngram size, heads, conv kernel) | ✅ | `src/models/qwen4exp.cpp:64-112` |
| PLE tensors (key, value, norm_key, norm_query, norm_conv, conv1d) | ✅ | `src/llama-arch.cpp:592-597`, `src/models/qwen4exp.cpp:241-246` |
| PLE KV cache patterns (`cache_ple_r_l*`) | ✅ | `src/llama-model.cpp:410` |
| QSA (block-sparse attention) | ✅ | `src/llama-memory-hybrid-idx.h`, `src/models/qwen4exp.cpp` |
| HC (hyper-connection) tensors | ✅ | `src/llama-arch.h:641-657` |
| Lazy mode (`--lazy-mode on|auto|off`) | ✅ | `common/arg.cpp:2740-2748` |
| Tensor override (`-ot tensor=buft`) | ✅ | `common/arg.cpp:2784` |
| Static CPU MoE (`-cmoe`, `-ncmoe`) | ✅ | `common/arg.cpp:2790-2803` |

### 1b. What's MISSING (needs porting)

| Feature | Upstream PR | Status | Complexity |
|---------|------------|--------|------------|
| **`--ple` flag** (swap engram precision) | #33626 (Qwen4 model) | ❌ NOT in fork | LOW |
| **`llama_moe_cache`** (GPU LRU cache) | #33248, #33698, #33283 | ❌ NOT in fork | HIGH |
| **`--moe-cache-mib`** flag | #33248 | ❌ NOT in fork | MEDIUM |
| **`--moe-cache-split`** flag | #33283 | ❌ NOT in fork | MEDIUM |
| **`--moe-cache-direct-io`** flag | #33698 | ❌ NOT in fork | HIGH |
| **`--moe-cache-host-mib`** flag | #33248 | ❌ NOT in fork | HIGH |
| **Expert bank dedup** | #33130 | ❌ NOT in fork | MEDIUM |
| **Page-lock for host experts** | #33612 | ❌ NOT in fork | LOW |
| **Compute buffer borrowing** | #33473 | ❌ NOT in fork | MEDIUM |
| **GGML_OP_CUSTOM signalling** | #32076 | ❌ NOT in fork | HIGH |

---

## 2. Porting strategy

### 2a. Phase 1: `--ple` / `--shard` (LOW complexity, HIGH value) — **PORTED 2026-12-05**

**Corrected after reading the prior art.** `--ple` is upstream **PR #31185
`feat: external PLE file loading`** (merged). It is *not* a bespoke PLE loader:
`--ple` is an **alias for `--shard`**, and the mechanism is "load extra GGUFs as
additional shards of the same model". The engram table is a one-tensor GGUF
(`per_layer_token_embd.weight`), so "swap engram precision" = "point `--ple` at
a table quantised separately".

Design as ported:

1. `common_params_model` gains `std::vector<std::string> shards` and
   `get_paths()` (main path first, deduplicated).
2. `common/arg.cpp`: `{"--ple", "--shard"} "FNAME,..."` appends CSV items to
   `model.shards` (repeatable); env `LLAMA_ARG_SHARD`.
3. `common_model_load(paths, mparams)`: one path → `llama_model_load_from_file`,
   more → `llama_model_load_from_splits`. `common/fit*`, the draft model loader,
   `tools/fit-params`, `tools/llama-bench` and the server presets take path
   vectors now (so `--fit` measures the same file set that gets loaded).
4. `llama_model_loader`: the numbered backbone is auto-discovered as before; a
   user path naming a backbone split *replaces* that entry (splits may live on
   different drives), every other path becomes an extra shard appended after the
   backbone.
5. PLE-only detection: a GGUF whose only tensor is
   `per_layer_token_embd.weight`. Such an **extra shard overrides** the model's
   table (element/byte counters corrected, `weights_map` entry replaced). A
   **backbone split** holding only that tensor may be **absent from disk**; it is
   skipped and validated strictly (`n_skipped == 1` and
   `n_backbone_tensors + 1 == declared_tensors`).
6. Tensor-count sanity stays strict for real split sets and degrades to an
   informational log when extra shards make the declared count meaningless.
7. Converter: `convert_hf_to_gguf.py --ple-only | --no-ple` plus
   `GGUFWriter(tensor_filter=...)`, so backbone and table can be exported and
   quantised separately from the same checkpoint.

Operator form: `-m model-Q4_K_M-00001-of-00003.gguf --ple /fast/ple-Q8_0.gguf`.

**Files:** `common/arg.cpp`, `common/common.{h,cpp}`, `common/fit.{h,cpp}`,
`common/speculative.cpp`, `src/llama-model-loader.cpp`, `tools/fit-params`,
`tools/llama-bench`, `tools/server/server-models.cpp`, `conversion/base.py`,
`convert_hf_to_gguf.py`, `gguf-py/gguf/gguf_writer.py`, `engine/docs/models.md`.

**Verification:** `tests/test-shard-loader.cpp` (6 cases),
`tests/test-arg-parser.cpp` (shard parsing), `gguf-py/tests/test_gguf_writer.py`.
Note: the converter CLI needs `torch`, which is not installed on this host, so
the Python side is verified by `py_compile` + the `gguf-py` writer tests only.

### 2b. Phase 2: `llama_moe_cache` (HIGH complexity, HIGH value)

**What it does:** GPU LRU cache for MoE expert weights. Keeps the most-recently-used experts on GPU and streams the rest from SSD/page-cache. Measured 2× decode improvement on 24 GB VRAM.

**Implementation (from upstream PRs):**

1. **Core module** (`src/llama-moe-cache.cpp` + `.h`):
   - LRU cache with configurable size (`--moe-cache-mib`).
   - Expert bank allocation and eviction.
   - DMA transfer pipeline (CPU → GPU).
   - Integration with the graph builder (route MoE layers through the cache).

2. **GPU LRU cache** (from #33248):
   - `--moe-cache-mib N`: set cache size in MiB.
   - Expert banks are allocated in a ring buffer.
   - LRU eviction when the cache is full.

3. **Disk-backed host cache** (from #33248):
   - `--moe-cache-host-mib N`: host RAM cache between GGUF and device cache.
   - GGUF → host cache → device cache pipeline.
   - `pread` reaches steady throughput faster than `mmap`.

4. **Per-device cache proportions** (from #33283):
   - `--moe-cache-split N0,N1,...`: set per-device cache proportions.
   - Works with asymmetric multi-GPU setups.

5. **Pipelined O_DIRECT reads** (from #33698):
   - `--moe-cache-direct-io`: pipelined direct I/O reads.
   - Ring of 32 pinned 2 MiB slots per device.
   - Disk and copy engine run concurrently.
   - 9.53 s prompt / 4.57 t/s decode vs 151.7 s / 0.89 t/s master mmap.

6. **Expert bank dedup** (from #33130):
   - Deduplicate physical expert banks across looped MoE layers.
   - Eliminates cache state duplication.

7. **Page-lock for host experts** (from #33612):
   - Pin host experts when MoE cache enabled with `-lm auto`.
   - +40% decode on RTX 5090.

8. **Compute buffer borrowing** (from #33473):
   - Borrow idle prefill compute buffer as MoE cache during decode.
   - +12% decode on RTX 5090, +5–25% multi-slot.

9. **GGML_OP_CUSTOM signalling** (from #32076):
   - Run everything without syncs.
   - ~10% on CUDA Linux, huge on Vulkan/Windows.

**Files to create/modify:**
- `src/llama-moe-cache.h` — new header
- `src/llama-moe-cache.cpp` — new module
- `src/llama-context.cpp` — integrate MoE cache into context
- `src/llama-model.cpp` — route MoE layers through cache
- `common/arg.cpp` — add `--moe-cache-mib`, `--moe-cache-split`, `--moe-cache-direct-io`, `--moe-cache-host-mib` flags
- `common/common.h` — add MoE cache params to `common_params`
- `src/ggml-cuda/` — CUDA backend integration (expert bank allocation, DMA pipeline)

**Estimated effort:** 2-4 weeks
**Risk:** HIGH — new C++ module, CUDA backend integration, LRU eviction logic, DMA transfer pipeline. Upstream design is still evolving (7 open PRs).

### 2c. Phase 3: Qwen4 model support (ALREADY DONE)

Our fork already has Qwen4 support. No porting needed.

### 2d. Phase 4: MTP depth (ALREADY DONE)

Our fork already has MTP support. The recommended n_max 2 is already the default.

---

## 3. What's NOT worth porting

### 3a. Qwen4 arch port (ALREADY DONE)

Our fork already has Qwen4 support. No porting needed.

### 3b. Unsloth Desktop app

Not relevant to VITRIOL's headless TUI architecture.

### 3c. 30% decode speedup without MoE cache

The 30% IS the MoE cache. No separate "30% engine improvement" exists for dense models.

---

## 4. Recommendations (ordered by value/effort)

### 4a. Phase 1: `--ple` flag (2-4 hours, LOW risk)

**Value:** HIGH — free quality upgrade for long-context work (Q8_0 engram: -6% mean KLD, +3.3 GB on SSD).

**Effort:** 2-4 hours.

**Risk:** LOW — PLE tensors are model-level, no graph changes needed.

**Action:** Port `--ple` flag from upstream PR #33626.

### 4b. Phase 2: `llama_moe_cache` (2-4 weeks, HIGH risk)

**Value:** HIGH — 2× decode improvement for MoE models where experts don't fit in VRAM.

**Effort:** 2-4 weeks.

**Risk:** HIGH — new C++ module, CUDA backend integration, LRU eviction logic, DMA transfer pipeline. Upstream design is still evolving.

**Action:** Wait for upstream to stabilize the MoE cache design before porting. Monitor PRs #32076, #33248, #33698, #33283, #33130, #33612, #33473.

### 4c. Phase 3: Run Qwen4 via mainline llama.cpp (ZERO engine change)

**Value:** MEDIUM — new model profile, zero engine change.

**Effort:** Zero (just a new profile).

**Risk:** LOW — no engine changes.

**Action:** Build mainline llama.cpp (≥ PR #33626, merged 2026-12-03). Download `unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL`. Add to `vitriol config` profiles.

---

## 5. Invariants (Phase 1 port)

Numbered properties the port must preserve, each pinned by a named test in
`engine/tests/test-shard-loader.cpp` unless stated otherwise.

- **I1 — Single-file parity.** With no `--shard`, a one-file model loads exactly
  as before: every tensor registered, `n_tensors` unchanged, no extra files
  opened. *Pinned by* `test_single_file_unchanged`.
- **I2 — Numbered-backbone parity.** A numbered multi-GGUF model still
  auto-discovers its splits from the first file's name and resolves each tensor
  to the correct source file index. *Pinned by*
  `test_numbered_backbone_autodiscovery`.
- **I3 — Extra shards only add.** A non-PLE extra shard contributes its tensors
  to the model index without disturbing the backbone's tensors. *Pinned by*
  `test_extra_shard_adds_tensor`.
- **I4 — PLE override wins.** A PLE-only extra shard replaces
  `per_layer_token_embd.weight` at the shard's precision (type and size), and the
  model's own table is dropped from the accounting. *Pinned by*
  `test_ple_shard_overrides_table`.
- **I5 — Duplicates are still fatal.** A duplicate tensor in a shard that is not
  a PLE table remains a hard error (no silent last-writer-wins). *Pinned by*
  `test_duplicate_tensor_rejected`.
- **I6 — Missing PLE split tolerated, nothing else.** A backbone split that held
  only the PLE table may be absent; skipping it is allowed only when exactly one
  split is skipped and the tensor count reconciles. Any other missing split is
  still an error. *Pinned by* `test_ple_split_can_be_absent`.
- **I7 — Flag alias + parsing.** `--ple` and `--shard` are interchangeable; CSV
  and repeated forms append in order; repeated paths collapse; the main model
  stays the first path. *Pinned by* the `parse_shards` block in
  `engine/tests/test-arg-parser.cpp`.
- **I8 — Export filter is exact.** `GGUFWriter(tensor_filter=...)` drops exactly
  the filtered tensor and leaves the remaining tensors' payloads and offsets
  intact. *Pinned by* `engine/gguf-py/tests/test_gguf_writer.py`.
- **I9 — Provenance.** Every ported upstream patch is recorded in
  `docs/ENGINE_PROVENANCE.md` with its PR number; the engine sync policy stays
  FROZEN (no routine upstream merges).

## 6. Sources

- Upstream PR #33626 (Qwen4 model): https://github.com/ggml-org/llama.cpp/pull/33626 (merged 2026-12-03)
- Upstream MoE cache PRs: #32076, #33248, #33698, #33283, #33130, #33612, #33473 (all open as of 2026-12-05)
- Our fork Qwen4 support: `src/models/qwen4exp.cpp`, `src/llama-arch.cpp:47`, `src/llama-arch.h:48`
- Our fork PLE tensors: `src/llama-arch.cpp:592-597`, `src/models/qwen4exp.cpp:241-246`
- Our fork lazy mode: `common/arg.cpp:2740-2748`
- Our fork tensor override: `common/arg.cpp:2784`
- Our fork static CPU MoE: `common/arg.cpp:2790-2803`
- Prior research: `.opencode/plans/unsloth-qwen4-research-2026-12-05.md`

---

## 7. Verification (executed 2026-12-05)

| Gate | Command | Result |
|---|---|---|
| Engine builds | `cmake --build build -j 8` (all targets, CUDA on) | clean |
| Loader contract | `build/bin/test-shard-loader` | 6/6 cases pass |
| Arg parsing | `build/bin/test-arg-parser` | pass (incl. `parse_shards`) |
| Regression subset | `ctest -R "arg-parser\|shard-loader\|test-gguf$\|test-chat\|test-grammar-integration\|test-sampling\|test-model-load-cancel"` | 10/10 pass |
| Converter writer | `python -m pytest gguf-py/tests` in a scratch venv | 9/9 pass (incl. `test_gguf_writer`) |
| Converter CLI | `python -m py_compile convert_hf_to_gguf.py conversion/base.py gguf-py/gguf/gguf_writer.py` | clean (`torch` absent on this host, so no CLI run) |
| Flag present | `vitriol-server --help \| grep -- --shard` | `--ple, --shard FNAME,...` |
| Launcher wiring | sandboxed `HOME=.../sandbox vitriol config init / set model.shard / serve --dry-run` | key rendered, persisted, `shard=...` in `VITRIOL-FINGERPRINT` |
| Real-model plumbing | `vitriol-server -m gemma-3-1b-... --shard <synthetic PLE gguf>` | shard merged (341 registered vs 340 created) then correctly rejected: gemma-3 has no PLE table, which is the documented constraint |
| PLE table is real | `src/models/qwen4exp.cpp:1185` | `ggml_get_rows(ctx0, model.per_layer_tok_embd, rows)` — the table drives the engram lookup, so swapping precision is functional, not cosmetic |

## 8. Known landmines (read before using Qwen4)

- Upstream bug #33673 (open): CUDA illegal memory access with `--spec-type
  draft-mtp` at depth >= 2 on Qwen4-35B-A3B (`qwen4exp`), MTP replay path.
  Keep `--spec-draft-n-max 1` (or 2 with the 2026-11-11 caveat) until fixed.
- Extra shards are not free-form: the model must create every tensor the loader
  registers (see `engine/docs/models.md`). A shard carrying an unknown tensor
  fails with `done_getting_tensors: wrong number of tensors`.
- No Qwen4/engram GGUF exists on this host, so the PLE-override path is verified
  at loader level (fixture GGUFs) plus a real-model plumbing check, not against
  a genuine Qwen4 table.
