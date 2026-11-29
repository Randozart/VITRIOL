# Disk-fill investigation — 2026-11-29 08:00–09:15

**Question:** "My main disk filled up rather rapidly. Why?"

**Method:** read-only survey (`df`, `du -x`, mtime-bounded `find`), then repo
cross-referencing against the 2026-11-19 KV-cap-breach record and the
`vitriol-checkpoint` extension source. No state changed; nothing deleted.

---

## 1. State of the disk

`/dev/sda6` — 1.9 T, **1.8 T used, 18 G free (100%)**. All root-disk
subvolumes (`/home`, `/var/log`, `/var/tmp`, …) share it.
`/scratch` (nvme0n1p4, 375 G) is at 81% with 74 G free — healthy.
`/mnt/btrfsroot` (466 G) has 280 G free — healthy.

`/home/randozart` = **1.9 T** ≈ the entire disk.

### Top-level home consumers (du -x, this morning)

| size | dir | note |
|---|---|---|
| 574 G | `~/imported_data` | old Windows-disk import ("OLD DATA" 233 G, Program Files 101 G + 82 G, Users 100 G) |
| 527 G | `~/Desktop` | = `Desktop/Projects` entirely |
| 165 G | `~/.vitriol` | **131 G kintsugi + 30 G inkling checkpoint turn files** — the leak |
| 87 G | `~/.local` | 79 G `.local/share`, of which **opencode.db = 58 G** |
| 85 G | `~/Projects` | (separate from Desktop/Projects) |
| 61 G | `~/rt-rip-bundles` | |
| 54 G | `~/Unity` | incl. 6 G installer tarballs in `unityhub/downloads` |
| 33 G | `~/Downloads` | |
| 44 G | `~/quality-20261112` + `-1113` + `-1125` | three snapshot dirs |
| 18 G | `~/fs-audit`, 18 G `~/briev-builds` | |
| 13 G | `~/kintsugi` | models (Kintsugi-27B-12G.gguf 9.8 G, dflash 5.6 G) |

Outside home: `/var/tmp` 35 G (`briev-xpu-target` 31 G), `/usr` 21 G,
journal 1 G.

### The rapid-growth timeline (files ≥ 1 G, last 14 days)

| date | what | size |
|---|---|---|
| 11-18 | `~/hdd-salvage/mft.img` | **641.8 G** (one-time salvage image) |
| 11-19 | `~/.local/share/opencode/opencode.db` | **58 G** (grew to this, then stale — mtime 11-19 13:30) |
| 11-25 | `~/kintsugi/models/*.gguf` | ~16 G (model drop) |
| 11-27 | `~/.vitriol/checkpoints-kintsugi-reference/*-turn-*.bin` | **87 G in one day** |
| 11-28 | kintsugi turn files (cont.) | **+38 G** |
| 11-28 | `~/.vitriol/checkpoints-inkling/*-turn-*.bin` | **+30 G** |
| 11-29 | `checkpoints-inkling/slot0.bin` | still being written this morning |

**The "rapid" fill is dominated by three things:** the 642 G salvage image
(one-shot, 11-18), the 58 G opencode.db (one-shot, by 11-19), and an
**active ~155 G/2-day leak of per-turn KV checkpoint files** that is still
running. The leak is the actionable one — it is the same regression class
already fixed once on 2026-11-19.

---

## 2. Root cause of the checkpoint leak (code-level)

**What is written:** every autosave produces a full slot-state copy named
`<session-stem>-turn-N.bin` (~2.2–3.1 G for Kintsugi-27B, ~0.9 G for
Inkling) into the engine's `--slot-save-path`. Observed cadence matches
`TRIS_CKPT_EVERY_TURNS=10` (default): turn-10, -20, -30 … files, ~10 min
apart during the 11-27/28 sessions.

Current inventory:

- `~/.vitriol/checkpoints-kintsugi-reference/` — **131 G**
  (session `2026-11-27T14-41-24-526Z_officina-1795790484122`: 34 files / 67 G;
  the `.jsonl.patched-1795805703541` continuation: 25 files / 58 G; plus
  `.draft` twins, slot0.bin 2.9 G)
- `~/.vitriol/checkpoints-inkling/` — **30 G** (turn-10 … turn-120 files)

**Why nothing caps it — three-link failure chain:**

1. **Launcher derives the slot dir outside config.**
   `scripts/vitriol:2245` sets
   `VITRIOL_KINTSUGI_SLOT_DIR="$CONFIG_DIR/checkpoints-$CFG_SERVER_LAUNCHER"`
   (and `:2277` the inkling equivalent), which `scripts/serve-kintsugi.sh:23-24`
   turns into `--slot-save-path`. The profile configs for these launchers
   (`~/.vitriol/profiles/kintsugi-reference-gpu1/config`) contain **no
   `slot_save_path` line** — the dir only ever exists as a launcher env var.

2. **Engine budget scan cannot see turn files.** The engine's
   `cache_max_gb` disk scan matches only `cache-*.bin` / `slot*.bin`
   prefixes (documented from `server-task.cpp:2394` in
   `officina/.pi/extensions/vitriol-checkpoint/client.ts:44-46` and
   `index.ts:130-131`). Turn files are invisible to it. This is the exact
   mechanism recorded in memory for the 2026-11-19 cap breach
   (fixes 05e5e9a + de8fbd6).

3. **The extension's two prunes silently no-op — directory mismatch.**
   The 2026-11-19 retention ring and the 2026-11-21 global budget
   (`officina/.pi/extensions/vitriol-checkpoint/index.ts:139-197`) both
   resolve their target dir via `slotSaveDir()` (`index.ts:84-103`):
   env `VITRIOL_KV_DISK_DIR` first, else **`~/.vitriol/config` line
   `slot_save_path = …`**, and "Empty when unset: retention silently
   skips". The live `~/.vitriol/config` is the 6-line inkling-upstream
   config with **no `slot_save_path`** (verified: `grep -n slot_save ~/.vitriol/config`
   → nothing). `slotSaveDir()` → `null` → both `pruneOldTurns` and
   `enforceTurnBudget` return immediately. The launcher's env var name
   (`VITRIOL_KINTSUGI_SLOT_DIR` / `VITRIOL_INKLING_SLOT_DIR`) is never
   consulted.

So the 2026-11-21 fix (global `TRIS_CKPT_MAX_GB=8` budget) **is present in
the installed binary** (built 2026-11-26 15:48, md5 0e31308473…) but is
**dead for every launcher-managed profile** (kintsugi-*, inkling-*),
because the launcher moved the write target out of the config file the
extension reads. Kintsugi 2-3 G × every 10 turns × two long sessions ≈
155 G over 11-27/28. `/scratch/kvtier*` dirs stay tiny (≤402 M) because
those are the profile-config-backed paths where the budget logic *does*
work.

---

## 3. Secondary findings

- **`opencode.db` 58 G** — a single SQLite file, last touched 2026-11-19
  13:30. Not growing, but ~3% of the disk in one stale session store.
- **`briev-lang/target` = 70 G** on the root disk — build tree; the
  2026-11-12 build-placement rule (AGENTS.md) mandates `/scratch` for
  cargo targets (74 G free there). `/var/tmp/briev-xpu-target` 31 G is the
  same violation (`/var/tmp` is on the root device here, not tmpfs).
- `ghostwriter` 134 G (`proof` 81 G, `sterling` 30 G, `.git` 22 G with a
  3.6 G pack re-packed 11-29), `antislop` 64 G (venv `aaenv` 12 G),
  `OurobourOS` shards ~37 G — data-heavy working dirs, not a leak.
- Trash is empty; journal is a normal 1 G; `/var/log` 1.1 G; engine logs
  negligible (28 K).

---

## 4. Recovery options (ranked; nothing executed)

| action | frees | risk |
|---|---|---|
| Delete/prune `*-turn-*.bin` + `.draft` twins in `checkpoints-kintsugi-reference` and `checkpoints-inkling` (keep `slot0.bin` for warm resume) | **~155 G** | loses deep KV rewind beyond the newest saves; sessions re-prefill if restored from scratch |
| `mft.img` salvage image once archived/verified | **642 G** | owner decision — it is a forensic image |
| `opencode.db` vacuum/archive if old sessions are disposable | up to **58 G** | loses opencode session history |
| `briev-lang/target` → rebuild under `/scratch/briev-builds/` per policy | **70 G** | none (cargo re-build) |
| `/var/tmp/briev-xpu-target*` sweep (per same policy) | **~34 G** | none (rebuildable) |
| `imported_data` (574 G) archive to `/mnt/btrfsroot`/external | **574 G** | owner decision |
| Unity hub installer tarballs, steam-saves-backup tar.gz | ~9 G | none |

Just the first + fourth + fifth rows ≈ **260 G** (~30 G → ~290 G free)
without touching any data of record.

## 5. Prevention (design fix, for PLAN)

The invariant that failed: **the checkpoint-retention budget must see the
same directory the engine writes.** Options, in preference order:

1. `slotSaveDir()` should also consult `VITRIOL_KINTSUGI_SLOT_DIR` /
   `VITRIOL_INKLING_SLOT_DIR` (the names the launcher actually exports), or
2. launcher-managed profiles should write an explicit `slot_save_path`
   line into their profile config so config-file resolution works
   (single source of truth, matches TUI `cache.rs` precedent), or
3. both prunes should fall back to globbing `~/.vitriol/checkpoints-*`
   instead of silently skipping when no config line exists.

Plus: make the skip *loud* (log when retention is disabled because the dir
is unknown) — "silently skips" is what let this recur after a fix already
existed. And the engine-side `disk_scan` prefix set (`server-task.cpp:2394`)
could include `*-turn-*.bin` so `cache_max_gb` covers foreign writers.

## Invariants (for the future fix plan)

- I1: with `slot_save_path` present in `~/.vitriol/config`, behaviour is
  byte-identical to today (parity).
- I2: for launcher-managed profiles, the budget prune operates on the
  launcher-derived dir; total turn-file bytes stay ≤ `TRIS_CKPT_MAX_GB`
  (default 8) across all sessions.
- I3: retention never unlinks outside the resolved slot dir (containment
  preserved, `index.ts:155-157, 194-196`).
- I4: retention failure never fails a save (best-effort preserved).

---

*Citations: `scripts/vitriol:2245,2267,2277,2299`;
`scripts/serve-kintsugi.sh:10,22-24,92-93`;
`officina/.pi/extensions/vitriol-checkpoint/client.ts:14-52`;
`officina/.pi/extensions/vitriol-checkpoint/index.ts:84-103,130-197,321-339`;
`~/.vitriol/config` (6 lines, no `slot_save_path`);
`~/.vitriol/profiles/kintsugi-reference-gpu1/config` (no `slot_save_path`);
memory record 2026-11-19 KV cache cap breach (05e5e9a + de8fbd6);
AGENTS.md build-tree placement 2026-11-12.*
