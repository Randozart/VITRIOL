# RS replay port — research (2026-12-06)

The one-engine S5 flip failed four times, the last with the reference's exact profile 62 MiB short.
The previous session attributed it to "the rs cache is sized from the window", on the strength of
`n_rows = mem_size * (1 + n_rs_seq)` in `engine/src/llama-memory-recurrent.cpp:156`. **That diagnosis was
wrong.** This document records what was actually measured, the prior-art diff that explains it, and the
scope of the port that closes the gap.

## 1. Measurements (this host, our binary, CPU so no card is involved)

`engine/build/bin/vitriol-server -m Kintsugi-27B-12G.gguf -ngl 0 -c 2048 -lv 5 --spec-type draft-mtp
--spec-draft-n-max 3`, log line `llama_memory_recurrent: size = ...`:

| cells (`n_seq_max`) | n_rs_seq | R (f32) | S (f32) | total |
|---|---|---|---|---|
| 4 | 3 | 90.00 MiB | 2304.00 MiB | 2394.00 MiB |
| 1 (`-np 1`) | 3 | 22.50 MiB | 576.00 MiB | **598.50 MiB** |
| 1 (`-np 1`), replay | 3 | 22.50 MiB | 144.00 MiB | **171.05 MiB** |

Two facts follow, both of which contradict the older note:

1. **The recurrent state is not a function of the context window.** `mem_size` is
   `std::max(1, cparams.n_seq_max)` (`engine/src/llama-model.cpp:3022`), so the cache is O(slots), not
   O(ctx). The 598.50 MiB is constant from c=2k to c=229k.
2. **It is a function of the rollback depth.** `n_rows = mem_size*(1+n_rs_seq)` and
   `cparams.n_rs_seq = spec.n_max` (`engine/common/common.cpp:1800`, `common.h:408-415`), so MTP n=3 makes
   the S plane 4× the live size. 598.50 MiB is exactly the allocation that failed in attempt 3
   (`/scratch/flip-failure-3.log:11-13`: `allocating 598.50 MiB ... failed to allocate buffer for rs cache`).

Enabling replay collapses S to one plane: **−427.45 MiB, seven times the 62 MiB gap.**

## 2. Why the reference fits: `LLAMA_RS_REPLAY=1`

`scripts/serve-kintsugi.sh:45-47` — the `kintsugi-reference` profile exports
`LLAMA_RS_REPLAY=1 LLAMA_HEAD2_TYPE=q4_0` and launches `--kv-vram-cells 112640`. Their engine runs the
replay path; ours gates it behind a stage flag that was never cleared
(`engine/src/llama-memory-recurrent.cpp:96-107`: `rs_replay_op_ready` reads `VITRIOL_RS_REPLAY_OP`, else
`replay_decided = false`). With `VITRIOL_RS_REPLAY_OP=1` our sizes match theirs.

## 3. Prior-art diff — most of the port is already in our tree

| piece | ours | theirs | status |
|---|---|---|---|
| `ggml.h` decl `ggml_gated_delta_net_replay` | yes | yes | **done** |
| `ggml.c` constructor | `engine/ggml/src/ggml.c:6375` | `:6539` | **done** |
| CUDA kernel `gated_delta_net.cu` | — | — | **byte-identical** (0 differing lines) |
| graph wiring `delta-net-base.cpp` | `:567` | `:571` | **done** (s_pinfo branch, both copies) |
| graph input `s_pinfo` create/fill | `llama-graph.cpp:369,3769` | `:400,3735` | **done** |
| rollback bookkeeping `rs_idx`/`set_rs_idx` | `:283-285,492-503` | `:224-226,433-444` | **done** |
| replay sizing (S one plane + pending rows) | `:156-172` | `:127-140` | **done** |
| VRAM/host tier `VITRIOL_RS_VRAM_FRACTION` | `:124-155` | (their equivalent) | ours, extra |
| **state serialization of the pending plane** | `s_trans = 0` hardcoded, `:1048` | `s_trans = 2`, `:935-1010` | **MISSING** |
| **pending masks in state io (`cell_masks`)** | absent | `:799,845,882` | **MISSING** |
| **GPU-only + raw-gate precondition** | absent (aborts later) | `:87-92` | **MISSING** |
| CPU fallback for the op | none | none | n/a — CUDA only by design |

Measured bug from the missing precondition: `LLAMA_RS_REPLAY=1 VITRIOL_RS_REPLAY_OP=1 -ngl 0` aborts at
`delta-net-base.cpp:560: GGML_ASSERT(raw && "replay rollback needs the fused GDN op with raw gates")`.
The reference refuses replay up front instead (`llama-memory-recurrent.cpp:87`: every recurrent layer must
sit on a GPU). Ours must do the same — refuse, warn, and fall back to the snapshot path.

State format: ours writes/reads only `s_trans` 0 (`:1048, :1259`); theirs defines `0: plain S`,
`2: replay S + pending inputs (replay engines only)` and refuses a mismatch in both directions
(`:1151-1152`). Because the lane saves slots (`slot_save_path = ~/.vitriol/checkpoints-kintsugi-reference`),
enabling replay without this is silent checkpoint corruption — mandatory, not optional.

## 4. Ready-made acceptance tests

`~/kintsugi/engine-src/kintsugi-engine-8f12baacf/examples/rs-rollback/` — `rs-rollback.cpp` (193 lines:
decode, draft, roll back, replay, compare token-for-token against a no-rollback run) and
`rs-rollback-multi.cpp` (249 lines, multi-sequence). Porting these gives the rollback proof for free.

## 5. What this port is worth beyond the lane

`n_rs_seq` is set from the speculative depth for MTP/Eagle3/DFlash/DSpark, so the 1+n multiplier applies to
every speculative profile on this host — including the blessed daily driver
(`qwen38-buffedmod-262k-cache8-mtp2`, n_rs_seq=2 → S at 3× live). Replay returns all of them to 1×.

Open question worth measuring, not asserting: replay runs the pending tokens through the per-token GDN
kernel, the same kernel the no-spec path uses. Today's greedy divergence is 7/8 on qwen35 (S3 option A)
because rollback restores a snapshot taken by the chunked kernel. Replay may reduce that drift. Treat as a
hypothesis with a measurement, not a promise.

## 6. Costs and risks

- Rollback cost becomes O(P) per-token GDN work on the rejecting step instead of a memory copy. Rollbacks
  happen only on rejection, so decode speed should be neutral; must be measured, not assumed.
- Everything is CUDA + raw gates; a CPU/partial-offload config must refuse (and today it aborts).
- The pending plane is per-cell data that must survive `seq_rm`, slot save and slot restore.

## Invariants (to be pinned by the plan)

- **I1 parity** — replay off ⇒ identical sizes, state bytes and greedy output to today.
- **I2 memory** — at `n_seq_max=1, n_rs_seq=3`: RS 598.50 → 171.05 MiB (±5 MiB).
- **I3 round-trip** — state saved with a non-zero rejected count, restored, continues identically.
- **I4 refusal** — non-GPU / non-raw-gate config falls back to the snapshot path with a warning; never aborts.
- **I5 no silent mismatch** — a plain state read by a replay engine, or vice versa, is rejected with an error.
- **I6 lane floor** — kintsugi still loads and decodes ≥ 12 t/s.
- **I7 exactness** — golden corpus not worse than 7/8.
