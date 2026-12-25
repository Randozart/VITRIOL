# Deep-context decode collapse — diagnosis, fix, live verification

Date: 2026-12-25 14:45 CET. Plan:
`.opencode/plans/2026-12-25-1350-deep-decode-regression-plan.md` (D0–D3 executed;
residual host-tail issue tracked by 1450 cross-GPU plan).

## What was wrong (measured, not inferred)

Controlled GB-solo probe (`scripts/test-decode-depth.sh`, GPU0 service stopped,
fresh contiguous cells, `c=131072`, `par=2`, q4_0 KV, `-fa on`, depth = prompt tokens):

| depth | dense fallback (`=0`) | banded decode (`=1`) | notes |
|---:|---:|---:|---|
| 1,041 | 33.71 t/s | 34.89 t/s | shallow baseline |
| 4,192 | 32.78 | 34.06 | |
| 20,913 | 29.21 | 31.46 | all in VRAM (`vram_cells=65536`) |
| 41,820 | 25.34 | 28.57 | all in VRAM |
| sibling 6-tok probe, slot0 holds 41.8k | 25.07 | 32.21 | pool-wide n_kv inflated dense; banded uses own cell run |
| empty pool | 37.02 | 37.30 | |

Host-tail probe (`vram_cells=16384`; cells >16,384 are pinned-host read in place over PCIe):

| depth | dense | banded |
|---:|---:|---:|
| 20,913 (4.5k host cells) | 21.54 t/s | 26.59 t/s |
| 41,820 (25.4k host cells) | 6.75 t/s | 13.40 t/s |
| sibling shallow (slot0 41.8k) | 6.72 t/s | 32.24 t/s |
| empty pool | 36.49 | 37.57 |

`[decode-diag]` (new `VITRIOL_DECODE_LOG=1`, logs on change):
- fresh shallow slot: `n_kv=256 used_max_p1=6..13 kv_size=131072 contig=6..13 cell_start=0`
- confirms `n_kv` is pool-wide `PAD(used_max_p1,256)` and host cells in `[0,n_kv)` cost
  ~4 µs/cell in the dense fallback (≈0.5 GB/s effective over PCIe).

Parity (`scripts/test-banded-decode.sh`): greedy seed-777 output byte-identical
dense vs banded for 109-token prompt (39.55 vs 40.18 t/s) and 8,976-token prompt
(31.99 vs 32.33 t/s).

Root causes confirmed:
1. Decode used the **dense `kq_b` fallback** (`inkling2.cpp` gate `n_tokens > 32`)
   over the whole unified-pool extent `n_kv`, instead of the banded decode kernel
   (1–32 rows, q4_0 native, KV split+merge, own-cell views).
2. **Host-tier KV tail** (`vram_cells` too small) is ~4 µs/cell in the dense path
   (banded ~2× better) — the superlinear collapse at 90k+ depth.
3. **Pool-wide `n_kv`**: a deep sibling or fragmented/high-water cells inflate every
   decode (probe 25.07→32.21 fixed by banded own-cell view).

## Fix landed

- `0e9e484` `inkling2: banded attention for decode (n_tokens<=32) by default; own-cell KV views (1350 D2)`
  — `VITRIOL_INKLING_BANDED_DECODE` defaults on (`=0` returns dense fallback);
  multi-seq decode batches and non-contiguous cells without pos inputs still fall
  back to dense. Also `scripts/test-banded-decode.sh`, `scripts/test-decode-depth.sh`,
  `docs/CONFIG_REFERENCE.md` section.
- `6623081` D0 diagnostics `VITRIOL_DECODE_LOG=1` (`llama-kv-cache.cpp/.h`,
  `get_used_max_p1`, `[decode-diag]` line with n_kv/used_max_p1/kv_size/n_tokens/
  n_seqs/uniq/vram_cells/host_in_range/contig/cell_start) + depth probe script.
- Live config: `vram_cells` raised on both lanes
  - GPU1: `~/.vitriol/config` + profile `kintsugi-inkling2-mini/config` 65,536 → **196,608**
  - GPU0: `/home/randozart/vitriol-gpu0/.vitriol/config` 32,768 → **196,608**
  - backups at `/scratch/{vitriol,kintsugi-inkling2-mini,vitriol-gpu0}-config.bak-20261225-1415`.
  - head cost = 8 full-attn KV layers × 1,152 B/cell = 9,216 B/cell → 196,608 cells
    ≈ 1,728 MiB VRAM head; after restart: GPU0 10,734 MiB used / 1,195 free, GPU1
    10,650 / 1,282 free.

## Live evidence after deploy (14:22–14:37)

- GPU0 task 133 (probe, 8,978 prompt, SM cap 0.65, banded decode, vram 131072):
  `eval time = 5,868.75 ms / 170 tokens (34.73 ms/token, 28.80 t/s)` — shallow/normal.
- GPU0 task 824 (Codex, prompt 101,470, restored state, vram 131072):
  `eval time = 27,130.31 ms / 152 tokens (179.67 ms/token, 5.57 t/s)` vs pre-fix
  live 2.66–2.88 t/s at ~98k (and pre-1150 0.78–1.1). Improved ~2× but still leaves
  ~100 ms/token beyond all-VRAM expectation (~12–16 t/s at 100k on SM-capped GPU0):
  the live slot's own cells / pool high-water still cross the VRAM head
  (`used_max_p1` likely > depth after restores/fragmentation). That remainder is the
  host-tail issue; raising head to 196,608 targets ~2×96k or 1×196k used cells.
- GPU1 probe task 138 ran during a concurrent slot-0 100k prefill (not isolated);
  its 1.31 t/s reflects slot contention, not isolated decode. Its log confirmed the
  throttle: 9 `prompt processing` lines for 4,723 tokens (old ≈18) incl. final
  `progress = 1.00`, completion lines intact.
- No reserve/alloc/Compute-error lines in either live log.

## Verification gates

- `test-banded-decode.sh`: PASS at shallow and 8,976-token depth (identical output,
  banded engaged `n_tokens=1`, no errors).
- `test-decode-depth.sh`: PASS for vram 65536 dense/banded and vram 16384 dense/banded.
- Engine unit tests: `test-slot-log` 13/28, `test-layer-split` 7/184, `test-sm-cap` 6/26.
- Pre-commit praetor: `NEW diagnostics: 0`; rollback via `VITRIOL_INKLING_BANDED_DECODE=0`.

## Residual / next

- Host-tail cells are still slow in both kernels; full elimination requires all KV
  in VRAM. That is exactly what the cross-GPU layer split (plan 1450: half weights
  per card frees ~3.4 GB per card for the 4×184,320 all-VRAM pool) delivers; also
  keeps `vram_cells` head useful up to ~196k cells until then.
- Cell placement/defrag: restored states can place a deep slot's contiguous run at
  high cell indices; per-slot defrag or restore-to-low-cells would let the 196,608
  head cover ~2 full 96k slots.
- `[decode-diag]` only when `VITRIOL_DECODE_LOG=1` (not set on live units;
  `systemctl set-environment` was polkit-denied; use a unit drop-in when needed).
