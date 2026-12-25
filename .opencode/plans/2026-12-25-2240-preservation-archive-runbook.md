# Preservation & archive runbook (non-destructive, date-gated)

Date: 2026-12-25 22:40 CET.
Companion plan: `.opencode/plans/2026-12-25-2200-non-engine-hardening-master-plan.md`
Stage 4.

**Rule: nothing is deleted.** Retirement means copy + verify + checksum manifest,
keeping originals and disabled units in place. If a unit still references a
worktree/config, do not move or remove that worktree/config.

## Date gates

- **R5 rollback window**: 48 h after the 2026-12-25 15:12 CET cutover →
  **do not perform R5 archival moves before 2026-12-27 15:12 CET**. Inventory
  and manifest creation are read-only and allowed now.
- `VITRIOL-dreams` worktree: do not move/remove while any live unit `ExecStart`
  or `Environment` references it. Check unit files first; current live units
  may still reference it.
- Never touch `/scratch/kvtier/slot0.bin` or
  `~/.vitriol/checkpoints-kintsugi-reference`.

## Read-only inventory (run now or anytime)

```bash
TS=$(date +%Y%m%d-%H%M%S)
INV="/scratch/vitriol-archive/inventory-$TS"
mkdir -p "$INV"

{
  echo "== generated $(date -Iseconds) =="
  echo "== git worktrees =="
  git worktree list --porcelain
  echo "== vitriol unit files =="
  for u in vitriol-server.service vitriol-server-gpu0.service \
           vitriol-autosave.service vitriol-autosave-gpu0.service \
           vitriol-router.service; do
    echo "-- $u --"
    systemctl --user cat "$u" 2>/dev/null || systemctl cat "$u" 2>/dev/null || echo "(unavailable)"
  done
  echo "== relevant paths =="
  ls -la /scratch/router.toml* /scratch/vitriol-config* \
         /scratch/router-affinity* /scratch/active-profile* \
         /scratch/vitriol-preserve-* 2>/dev/null || true
  ls -la ~/.vitriol/profiles 2>/dev/null || true
  ls -la /scratch/kvtier-inkling2 /scratch/kvtier-inkling2-gpu0 \
         /scratch/kvtier-inkling2-split 2>/dev/null || true
  echo "== untracked plans/notes (leave in place) =="
  git status --short | head -80
} > "$INV/INVENTORY.txt"

sha256sum "$INV/INVENTORY.txt" > "$INV/SHA256SUMS"
```

Inventory is read-only apart from writing manifests under `/scratch/vitriol-archive/`.
Do not archive huge checkpoint/cache payloads by default; archive metadata,
configs, unit copies and small state files only.

## Archive procedure (only after the relevant date gate)

1. Confirm `date` is after 2026-12-27 15:12 CET for R5 items.
2. Confirm no live unit references any path that will be archived:
   ```bash
   systemctl cat vitriol-server.service vitriol-server-gpu0.service \
      vitriol-autosave.service vitriol-autosave-gpu0.service | grep -E 'ExecStart|Environment|WorkingDirectory'
   systemctl --user cat vitriol-router.service | grep -E 'ExecStart|Environment'
   ```
   If a path is referenced, stop and leave it in place.
3. Copy (never move) the selected old configs/units/profiles/backups to a dated
   archive directory:
   ```bash
   ARCH="/scratch/vitriol-archive/r5-$(date +%Y%m%d-%H%M%S)"
   mkdir -p "$ARCH"
   cp -a ~/.vitriol/profiles/kintsugi-inkling2-split "$ARCH/" 2>/dev/null || true
   cp -a /scratch/router.toml.presplit-20261225 "$ARCH/" 2>/dev/null || true
   cp -a /scratch/vitriol-config.split-20261225-1845 "$ARCH/" 2>/dev/null || true
   cp -a /scratch/router-affinity.split-20261225-1845 "$ARCH/" 2>/dev/null || true
   cp -a /scratch/active-profile.split-20261225-1845 "$ARCH/" 2>/dev/null || true
   cp -a /scratch/vitriol-preserve-* "$ARCH/" 2>/dev/null || true
   (cd "$ARCH" && find . -type f ! -name SHA256SUMS -print0 | xargs -0 sha256sum > SHA256SUMS)
   (cd "$ARCH" && sha256sum -c SHA256SUMS)
   ```
   Keep originals. Record archive path, file list, checksums and restore
   commands in a report under `.opencode/plans/`.
4. Units: keep old ones disabled/loaded as-is; do not delete unit files or
   profiles. Only operator-confirmed enable/disable changes are allowed.
5. Worktrees: leave `VITRIOL-lull`, `VITRIOL-vllm`, `VITRIOL-dreams` in place
   unless operator explicitly confirms no references; even then prefer an
   archive copy + documented restore path over removal.
6. Old research notes (including untracked `.opencode/plans/2026-12-*`) stay in
   place; inventory them only.

## Restore from archive

Archive directory contains plain copies; restore by copying files back to the
documented original path and re-running `systemctl daemon-reload` / unit
restart only in a maintenance window. Never overwrite a live file without
first saving a timestamped copy.

## Current non-engine pass status (2026-12-25 22:40 CET)

- Inventory manifest created under `/scratch/vitriol-archive/inventory-...`.
- Pre-restart state backup created at `/scratch/vitriol-preserve-20261225-223243`
  with `SHA256SUMS` before router/sidecar restarts.
- R5 archival moves **not executed** (date gate 2026-12-27 15:12 CET not yet
  reached); no worktree or config moved/deleted.
