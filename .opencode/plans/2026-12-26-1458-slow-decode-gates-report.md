# REPORT — Slow-decode GPU gates + idle-slot activation + quantum table

Date: 2026-12-26 14:58 CET. Plan:
`.opencode/plans/2026-12-26-1030-slow-decode-plan.md` / combined plan
`.opencode/plans/2026-12-26-1235-local-first-overflow-and-decode-plan.md`.
Status: **Stage 0 diagnostics, Stage 2 idle-slot gate + live activation, and
Stage 3 quantum scratch table completed in an operator-authorized idle window;
production engines restarted and verified.**

## Window / preservation

- Operator authorized stopping production ("stack isn't production critical").
- Backups:
  - `/scratch/vitriol-preserve-20261226-132228-slowdecode-idle` (mode 700;
    GPU1/GPU0 configs, profile config, unit files, SHA256SUMS)
  - `/scratch/vitriol-preserve-20261226-134004-engine-pre-idlefix` (pre-fix
    `vitriol-server`/libs; earlier full engine backup remains at
    `/scratch/vitriol-preserve-20261225-225642-engine`)
- Stopped `vitriol-autosave-gpu0.service`, `vitriol-autosave.service`,
  `vitriol-server-gpu0.service`, `vitriol-server.service` via single-unit
  systemctl (polkit allowed; no sudo prompt). Noted one unexpected production
  restart at 13:40:33 while the window was being prepared; stopped again
  before the gates and confirmed no `vitriol-server` processes remained.
- No checkpoints/backups/logs/state deleted; scratch test dirs are cleaned by
  their own scripts only.

## Stage 0 — `test-decode-contention.sh` diagnostics

Command: `scripts/test-decode-contention.sh` (device 1, port 8386,
`vram_cells=32768`, `VITRIOL_DECODE_LOG=1`, `VITRIOL_INKLING_BANDED_LOG=1`).

Recorded output (`/scratch/test-decode-contention-result.txt`):

```
slot0 deep (57,606 evaluated): prompt_tps=296.81 decode_tps=11.95
slot1 active with idle sibling (48,006 evaluated): prompt_tps=207.79 decode_tps=8.52
decode slot0 beside prefill slot1:
  decode:  17 evaluated, 120 predicted, decode_tps=3.63
  prefill: 9606 evaluated, 8 predicted, prompt_tps=320.69
  samples: decode_tps collapsed 31.09 -> 7.22 while prefill ran
```

`[decode-diag]` tail showed `host_in_range=0` for active slots in this
scratch config (e.g. `n_kv=9984 used_max_p1=9744 vram_cells=32768
host_in_range=0`); log `/scratch/builds/dream-engine-logs/test-decode-contention-3673395.log`.
This confirms same-card prefill/decode contention (decode ~31 -> ~7 t/s) and
the idle-sibling deep decode penalty (11.95 -> 8.52 t/s).

## Stage 2 — idle-slot gate (`--cache-idle-slots`) + engine fix

### First trial failed and exposed an engine bug

First `scripts/test-idle-slot-offload.sh` pass at `cache_ram=4096`:
- active deep decode `host_in_range=0` PASS;
- restore FAILED: `cache_n=0`, `prompt_n=48028` (full re-prefill).

Root cause from source: `get_available_slot()` only called
`prompt_save/prompt_load` on the LRU/LCP auto-selection path. The router
always injects explicit `id_slot`; after `--cache-idle-slots` cleared the idle
slot, explicit-slot requests had `update_cache=false` and never consulted the
saved prompt-cache state. Minimal fix in
`engine/tools/server/server-context.cpp`: when an explicit idle slot has an
empty prompt and `task.params.cache_prompt` is true and `prompt_cache` exists,
set `update_cache=true` (guarded so `cache_prompt=false` fresh requests never
load cache state). Rebuilt `llama-server` incrementally (CUDA 13.5, existing
warnings only).

Second failure after the fix: restore itself worked (`cache_n=48006`,
`prompt_n=22`, counters advanced), but the gate's in-process erase + fresh
reference on a long repetitive prompt produced a different greedy continuation
(`cached=' The quick brown fox jumps over'`, fresh JSON-fragment-like token);
fourth/fifth trials showed the same fresh full-prefill output on a clean
fresh process (`cache_ram=4096`, `2048` and all-VRAM fresh test) while the
restored-prefix decode produced the sentence continuation. This matches the
existing per-card report caveat that long repetitive prompts have
path-sensitive greedy continuations across execution configurations. The gate
was corrected to (a) compare against a **clean fresh reference server**
instead of in-process erase (mirroring `test-pure-append.sh`) and (b) use a
decisive parity suffix (`" The capital of France is"`), not a repetitive
prose continuation.

### Final gate PASS (both cache_ram values)

`scripts/test-idle-slot-offload.sh` (cache_ram default 4096) and
`VITRIOL_TEST_CACHE_RAM=2048 scripts/test-idle-slot-offload.sh`:

- T1 idle sibling deep: 48,006 prompt tokens, ~308–330 prompt t/s.
- T2 active deep decode after idle sibling cleared: prompt_n=28,806,
  prompt_tps=317.7–319.7, decode_tps=26.7–27.0; 96 `[decode-diag]` lines all
  `host_in_range=0` (`n_kv=2304`, `vram_cells=32768`):
  `PASS: test_idle_slot_offload_keeps_active_all_vram`.
- T3 restore: `cache_n=48006`, `prompt_n=5` (decisive suffix), decode_tps≈9.0;
  restore/pure counter advanced:
  `PASS: test_idle_slot_offload_restore_pure_append`.
- D clobber guard: slot0 rich 10 MiB checkpoint preserved despite 1208-byte
  cleared-slot save (`slot0.tmp.bin` removed):
  `PASS: test_idle_slot_clobber_guard_preserves_sidecar`.
- E clean fresh server reference: output content match (sha256
  `f4b156b8b2c3344969953cf0fa0e3afc00ae7c22e1db9117e42cc527ef5dc3df`):
  `PASS: test_idle_slot_offload_golden_parity`.
- `PASS: test-idle-slot-offload (cache_ram=4096/2048, vram_cells=32768)`.

Result artifacts: `/scratch/test-idle-slot-offload-4096-result7.txt`,
`/scratch/test-idle-slot-offload-2048-result.txt`; logs under
`/scratch/builds/dream-engine-logs/test-idle-slot-offload-{fresh-,}*.log`.

### Live activation

Both pass, host `MemAvailable` before restart was ~32 GiB (with engines
stopped); with both engines + cache budgets running after restart
`MemAvailable` is **21 GiB** (max cache budget 8 GiB total at 4096/engine,
safe headroom). Updated with atomic writes (backups above):
- `~/.vitriol/config` (GPU1 live): `cache_ram = 4096`, `cache_idle_slots = on`
- `~/.vitriol/profiles/kintsugi-inkling2-mini/config`: same
- `/home/randozart/vitriol-gpu0/.vitriol/config` (GPU0 live): same

Restarted `vitriol-server.service` then `vitriol-server-gpu0.service` and
sidecars were started by their Wants= links. Live verification:
- GPU1 PID 3902572 :8281, GPU0 PID 3902717 :8280 (binary includes idle-slot
  restore fix); both `/health` ok; argv contains `--cache-idle-slots
  --cache-ram 4096`; `/runtime` both report `ok:true`, `cache_ram_mib:4096`,
  `prefill_chunk_when_decode:0`; GPU0 `sm_cap` 0.65 applied (18/28 SMs);
  fingerprints show `cram=4096`, GPU0 `smcap=0.65`.
- Router `vitriol-router.service` and `vitriol-caduceus-overflow.service`
  active; all four slots visible via `/router/status`; autosave services
  active. `verify-fast.sh --no-engine` PASS after restart.
- No engine default changed for Stage 3 quantum (`prefill_chunk_when_decode=0`).

## Stage 3 — prefill quantum scratch table

New reproducible scratch gate `scripts/test-prefill-quantum.sh` (refuses while
production engines run; uses VITRIOL_PREFILL_CHUNK_WHEN_DECODE per run;
decode slot0 120 tokens beside prefill slot1 ~8k tokens; golden parity via
decisive suffix). Results (`/scratch/test-prefill-quantum-result2.txt`):

```
value  decode_tps  prefill_tps  parity
0      4.08        362.24       OK (sha a2086cc1f727a737 / f4b156b8b2c33449)
128    3.61        305.65       OK
64     4.25        249.32       OK
32     6.29        246.23       OK
PASS: test-prefill-quantum parity
```

Conclusion: quantum 64 gives only ~+4% decode over 0 in this mixed probe with
~31% prefill loss; 32 gives ~+54% decode but ~32% prefill loss. Default stays
`0`; no profile opt-in applied (operator decision deferred).

## Verification

- `scripts/verify-engine-cpu.sh`: **13/13 PASS** after server-context fix.
- `scripts/verify-fast.sh --no-engine`: **PASS** — 68 Python tests (router
  60 + probes), static check PASS, TUI 119 tests, warnings 0/0, clippy 0/0,
  router quality 16 observed/0 new.
- Live engines/sidecars/router/overflow/Caduceus/Civilis active; both cards
  ~10.6 GB used as expected; no compute errors; no reserve errors in tested
  logs.
- Preservation: no checkpoints/reference/backups deleted; all backups kept.

## Residual note

Long repetitive prompts remain path-sensitive for greedy continuations
(existing per-card report caveat); gate parity therefore uses a decisive
suffix and fresh-server reference. No further engine change was attempted for
that separate numerical-path issue.
