# Default VITRIOL profile — research (2026-12-23 19:24)

Question: what does "my default VITRIOL profile" mean today, and what is the incoherent/stale state around `kintsugi-inkling2-mini`?

## TL;DR

There is no named "default profile" in the launcher. The effective default is **whatever is in `~/.vitriol/config`** — that file drives every systemd start of `vitriol-server.service` and the single local Officina lane. As of 2026-12-23 18:23 the active config IS the `kintsugi-inkling2-mini` profile (freshly loaded and running), so the functional answer is "already running as daily driver."

The stale/incoherent parts are elsewhere: the blessed operating point, the docs, the AGENTS.md anchored summary, the profile `meta`, and the bundled profile set.

## How "default" actually works (source)

- `scripts/vitriol` — `PROFILES_DIR="${CONFIG_DIR}/profiles"` (~line 287, CONFIG_DIR=`~/.vitriol`). No `DEFAULT_PROFILE` constant anywhere; the `default` concept is the main config file.
- `scripts/vitriol:240` `config_bless()` writes `~/.vitriol/fingerprint.blessed`; `config_blessed()` at ~258 prints the blessed fingerprint and compares by exact string. Launches print `VITRIOL-FLAG-DELTA ... differs from BLESSED operating point` (~line 234).
- `scripts/vitriol:1000` `profiles_load()` — copies `${PROFILES_DIR}/${name}/config` into main `${CONFIG_FILE}` (`~/.vitriol/config`), backs up the previous config at `config.bak`, re-parses CFG_ vars, journals `load-profile`.
- `scripts/vitriol:1058` `vitriol_profile_switch()` — runs `profiles_load` then systemctl restart; `--no-restart` stages only.
- Service unit `/etc/systemd/system/vitriol-server.service` — `ExecStart=.../scripts/vitriol serve --detach` reads `~/.vitriol/config` on every start; no profile name is pinned in the unit.
- `scripts/vitriol:162` `is_kintsugi_profile()` / `is_inkling_profile()` — `launcher` / `launcher =` key decides which launcher path (`kintsugi`/`kintsugi-reference` vs `inkling` upstream vs generic native).
- The user profile `kintsugi-inkling2-mini` has **no `launcher =` key** (so it rides the generic native launcher, `$SCRIPT_DIR` / in-tree `engine/build/bin/vitriol-server`).
- `profiles/<name>/meta` is what `scripts/vitriol:1104` reads for descriptions in `profiles_list`/output. `kintsugi-inkling2-mini` has **no meta file** → shows as bare entry, no description, no created timestamp.

## Officina default settings

`~/.pi/agent/settings.json`:
- `defaultProvider = "officina"`, `defaultModel = "lapis"` — independent of which engine profile is loaded; Lapis is the hard-coded Officina local-lane id (`officina/tui/src/tui/heal.rs:586`, `mod.rs:4926`).
- `compaction.modelOverrides` pins `"llamacpp/Lapis Occultus"` and `"officina/lapis"` — Lapis-specific doc semantics.
- `cacheWarming = "streaming"` (pinned, 2026-11-16-ish).

No Officina change is required; the local lane is unchanged by the profile switch.

## Current live state (verified 2026-12-23 18:23)

- `~/.vitriol/config` == `~/.vitriol/profiles/kintsugi-inkling2-mini/config` (ub=256, context=204800, `vram_cells=131072`, `quant_mode=q4_0`, `cache_max_gb=16`, `slot_save_path=/scratch/kvtier-inkling2`, `alias=Lapis Occultus`).
- `vitriol-server.service` active, MainPID `1416586`, GPU1, in-tree binary, launch argv carries `--ubatch-size 256 --cache-ram 2048`.
- `vitriol-autosave.service` active, PID 1016901; follows new server PID; slot dir `/scratch/kvtier-inkling2`.
- `/props` n_ctx 204800, `/v1/models` [`Lapis Occultus`]; chat/tool/stream and fresh 1766-token+ fresh-byte-prompt benchmark (545 tok/s prefill, 32.7 tok/s decode) verified live.

## Stale/incoherent items (the actual work)

1. **`~/.vitriol/fingerprint.blessed`** — still holds the **upstream b12774 inkling2-mini** fingerprint (`launcher=inkling-upstream build=b12774 gpu=0,1 ctx=212992 ub=16 kv=q4_0/q4_0 split=1,3 model=Inkling-2-Mini-IQ4_NL.gguf ... 2026-11-28T14:02:31`). It predates the in-tree port (commits `76eab22`/`299e874`/`047d2de`). The new operating point differs → `VITRIOL-FLAG-DELTA differs from BLESSED operating point` on every launch. Fix: `vitriol config bless` after loading the profile, or explicitly bless the in-tree kintsugi-inkling2-mini fingerprint.
2. **AGENTS.md anchored summary** (line ~167, "Kintsugi 224K daily driver — 2026-11-27 08:27") — claims the selected profile is `kintsugi-reference-gpu1` serving Lapis on GPU1 with 229,376 tokens. Stale; the selected profile is now `kintsugi-inkling2-mini` (in-tree, 204,800, ub=256). Needs an anchored update + a new summary section for 2026-12-23.
3. **AGENTS.md hardware / 200k sections** — "Inkling context ceiling" section (2026-11-26) records the b12774 upstream profile, not the in-tree port; historical, fine to leave but worth a note that the in-tree reference is now the operating point.
4. **docs/CONFIG_REFERENCE.md** (lines ~118-123) — "Kintsugi on GPU1" section documents `kintsugi-reference-gpu1` and `kintsugi-gpu1` only; no in-tree `kintsugi-inkling2-mini`. Needs a section documenting the new default profile.
5. **Profile `meta`** — `kintsugi-inkling2-mini` has no meta file, so `profiles_list` and the load path see no description/created; consider regenerating via `config save kintsugi-inkling2-mini` or writing the meta by hand (note: `config save` overwrites the config with the current `~/.vitriol/config` and regenerates meta).
6. **Bundled profile set** (`profiles/`) — `inkling2-mini-200k-upstream` (upstream) and `kintsugi-reference-gpu1` are bundled; the in-tree kintsugi-inkling2-mini is a user profile. Decision: either keep it as a user profile (equivalent to kintsugi-reference-gpu1, which is also bundled and auto-installed to ~/.vitriol/profiles) or add it to `profiles/` as bundled. Bundled = available in repo's `profiles/` directory, `profiles_load` auto-installs it if the user didn't already have it. Bundled means it survives a fresh clone.
7. **`~/.vitriol/config.bak-pre-band256-20261223`** — rollback copy from the `ub32→256` edit; `.bak` from `profiles_load` (config.bak) also exists from 2026-12-23 — the load-time backup.
8. **`kintsugi-reference-gpu1` profile** — now the rollback profile, not the daily driver (inactive). Could be noted as superseded in the anchored summary / config reference rather than deleted.

## What "make it my daily driver" requires

- **Functional**: already done — `~/.vitriol/config` == profile, service active, alias Lapis Occultus, Officina local lane unchanged.
- **Blessed**: `~/.vitriol/fingerprint.blessed` should be re-blessed to the current fingerprint.
- **Docs/AGENTS.md**: update the anchored summary + config reference with the new default profile.
- **Meta/bundled**: regenerate `profile meta` (or add bundled profile directory for a repo-visible default).
- **Open question**: whether `kintsugi-reference-gpu1` should be preserved as a visible rollback profile (it is) and whether it should stay bundled (it's a separate operating point; likely keep).

## Note on launcher/path

The in-tree `kintsugi-inkling2-mini` profile is generic native (no `launcher =` key). The bundled/upstream `inkling2-mini-200k-upstream` profile uses `launcher = inkling` and `serve-inkling.sh` (upstream b12774). This is a genuinely different launcher; don't confuse the two as the same "default." The in-tree profile is what the user operates daily now.

## Resolution (2026-12-23 20:10)

Executed:
- `config bless` — blessed fingerprint re-pinned to the in-tree operating point
  (byte-identical to the dry-run launch fingerprint; `config blessed` reports "config matches blessed ✓").
  Previous blessed preserved at `~/.vitriol/fingerprint.blessed.bak-pre-inkling-20261223`.
- `scripts/vitriol` — `config_fingerprint` now mirrors the serve path's `kvc=`, `pr=`, `cxr=1`, `lk=`, `sm=row`, `dkv=`, `h2=`, `shard=`, `cxr=1` conditional fields so blessed-vs-launch deltas stay clean (only real differences surface).
- Profile `kintsugi-inkling2-mini/meta` written via `config save` (description + created timestamp).
- AGENTS.md — stale "Kintsugi 224K daily driver" section marked superseded; new "Inkling 2 Mini daily driver — 2026-12-23" anchored summary.
- docs/CONFIG_REFERENCE.md — new "Kintsugi on GPU1" daily-driver section; the old Kintsugi section retitled "(superseded; rollback profiles)" and its reference-gpu1 paragraph marked superseded.

Not done / deferred:
- The profile remains user-only (not bundled); the bundled set stays `inkling2-mini-200k-upstream` and `kintsugi-reference-gpu1`. Bundling would leak machine-specific paths (slot_save_path,device,context) into the repo.
- `kintsugi-reference-gpu1` preserved as the rollback profile, not deleted.
- Production unchanged (no restart); the live bin already serves the same profile, and `systemctl restart` is polkit-denied. Nothing requiring operator auth was done.
