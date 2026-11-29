# Checkpoint retention resurrection — 2026-11-29

## Problem (from `.opencode/plans/disk-fill-investigation-2026-11-29.md`)

The engine's 40 G `cache_max_gb` budget never sees `<stem>-turn-N.bin`
files (prefix-blind scan), and the TS extension's ring + global budget
(11-19/11-21 fixes) silently skip because `slotSaveDir()` resolves only
env `VITRIOL_KV_DISK_DIR` or a `slot_save_path` line in `~/.vitriol/config`
— while the kintsugi/inkling launchers derive the dir from `launcher =`
and pass it via `VITRIOL_KINTSUGI_SLOT_DIR` env to the engine only
(`scripts/vitriol:2245,2277`, `serve-kintsugi.sh:23-24`). Result: 161 G
of turn files in 2 days (2026-11-27/28), disk at 100%.

Owner directive: **anything that would have been C++ must be Rust.** The
engine `disk_scan` backstop is therefore replaced by a Rust janitor
enforcer in the officina TUI (no engine rebuild, no C++ change).

## Changes

### A. TS extension (`officina/.pi/extensions/vitriol-checkpoint/`)

1. New pure `resolveSlotSaveDir(env, configText, home)` in `client.ts`:
   precedence `VITRIOL_KV_DISK_DIR` → `slot_save_path` config line →
   **new:** `launcher = <name>` config line ⇒ `<home>/.vitriol/checkpoints-<name>`
   → null. Fixes the dormant `~/ ` regex bug in the old expansion.
2. `index.ts:slotSaveDir()` becomes a thin adapter; on null it now warns
   **once per session** (harness event `lc-ckpt/retention-disabled`,
   plus `ctx.ui.notify` at session_start where ctx exists).
3. Tests: new `slot-dir.test.ts` (precedence matrix, launcher derivation,
   env-wins, warn-once); `retention.test.ts` gains derived-dir coverage.

### B. Profile config backstop (no launcher-script change)

Add explicit `slot_save_path = <CONFIG_DIR>/checkpoints-<launcher>` lines
to the three live launcher profiles (`inkling2-mini-200k`,
`inkling2-mini-200k-upstream`, `kintsugi-reference-gpu1`). Engine argv
unchanged — the launcher keeps passing the same dir via env; verified by
`vitriol serve --dry-run` fingerprint diff (must be byte-identical).

### C. Rust backstop (`officina/tui/src/tui/janitor.rs`) — the C++ replacement

`turn_budget_plan()`: in every `~/.vitriol/checkpoints-*` dir, collect
`*-turn-*.bin(.draft)` entries, group `.draft` twins with their `.bin`,
protect the 3 newest-mtime files **and anything newer than 60 min**
(engine may be mid-save), then remove oldest groups until the dir's
turn-file total ≤ budget (env `TRIS_CKPT_MAX_GB`, default 8 G).
Wired into the existing daily `auto_run()`; `/janitor` manual run shows it.
This bounds any future failure of the TS layer within one day.

## Invariants

- I1 Parity: a config with explicit `slot_save_path` resolves identically
  before/after — pinned by `slot-dir.test.ts` "config line wins over launcher".
- I2 Launcher coverage: config with `launcher = kintsugi-reference` (no
  `slot_save_path`) resolves `<home>/.vitriol/checkpoints-kintsugi-reference`
  — pinned by `slot-dir.test.ts` "launcher derivation".
- I3 Env override wins — pinned by `slot-dir.test.ts` "env beats config".
- I4 Containment: only turn-file names inside the resolved dir are ever
  unlinked; `slot0.bin`, `cache-*`, non-turn names survive — pinned by
  retention tests + janitor `turn_budget_*` tests (protected names).
- I5 Loudness: unresolved dir ⇒ exactly one warning per session run,
  retention otherwise silent — pinned by `slot-dir.test.ts` "warns once".
- I6 Best-effort: prune/budget failures never fail a save — pinned by
  existing retention behaviour + janitor plan/apply split (plan is pure).
- I7 Rust budget: after a janitor pass, turn-file bytes per checkpoint
  dir ≤ budget with newest protected — pinned by janitor tests
  (over-budget prunes oldest, under-budget no-op, fresh files protected).
- I8 Engine argv parity: profile config edits do not change the launch
  fingerprint — pinned by the dry-run fingerprint diff in stage B.
- I9 Janitor idempotence: a second run right after removes nothing —
  pinned by janitor test.

## Named tests

- `officina/.pi/extensions/vitriol-checkpoint/slot-dir.test.ts` (new)
- `officina/.pi/extensions/vitriol-checkpoint/retention.test.ts` (extended)
- `officina/tui/src/tui/janitor.rs` `#[cfg(test)] turn_budget` module (new)
- Suites: `npm test` (vitest, in `officina/`), `cargo test` + `cargo fmt
  --check` + `cargo clippy` (in `officina/tui/`), then rebuild + reinstall
  `~/.local/bin/officina` (workflow rule: TUI behaviour change ⇒ reinstall).

## Execution log

Executed 2026-11-29 (grind):
- **Stage A** (a1e8b0e-class commit, TS): `resolveSlotSaveDir` precedence
  chain + loud `retention-disabled` warn-once + `slot-dir.test.ts`. All 61
  checkpoint tests + tsc green.
- **Stage B** (fb2e1d5): explicit `slot_save_path` lines in repo-canonical
  profiles `inkling2-mini-200k-upstream` + `kintsugi-reference-gpu1` and
  their live twins incl. `~/.vitriol/config`; live resolver check returns
  `config-slot-save-path -> checkpoints-inkling`; serve `--dry-run`
  fingerprint diff byte-identical (I8 PASS). Note: `inkling2-mini-200k`
  already carried `slot_save_path = /scratch/kvtier-inkling` — it is a
  config-file-backed profile; duplicate line removed.
- **Stage C** (8d1510b): Rust janitor turn-budget backstop (287 insertions):
  `Roots.checkpoints` discovery, pure `turn_budget_plan` (draft twins,
  newest-3 protection, 60-min freshness guard, oldest-first), wired into
  daily `auto_run()`; 7 tests incl. idempotence; sparse-file fixtures
  after real 3 GiB tmpfs writes hit ENOSPC (cleaned up). 419 Rust tests
  green, fmt OK, clippy warnings all pre-existing (ansi.rs). Release built,
  installed via unlink+cp (running TUI holds old inode), md5 4183b0e2658….
- **Stage D**: `briev-lang/target/{debug,release}` (70 G) removed at a
  verified quiescent window between grind waves (the waves kept writing
  `target/briev_daily_use_smoke` + executing `target/release/brievc`, so
  the window mattered). Disk: 18 G → **223 G free** overall today.

Residual: turn files will re-accumulate up to 8 G per checkpoints-* dir
and get pruned by the janitor daily (or by the TS layer once saves happen
in a session); `slot0.bin` warm-resume files preserved everywhere.
