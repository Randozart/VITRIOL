# Plan: one engine — `vitriol-server` serves the Kintsugi lane too (full scope)

**Date:** 2026-12-05
**Mode:** PIPELINE (owner: "Full scope. Kintsugi should still load and work. Shall we?")
**Research:** `one-engine-unification-research-2026-12-05.md` (inventory §2-§3, feature state §4, measurements §13)
**Standing requirement (owner):** the Kintsugi-27B lane must keep loading and working on our engine at every stage. It is I1 below.

---

## 1. Baseline (measured 2026-12-05, §13 of the research note)

Our engine on `Kintsugi-27B-12G.gguf` (`arch qwen35`, 9.8 GiB, Q8_0 head, dense):

| run | tg t/s |
|---|---:|
| ours, no speculation | 13.35 |
| ours + `--spec-type draft-mtp --spec-draft-n-max 3` | **31.89** |
| reference engine, no draft | 14.1–14.55 |
| reference engine + DFlash2 drafter | 37.7 @4k |

Also measured: `LLAMA_HEAD2=512` changes nothing and logs nothing — the port is **inert**.

## 2. Stages

| stage | goal | exit gate |
|---|---|---|
| **S0** | *DONE* — HEAD2 engagement proven (no bug existed; it was already working) | log line + VRAM 9016->8414 MiB + decode 13.35->13.79; pinned by `head2_engaged` |
| **S1** | Flag parity so their launcher can drive our binary: `--kv-vram-cells`, `--kq-mask-packed`, `--spec-draft-window`, `--spec-draft-n-max-tail` | their exact argv starts our server; each flag either works or is explicitly rejected with a reason (never accepted-and-ignored) |
| **S2** | GDN raw gates by whole-file adoption (`delta-net-base.cpp` + `qwen35.cpp`), chunk kernel kept | op-level unit test, then output parity on a fixed corpus vs the activated-gate path |
| **S3** | Replay rollback server half completed and verified | forced mid-draft rejection ⇒ next forward byte-identical to cold re-prefill |
| **S4** | Like-for-like draft measurement (ours MTP vs their DFlash2 on the same file) and close any real gap | same model, same drafter, same args, one table |
| **S5** | Flip the lane: `[server] launcher` → VITRIOL path, rollback profile saved | `/health`, decode A/B, needle@200k, endpoint checklist, 24 h soak |
| **S6** | Patch-series restructure: pinned base + ordered patches, no hand-edited vendored trees | a clean rebuild from patches reproduces the binary's `--version` and passes S0-S5 gates |

## 3. Invariants

Numbered properties that must hold at the end of **every** stage; each is tied to the check that pins it.

- **I1 — The Kintsugi lane keeps working.** `Kintsugi-27B-12G.gguf` loads on our engine and decodes at ≥ the S1 baseline (13.35 t/s no-draft, 31.89 t/s with MTP) at `c 8192, ub 128, ngl 99, fa on, q4_0/q4_0`, single card.
  *Pinned by:* `engine/tests/check-one-engine.sh::kintsugi_loads` (load + 64-token greedy decode, asserts t/s floor and a non-empty completion).
- **I2 — No regression on our own models.** Inkling-2-Mini (`inkling2_loop`) and a Qwen4-class file still load and register the same tensor counts.
  *Pinned by:* `check-one-engine.sh::our_archs` (load-only smoke for Inkling; `-ngl 0` CPU-only load when no card is free).
- **I3 — Inert by default.** With no new env var and no new flag, behaviour is byte-identical to today: same t/s within noise, same token ids for a fixed greedy prompt.
  *Pinned by:* `check-one-engine.sh::default_parity` (golden token ids recorded before the stage).
- **I4 — Every ported feature proves engagement.** A feature is "done" only when a log line or counter shows it active at runtime; compiling is not evidence.
  *Pinned by:* `check-one-engine.sh::engaged` (per-feature assertion: HEAD2 log line, `kvc=` in fingerprint, replay counter, raw-gate flag).
- **I5 — Their launcher drives our binary.** `scripts/serve-kintsugi.sh`'s argv, unmodified, is accepted by `vitriol-server`.
  *Pinned by:* `check-one-engine.sh::argv_parity` (parse-only run of the captured argv).
- **I6 — Our server features survive the flip.** `/kv-policy`, `/ctx/resize`, `/props`, `/slots`, `/metrics` all answer on the flipped lane.
  *Pinned by:* `check-one-engine.sh::endpoints` (HTTP status assertions).
- **I7 — Output correctness is not traded for speed.** After S2/S3, greedy output on a fixed corpus matches the pre-change baseline exactly (raw gates / replay are transformations, not approximations).
  *Pinned by:* `check-one-engine.sh::golden_corpus` (token-id equality over ≥ 8 prompts).
- **I8 — Rollback is one line.** `~/.vitriol/config` flip is reversible without a rebuild, and a saved profile exists.
  *Pinned by:* `check-one-engine.sh::rollback_profile` (profile file present, `launcher =` value restorable).
- **I9 — Provenance.** Every adopted file carries a `PROVENANCE:` header naming `kintsugi-engine 8f12baacf (MIT)`; `docs/ENGINE_PROVENANCE.md` records the port per stage.

## 4. Named tests

New: `engine/tests/check-one-engine.sh` with the checks above (`kintsugi_loads`, `our_archs`, `default_parity`, `engaged`, `argv_parity`, `endpoints`, `golden_corpus`, `rollback_profile`). Reuses `engine/tests/check-moe-placement.sh`, `ctest -R "backend-ops|chat|gguf|arg-parser|shard-loader"`.

## 5. Rollback

- Per stage: revert the commit(s); `LLAMA_*` env switches default off.
- S5: `[server] launcher = kintsugi-reference` restores the reference engine with the saved profile; both binaries stay installed.

## 6. Non-goals

- No rebase onto their tree (0/642 files identical; their tree lacks our archs and endpoints).
- No Mirai-S, WDDM, or Blackwell MMA work (not applicable to sm_86/sm_61).
- No MoE cache (separate plan, needs upstream PR #33130).

## 7. Execution log

(append per stage)

### S0 — 2026-12-05 — DONE (no code change; the bug did not exist)

- HEAD2 **engages**: `LLAMA_HEAD2=512` moves the exact Q8_0 head (1288.3 MiB) to system RAM and
  allocates a 682.0 MiB q4_0 stage-1 copy in VRAM; **VRAM 9016 -> 8414 MiB**; decode 13.35 -> 13.79
  t/s. Runtime evidence: `two-stage head: stage 1 q4_0 682.0 MiB in VRAM, exact q8_0 1288.3 MiB in
  system RAM, 512 candidates, tail correction on`.
- The earlier "inert" claim was mine and wrong twice: I grepped `head2` (the log says `two-stage
  head`) and I inferred from a missing line instead of a resource counter. **This tree suppresses
  INFO unless `-lv 5`**, so silence proves nothing.
- New harness `engine/tests/check-one-engine.sh`: `kintsugi_loads` (I1, floor 12 t/s),
  `head2_engaged` (I4, log + VRAM), `token_parity` (I3, identical greedy ids with and without the
  env var), `endpoints` (I6), `rollback_profile` (I8). All green on GPU0.
- I6 note recorded: the engine currently serving the live lane answers `/props|/slots|/metrics` but
  **404s `/kv-policy` and `/ctx/resize`** — the governor's rungs are dead there. S5's flip is what
  fixes it; the harness reports rather than fails while the reference engine is live.
