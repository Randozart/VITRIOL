# RESEARCH — Revert to one server per card with 2 slots each? (2026-12-25 18:30)

Mode: RESEARCH (read-only; this note is the only file created).
Question: "Or, shall we just launch one server per card again? Maybe that was
better" — clarified: **per card, with 2 slots per server** (i.e. two
independent full-model servers, 2 × 184,320 slots each = 4 slots total), vs the
current single split server (`-ts 12,13`, 4 × 184,320 all-VRAM).

## Verdict

**Yes — for your current usage (two long Codex sessions, per-session speed
matters), per-card 2-slot servers are likely better than the split server.**
The split server was a memory/KV play (one model copy, all-VRAM KV); it pays
for that with a 5-hop sequential chain and one shared slot pool, which is why
two concurrent deep prompts display ~93–105 t/s each and ~186–206 t/s
aggregate. Two independent servers remove the chain and let one deep session
run at each card's native speed:

- GPU1 (uncapped, one active session): **~288–332 t/s at 61–66k depth**,
  ~310 t/s at 80k, 545 t/s shallow (pre-split measured; all one-slot KV cells
  fit inside `vram_cells=196608`).
- GPU0 (0.65 SM cap, one active session): **~139–236 t/s deep** historically
  (cold prefill, capped).
- Two sessions spread one per card: **aggregate ~450–520 t/s prefill** vs the
  split server's ~190–206; per-session ~300 (GPU1) and ~150–230 (GPU0) vs ~95
  each. Wall time for the current 121k/107k pair drops from ~21 min to roughly
  ~6–7 min (GPU1) and ~9–11 min (GPU0), assuming sessions are spread.

The old "both sessions pinned to GPU1" failure was a **router policy bug**, not
the topology itself; it is already fixed in this tree (`scripts/vitriol-router.py`
large-prompt spill now skips GPU0 only while GPU1 is completely idle, and
affinity persists; `2026-12-25-1230-prefill-slowness-fix-report.md:40-60`).
The remaining caveat is the cache-ring / cold-restore bug: it affects both
topologies and will still cause full re-prefills after restarts; per-card makes
those reprefills 2–3× faster, and fixing ring persistence would cut them to the
new suffix only.

## Feasibility check (per card, 2 slots, 2 × 184,320)

Per-card budgets from measured data:

| item | single card, 1 full model |
|---|---:|
| weights (24 physical layers + output head) | ~8,388 MiB (8.4 GB; split was 3,959 + 4,429 MiB) |
| compute + CUDA overhead (single card, ub=256, no split) | ~300–600 MiB (old live used 9,930 MiB with KV 131,072 cells) |
| full-attn KV at `vram_cells=196,608` (8 full-attn layers × 1,152 B/cell) | 1,728 MiB |
| SWA KV (~100 MiB from 1450 budget) | ~100 MiB |
| **estimated live used** | **~10.5–10.8 GiB** of 12 GiB → ~1.2–1.8 GiB free |
| host-tier tail (pool 368,640 − 196,608 cells × 9,216 B/cell) | ~1.48 GiB host RAM/card (host has 39 GiB total, 29 GiB available) |

- **All-VRAM 2 × 184,320 on one card does not fit:** weights 8,388 MiB +
  all-VRAM full-attn KV 3,240 MiB + SWA ~100 MiB = ~11.7 GiB before compute;
  host-tier KV is required (this was the old configuration: `vram_cells =
  196608`, `parallel=2`, `slot_context=184320`; old GPU0 config
  `/home/randozart/vitriol-gpu0/.vitriol/config`, old GPU1 profile
  `~/.vitriol/profiles/kintsugi-inkling2-mini/config`).
- **One active session fits all-VRAM in VRAM:** `vram_cells=196608` covers a
  single ~196k-token session entirely; the host tail only appears when two deep
  slots on the same card sum past 196,608 cells (e.g. 121k + 107k ≈ 228k → ~31k
  host cells). That is why 2 sessions spread one per card avoid the slow
  host-tier decode (`2026-12-25-1445-deep-decode-fix-report.md:16,21-28`:
  all-VRAM ~29–31 t/s decode vs ~13.4 t/s with 25k host cells at 41k depth).
- **Context count:** each server keeps `parallel=2`, `slot_context=184320`,
  launcher derives `POOL_CTX = 2 × 184,320 = 368,640` (`scripts/vitriol:181-190,
  2813-2816`), so total still 4 × 184,320 across both servers.
- Host RAM/caches: old GPU0 save dir `/scratch/kvtier-inkling2-gpu0` and GPU1
  `/scratch/kvtier-inkling2` both exist; autosave whitelist already has both
  (`scripts/lull_slot_persist.py:63,67`); 39 GiB host RAM plenty.

## Performance comparison

| workload | current split server | two per-card servers (2 slots each) |
|---|---:|---:|
| 1 shallow prompt | ~291–297 t/s (4-slot gate, 4.95k) | GPU1 ~545 t/s; GPU0 ~0.65× |
| 1 deep 60–80k prompt | ~233 t/s at 20.9k; ~200 at 80k | GPU1 ~288–332 t/s; GPU0 ~139–236 t/s |
| 2 deep prompts, 1 per card | ~93–105 t/s each (~190–206 agg) | GPU1 ~300; GPU0 ~150–230 (**~450–520 agg**, ~2.2–2.7×) |
| 2 deep prompts both same card | n/a (split shares both) | ~180–196 t/s on GPU1 (~90–98 each; old 11:34 incident) — **avoid via router** |
| 4 concurrent (2+2 slots) | split 4 slots; aggregate limited by serial chain (~200–240) | GPU1 2-slot ~180–196 + GPU0 ~120–150 (est.) → **~300–340 agg**; host tail risk when both slots deep |
| decode while prefill on same server | ~0.6 t/s for the decoding slot during 100k prefill (observed) | same per-card contention if two sessions share a card; one session/card unaffected |
| restart full re-prefill | ~21 min (100k, ring gap) | ~6–7 min GPU1 / ~9–11 min GPU0; still fix ring for ~suffix-only |

Important: **545 t/s shallow is still only the uncapped GPU1 at short prompt;
~300 at 100k is the realistic deep number.** "Two servers" does not make the
model faster than one card; it gives each session its own card instead of
sharing both cards serially.

## Costs / risks

1. **Duplicate weights:** two full copies = ~16.8 GiB weights (vs 8.4 GiB
   split); total live VRAM returns to ~21 GiB of 24 GiB, leaving little
   headroom. This was the original motivation for the split plan (1450 plan
   `:16-38`); the operator trade is speed/card independence vs VRAM/KV
   all-residency.
2. **Host-tier KV:** per-card 2 slots cannot be all-VRAM; ~1.5 GiB/card host
   tail. Fine if sessions are spread one per card; two deep sessions on one
   card exceed 196,608 cells and decode slows markedly (`1445` host-tail probe).
3. **Router must actually spread 2+2:** the 1230 policy (`router.toml` needs two
   upstreams gpu1 priority 0 on :8281, gpu0 priority 1 on :8280; keep
   `spill_max_tokens=16384`, `affinity_ttl_s=86400`, persistence) sends second
   large prompt to GPU0 while GPU1 is busy. The current single-upstream `split`
   router config is incompatible; restore/edit `router.toml` from
   `/scratch/router.toml.presplit-20261225` and restart the router. Old affinity
   entries naming `split` are ignored by validation after upstream rename.
4. **Two servers/units + two autosaves:** currently `vitriol-server-gpu0.service`
   and `vitriol-autosave-gpu0.service` are disabled (kept for rollback until
   2026-12-27 15:12); re-enable/start both, keep main `vitriol-server.service`
   on GPU1 port 8281, GPU0 on :8280 with HOME `/home/randozart/vitriol-gpu0`
   config (`sm_cap=0.65`, `vram_cells=196608`, save dir gpu0). GPU1 old profile
   `kintsugi-inkling2-mini` is intact with 2 slots/184k/196608; set
   `~/.vitriol/active-profile` accordingly (currently `kintsugi-inkling2-split`).
5. **KV caches from split topology:** `/scratch/kvtier-inkling2` was reused by
   the split server; identity mismatch/ringless states may cold-miss on switch;
   expected one cold prefill unless cache identity accepts. GPU0 dir has old
   states. Both remain ringless until the cache-ring fix.
6. **Stage 6 per-seq ubatch tradeoff:** current engine forces per-seq ubatches
   for all decode-sized batches (`llama-memory-hybrid-iswa.cpp:88-94`,
   `llama-memory-hybrid.cpp:88-94`) to keep banded decode safe for Inkling2.
   Two concurrently decoding slots on **one card** therefore run two forwards
   (slower) rather than packing one multi-seq ubatch; two sessions on two cards
   avoid that, another reason to spread 2+2 and keep one active deep session per
   card where possible.
7. **Maintenance/docs:** current docs/profile/units are written for single
   split upstream; switching back requires docs/operations updates and keeping
   split profile as fallback. The split profile remains useful if the workload
   shifts to four concurrent long contexts (all-VRAM 4-slot capacity), at the
   cost of per-session speed.

## Recommendation / migration shape (not executed)

I recommend reverting to **two per-card servers, 2 slots each**, for the
current operator workload, with these guards:

1. Stop/queue split server at an idle window (or restart; active sessions
   already paid cold prefill — operator authorized kills, but prefer idle).
2. Start GPU1 server (`vitriol-server.service`, profile
   `kintsugi-inkling2-mini`: `parallel=2`, `slot_context=184320`,
   `vram_cells=196608`, port 8281, save dir `/scratch/kvtier-inkling2`) and
   GPU0 server (`vitriol-server-gpu0.service`, old config under
   `/home/randozart/vitriol-gpu0`, port 8280, cap 0.65, save dir
   `/scratch/kvtier-inkling2-gpu0`). Start matching autosave units.
3. Router: two upstreams `gpu1` (priority 0, 8281) and `gpu0` (priority 1,
   8280), restore 1230 spill policy; keep affinity file (old split-key entries
   dropped); verify `/router/status` two upstreams up and real 2+2 placement for
   two large fresh sessions.
4. Same prefill/telemetry fixes apply automatically; ring persistence for cache
   mirrors is still a separate P0 fix (currently ~21 min cold → ~6 min with
   per-card GPU1 even before ring fix).
5. Gates: per-card `sm_cap 0.65` logged GPU0; 2 slots × 184,320 each; memory
   ≥1 GiB free per card after 60k load; parity golden; router two-session
   placement log shows one on gpu1 and one on gpu0; `/slots` aggregated 4 slots;
   no reserve/alloc errors; `/metrics` shows both upstreams; old GPU0 kwin
   display check. Keep split profile/config + backups for switching back.

## Evidence index

- Current split live: 4 × 184,320, -ts 12,13, `/props.split` 24L/48v/hops 5,
  4 full-attn visits/card; live prefill ~93–105 t/s per slot, aggregate
  ~186–206; decode 6 t/s during concurrent decode (18:23 sample).
- Old per-card configs: `~/.vitriol/profiles/kintsugi-inkling2-mini/config`
  (`parallel=2`, `slot_context=184320`, `port=8281`, `vram_cells=196608`,
  `slot_save_path=/scratch/kvtier-inkling2`); `/home/randozart/vitriol-gpu0/.vitriol/config`
  (`port=8280`, `sm_cap=0.65`, `slot_save_path=/scratch/kvtier-inkling2-gpu0`);
  `~/.vitriol/active-profile` currently `kintsugi-inkling2-split`.
- Historical per-card performance: `.opencode/plans/2026-12-23-1823-inkling2-perf-parity-verification.md:4,38-41`
  (545 shallow), `.opencode/plans/2026-12-24-1830-4slot-hardening-report.md:51`
  (66k 288 t/s), `.opencode/plans/2026-12-25-1140-prefill-slowness-diagnosis.md:9-10,146-168`
  (GPU0 capped ~139–236, host-tier effects), `.opencode/plans/2026-12-25-1445-deep-decode-fix-report.md:16,21-28,57-76`
  (all-VRAM vs host-tail decode), `.opencode/plans/2026-12-25-1350-deep-decode-regression-plan.md:21`
  (80k prefill 309.8 t/s), `.opencode/plans/2026-12-25-1450-cross-gpu-single-server-plan.md:16-38,188-200`
  (split rationale/VRAM budget).
- Router policy: `scripts/vitriol-router.py:398-445` (spill only when faster
  upstream idle; spread by reserved counts); `scripts/test_vitriol_router.py`
  36 tests; `/scratch/router.toml.presplit-20261225` two-upstream backup.
- Per-card KV formulas: 8 full-attn layers × 1,152 B/cell; pool 368,640 cells
  → 3,240 MiB all-VRAM, 196,608 cells → 1,728 MiB VRAM + 1,482 MiB host tier.
- Code current per-seq decode: `engine/src/llama-memory-hybrid-iswa.cpp:86-94`,
  `engine/src/llama-memory-hybrid.cpp:86-94`.
- Old units/autosave: `systemctl is-enabled vitriol-server-gpu0.service
  vitriol-autosave-gpu0.service` = disabled; whitelist
  `scripts/lull_slot_persist.py:63,65,67`; old GPU0 cache dir exists.

## Not verified / caveats

- No state changes or benchmarks performed; new per-card throughput is
  projected from historical single-card measurements before the split. Current
  engine has the new banded decode/pure-append/multi-seq fixes, so it should be
  at least as good, but a scratch gate on both cards is required before cutover.
- GPU0 available VRAM with kwin/desktop plus `vram_cells=196608` must be
  measured; if <1 GiB free, reduce `vram_cells` (e.g. 131,072) which brings back
  the host-tier tail earlier on GPU0.
- Current `~/.vitriol/profiles/kintsugi-inkling2-mini/config` still has
  `context=184320` but launcher `slot_context=184320` overrides pool to
  368,640; verify fingerprint says `c=368640 slots=184320`.
- Existing split-era cache entries in `/scratch/kvtier-inkling2` may not match
  the new single-card identity/geometry; expect cold misses on first turn.
