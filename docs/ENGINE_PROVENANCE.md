# Engine provenance

The VITRIOL inference engine is a deeply modified fork of
[ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp), absorbed into
this monorepo on 2026-10-23. This file records exactly what was absorbed,
from where, and under what sync policy.

## Import record

| Field | Value |
|---|---|
| Import date | 2026-10-23 |
| Source commit | `30b128504ebb4ad1a4d9c8aa63d602cf84f07deb` (fork branch `stack-pull`, tag `engine-import-2026-10-23`) |
| Source tree hash | `058c67dc9245a540d91981d7db7fdd2d620672f4` (verified identical to `engine/` at import) |
| Upstream base | ggml-org/llama.cpp `master`, ported through 2026-09 (see fork merge history) |
| Fork divergence | ~1,801 commits ahead of the fork's upstream tracking point |
| Fork archive | `~/Backups/vitriol-engine-2026-10-23.bundle` (all refs) + `github.com/Randozart/llama.cpp` (frozen) |

## Upstream sync policy: FROZEN

As of 2026-10-23 the engine no longer tracks ggml-org/llama.cpp.

- No routine upstream merges. `upstream` merges are not planned; the fork
  repo is archived read-only.
- Security fixes and model-support fixes needed for VITRIOL operation are
  **ported manually** as individual patches, reviewed and committed to
  `engine/` with a `PROVENANCE:` note naming the upstream PR/commit.
- Model-support additions (new arch strings, new quant types) follow the
  same path.
- If a full resync is ever wanted, the fork's merge history (bundle +
  `Randozart/llama.cpp`) is the starting point; a fresh subtree graft from
  upstream would be a new, explicitly planned migration.

## What VITRIOL changes in the engine (top level)

- Sparse KV eviction with attention-probe scoring (`lull-kv`): vitriol-kv-probe,
  `evict_sparse`, eager floor, `llamacpp:kv_ejected_total` metric.
- KV residency tiers: RAM prompt cache (touch-LRU, hit-tracked,
  `VITRIOL_CACHE_KEEP`), Optane disk mirror, slot save/restore, warm resume.
- TurboQuant KV (`tq3_0`/`tq3_1s`/`tq3_4s`) + per-GPU KV quant overrides.
- MTP speculative decode fixes (qwen35_mtp arch, adaptive draft-K, verify
  histograms), EAGLE3/ngram draft paths.
- Context checkpoint ring (`--ctx-checkpoints`), checkpoint-every-N prefill.
- Server: latency observability (TTFT/ITL/queue/LCP histograms, CUDA-graph
  counters), grammar parse cache, X-Session-Id sticky routing, deferred-queue
  slot affinity, fair-share prefill, `/cache`, `/kv-policy`, `/ctx/resize`.
- CUDA: vitriol copy-engine probes, streaming mode (`VITRIOL_MODE`,
  research-only remap behind `VITRIOL_REMAP`), GDN perf counters.
- Server binary ships as `vitriol-server` (CMake target stays `llama-server`).

Per-change rationale lives in `.opencode/plans/` and per-file
`PROVENANCE:` headers.

## Ported upstream patches (manual, post-freeze)

| Date | Upstream | What | Local files |
|---|---|---|---|
| 2026-12-05 | PR #31185 `feat: external PLE file loading` | `--shard` / `--ple` extra GGUF shards; PLE-only shard overrides `per_layer_token_embd.weight`; a backbone split holding only that tensor may be absent; `convert_hf_to_gguf.py --ple-only / --no-ple` + `GGUFWriter(tensor_filter=)` | `common/arg.cpp`, `common/common.{h,cpp}`, `common/fit.{h,cpp}`, `common/speculative.cpp`, `src/llama-model-loader.cpp`, `tools/fit-params`, `tools/llama-bench`, `tools/server/server-models.cpp`, `conversion/base.py`, `convert_hf_to_gguf.py`, `gguf-py/gguf/gguf_writer.py`, `docs/models.md` |
| 2026-12-23 | Kintsugi-Inkling-2-Mini v1.0.2 engine-src `de9d7a669` (MIT; adapted from Unsloth llama.cpp mix `b12588-mix-c0c3de8`, MIT, carrying upstream llama.cpp #32217 Inkling 2) | `GGML_OP_ESCHA_MOE` / `ggml_escha_moe` (per-expert 2-D `rin`/`rout`, routed `x [IC, n_x, n_tokens]`, `ids [n_ids, n_tokens]`), CUDA + CPU dispatch, CPU extra-buffer `supports_op` all-source scan, suffix-aware loader probe/op selection, Inkling 2 Escha MoE FFN and Unsloth loop layout (`num_loops` / `loop.core_*`, `loop_res_query` / `loop_kv_res_query`, physical-layer aliasing via `loop_layer`/`loop_visit`) | `ggml/include/ggml.h`, `ggml/src/ggml.c`, `ggml/src/ggml-cuda/ggml-cuda.cu`, `ggml/src/ggml-cpu/{ggml-cpu.c,ggml-cpu.cpp,ops.cpp,ops.h}`, `src/llama-arch.{cpp,h}`, `src/llama-hparams.{cpp,h}`, `src/llama-model-loader.cpp`, `src/llama-model.h`, `src/models/{inkling2.cpp,models.h}` |
| 2026-12-23 | Kintsugi-Inkling-2-Mini v1.0.2 engine-src `de9d7a669` (MIT; `common/chat.cpp` Inkling 2 stray-call postprocessor ports TensorFold `inkling_reply.zig`, Apache-2.0, Copyright 2026 TensorFold contributors) | Inkling 2 chat/tokenizer contract: `<|content_model_end_sampling|>` EOG entry (`src/llama-vocab.cpp`), Inkling 2 specialized PEG parser (`common_chat_params_init_inkling`), `common_chat_templates_effort_is_thinking_switch`, preserved tokens/delimiters/reasoning-effort switch, server reasoning-effort handling and `inkling_stray_calls` plumbing | `common/chat.cpp`, `common/chat.h`, `tools/server/server-common.cpp`, `tools/server/server-schema.cpp`, `src/llama-vocab.cpp` |
| 2026-12-23 | Kintsugi-Inkling-2-Mini v1.0.2 engine-src `de9d7a669` (MIT; Escha GEMV arithmetic from exllamav3, MIT, Copyright (c) 2025 Turboderp) | Routed Escha MoE prefill path (`escha_moe_prefill_kernel`, one expert block, 32/64 rows, tensor-core MMA) and routed GEMV path (`ggml_cuda_escha_moe_gemv`, 8-row chunks), dispatch from `ggml_cuda_op_escha_moe` before the fallback block kernels; `GGML_ESCHA_MOE_PREFILL`/`GGML_ESCHA_MOE_GEMV` switches | `ggml/src/ggml-cuda/escha-moe-prefill.{cu,cuh}`, `ggml/src/ggml-cuda/escha-gemv.{cu,cuh}`, `ggml/src/ggml-cuda/escha-moe.cu` |
| 2026-12-23 | Kintsugi-Inkling-2-Mini v1.0.2 engine-src `de9d7a669` (MIT; adapted from Unsloth llama.cpp mix `b12588-mix-c0c3de8`, MIT | Inkling 2 fused ops on CUDA: `GGML_OP_L2_CLIP`, `GGML_OP_INKLING_CONV`, `GGML_OP_INKLING_MIX`, `GGML_OP_INKLING_LOOP_GATE`, and `GGML_GLU_OP_SITU`/`ggml_situ_split`; `inkling2.cpp` graph uses fused paths with `LLAMA_INKLING_FUSED` mask (default 15) and `LLAMA_SITU_UNFUSED` A/B fallback | `ggml/include/ggml.h`, `ggml/src/ggml.c`, `ggml/src/ggml-cuda/{l2clip,inkling-conv,inkling-mix,inkling-loop-gate}.{cu,cuh}`, `ggml/src/ggml-cuda/{unary.cu,unary.cuh,ggml-cuda.cu}`, `src/models/inkling2.cpp` |
| 2026-12-23 | Kintsugi-Inkling-2-Mini v1.0.2 engine-src `de9d7a669` (MIT; adapted from Unsloth llama.cpp mix `b12588-mix-c0c3de8`, MIT) | Banded relative-position flash attention (`GGML_OP_FLASH_ATTN_EXT_BANDED`, builders/setters, CUDA prefill/decode kernels `fattn-banded*`, quant tile helper additions in `fattn-mma-f16.cuh`), KV contiguous-position helper `get_n_kv_pos_contiguous`, and `inkling2.cpp` global-attention banded path for ubatches >32; VITRIOL direct-host tier reads keep the in-place VA (tier staging hooks return no-op/nullptr). | `ggml/include/ggml.h`, `ggml/src/ggml.c`, `ggml/src/ggml-cuda/{fattn-banded.cu,fattn-banded.cuh,fattn-banded-dec.cu,fattn-banded-dec.cuh,fattn-mma-f16.cuh,ggml-cuda.cu}`, `src/llama-graph.{cpp,h}`, `src/llama-kv-cache.{cpp,h}`, `src/models/inkling2.cpp` |

Rationale for porting: Qwen4/engram models ship the 20B per-layer embedding
table (the "engram") as a separate GGUF at a different precision, so the
backbone and the table can be quantised independently and the table shared
across quants. Without this the fork cannot load the Unsloth PLE-split layout
at all. Tests: `tests/test-shard-loader.cpp` (4 cases),
`tests/test-arg-parser.cpp` (shard parsing), `gguf-py/tests/test_gguf_writer.py`.

Rationale for porting (Inkling 2): the Kintsugi-Inkling-2-Mini GGUF stores every routed
expert projection in the Escha trellis code with per-expert 2-D rotations, and arranges the
layers in Unsloth's loop layout (`block_count` counts logical visits: 48 visits over 24
physical blocks). Same codec family as the existing qwen35 dense Escha path. The source is
the MIT-licensed reference engine published alongside the model
(github.com/professorpalmer/Kintsugi-Inkling-2-Mini, release v1.0.2). Existing paths are
preserved: the dense `ESCHA_MUL_MAT` op and the upstream `inkling2_loop` layout (IQ4_NL) are
untouched. Tests/gates: `tests/test-escha-mul-mat.cpp` (dense) and the runtime gates in
`.opencode/plans/2026-12-23-1130-inkling2-escha-port-verification.md`.

Rationale for the Inkling 2 chat/tokenizer port: the GGUF's embedded Jinja template uses
the Inkling 2 message blocks (`<|message_model|>`, `<|content_thinking|>`, `<|content_text|>`,
`<|end_message|>`) and selects thinking effort through `reasoning_effort` rather than an
`enable_thinking` switch. Without the specialized PEG parser and the
`<|content_model_end_sampling|>` EOG entry, the server leaked `<|end_message|>` into content
and logged `special_eos_id is not in special_eog_ids`. The parser is ported from
`kintsugi-engine de9d7a669` (MIT), including the `inkling_stray` postprocessor (TensorFold,
Apache-2.0, attribution retained in `common/chat.cpp`). Verified by the chat/tool/stream gates in
`.opencode/plans/2026-12-23-1426-inkling2-200k-tiered-kv-plan.md` and `test-chat`/`test-chat-*`.

Rationale for the Escha MoE fast paths: the reference engine's newer routed experts path
routes batches through the prefill kernel (>=128 tokens) or routed GEMV (all batch sizes,
8-row MMA chunks) and only falls back to the block kernels otherwise. Our initial port
carried only the older fallback kernels, so Inkling prefill was ~10-11 tok/s. Ported from
the same reference `de9d7a669` (MIT; exllamav3 GEMV kernels MIT, Turboderp attribution
retained in `escha-gemv.cu`). Same-bits-per-row contract pinned by the reference
`test-escha-moe --invariant` design; local gate: `ctest -R escha`, fixed-prompt parity
between old fallback (env-disabled) and new paths, plus GPU1 benchmark.

Rationale for the fused Inkling ops and banded attention: the reference engine's Inkling
module fuses clip/conv/mix/loop-gate and SITU into single kernels (1 kernel per MoE call
instead of 9-11), and replaces the dense per-head relative-position bias at prefill with
banded attention kernels that build/apply the band bias without the n_kv×n_tokens×heads
tensor. Ported from `de9d7a669` (MIT; Unsloth mix MIT). Our fork's tiered KV maps host
pages directly into the CUDA VA, so the reference copy-engine staging hooks are stubbed
and the banded kernels read the VA in place. Verified by fixed-prompt SHA parity across
`ubatch` 32/128/256/512 (204,800 context, q4_0 KV, GPU1) and existing ctest gates.