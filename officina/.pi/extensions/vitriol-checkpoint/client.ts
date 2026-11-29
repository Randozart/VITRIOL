// vitriol-checkpoint — KV slot save/restore from the scaffold (REPORT-02 §2.2,
// step 4). The engine endpoints EXIST in this llama.cpp fork:
//   POST /slots/<id>?action=save    {"filename": "x.bin"}
//   POST /slots/<id>?action=restore {"filename": "x.bin"}
// (server-context.cpp SERVER_TASK_TYPE_SLOT_SAVE/LOAD; requires the server to
// run with --slot-save-path, which the vitriol launcher wires from
// server.slot_save_path). lull_slot_persist.py uses the same calls — this
// extension is the SCALED-side trigger: save before risky ops, restore after
// a crash instead of re-prefilling from turn 0.
//
// Pairing with the snapshot ext (step 10, git-per-turn): files are named
// turn-<n>.bin so `git ref turns/<n>` + `restore turn-<n>.bin` rewind code
// AND context to the same turn (the §2.2 pairing, now wired end to end).
//
// Layer sovereignty (Rule 2): HTTP API only — the ONLY engine surface.
// Kill switch: TRIS_NO_VITRIOL_CKPT=1. Autosave cadence: TRIS_CKPT_EVERY_TURNS.

/**
 * Result of slot-dir resolution. `dir` is null when no source matched;
 * `source` names the winning source (or the reason for the miss) so the
 * caller can warn LOUDLY instead of silently skipping (2026-11-29 leak:
 * launcher-managed profiles set no slot_save_path line and the retention
 * prunes no-opped for days — see .opencode/plans/disk-fill-investigation-2026-11-29.md).
 */
export interface SlotDirResolution {
  dir: string | null;
  source: "env" | "config-slot-save-path" | "launcher-derived" | "unresolved";
}

/**
 * Resolve the engine's slot_save_path (pure). Precedence:
 *   1. env VITRIOL_KV_DISK_DIR (operator override)
 *   2. `slot_save_path = …` line in ~/.vitriol/config (file-backed profiles)
 *   3. `launcher = <name>` line ⇒ <home>/.vitriol/checkpoints-<name> — the
 *      exact derivation scripts/vitriol:2245 uses for kintsugi/inkling
 *      profiles (VITRIOL_KINTSUGI_SLOT_DIR="$CONFIG_DIR/checkpoints-$LAUNCHER");
 *      those env names never reach the TUI process, the config line does.
 * `~` expansion covers "~/x" and "~/x " (the old regex had a stray space).
 */
export function resolveSlotSaveDir(
  env: NodeJS.ProcessEnv,
  configText: string | null,
  home: string | null,
): SlotDirResolution {
  const expand = (v: string): string =>
    v.replace(/^~\/( ?)/, `${home ?? ""}/`).replace(/\/+$/, "");
  const envDir = env.VITRIOL_KV_DISK_DIR?.trim();
  if (envDir) return { dir: expand(envDir), source: "env" };
  if (configText !== null) {
    const slotLine = configText
      .split("\n")
      .find((l) => /^\s*slot_save_path\s*=/.test(l));
    if (slotLine)
      return {
        dir: expand(slotLine.split("=")[1].trim()),
        source: "config-slot-save-path",
      };
    const launcherLine = configText
      .split("\n")
      .find((l) => /^\s*launcher\s*=/.test(l));
    if (launcherLine) {
      const name = launcherLine.split("=")[1].trim();
      if (name)
        return {
          dir: `${home ?? ""}/.vitriol/checkpoints-${name}`,
          source: "launcher-derived",
        };
    }
  }
  return { dir: null, source: "unresolved" };
}

/** Checkpoint extension config. */
export interface CkptConfig {
  enabled: boolean;
  endpoint: string; // engine base, /v1 stripped
  slot: number;
  everyTurns: number; // 0 = autosave off (manual tool still available)
  sessionDir: string; // crash marker dir (workspace-relative)
  keepTurns: number; // retention ring per session (cap-breach fix 2026-11-19)
  maxTurnGb: number; // global turn-file budget across ALL sessions (2026-11-21)
}

export function ckptConfig(env: NodeJS.ProcessEnv = process.env): CkptConfig {
  const base = (env.VITRIOL_BASE_URL?.trim() || "http://127.0.0.1:8279/v1")
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
  const every = Number(env.TRIS_CKPT_EVERY_TURNS ?? "10");
  const keep = Number(env.TRIS_CKPT_KEEP ?? "3");
  return {
    enabled: env.TRIS_NO_VITRIOL_CKPT !== "1",
    endpoint: base || "http://127.0.0.1:8279",
    slot: Number.isFinite(Number(env.TRIS_CKPT_SLOT))
      ? Math.max(0, Math.floor(Number(env.TRIS_CKPT_SLOT ?? 0)))
      : 0,
    everyTurns: Number.isFinite(every) && every >= 0 ? Math.floor(every) : 10,
    sessionDir: env.TRIS_CKPT_DIR || ".pi/ckpt",
    // 2026-11-19 cap breach: every turn file is a full ~2.5 GiB slot state in
    // slot_save_path. The engine's budget scan (server-task.cpp disk_scan)
    // counts only cache-*.bin / slot*.bin, so turn files were invisible to
    // cache_max_gb and a long session wrote hundreds of GiB. Retention ring:
    // keep the newest `keepTurns` per session, prune the rest.
    keepTurns: Number.isFinite(keep) && keep >= 1 ? Math.floor(keep) : 3,
    // 2026-11-21: the per-session ring is not a BUDGET — dead sessions each
    // keep 3 × ~2.5 GiB forever (63 GiB observed vs cache_max_gb=40). The
    // writer now enforces a global turn-file cap across every session.
    maxTurnGb: (() => {
      const gb = Number(env.TRIS_CKPT_MAX_GB ?? "8");
      return Number.isFinite(gb) && gb >= 1 ? gb : 8;
    })(),
  };
}

/** Shared filename convention (single definition: _shared/turnkeys.ts). */
import { turnFilename } from "../_shared/turnkeys.ts";
export { turnFilename };

/** URL for one slot action (validate shape before the request). */
export function slotActionUrl(
  cfg: CkptConfig,
  action: "save" | "restore",
): string {
  if (action !== "save" && action !== "restore")
    throw new Error(`bad action: ${action}`);
  return `${cfg.endpoint}/slots/${cfg.slot}?action=${action}`;
}

/** Sanitize a filename (no traversal: slashes and dot-runs cannot escape slot-save-path). */
export function safeFilename(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/\.{2,}/g, "_");
  return clean.endsWith(".bin") ? clean : `${clean}.bin`;
}

/** Parsed outcome of a save/restore call. */
export interface SlotOpResult {
  ok: boolean;
  status: number;
  filename?: string;
  nTokens?: number;
  nBytes?: number;
  tMs?: number;
  error?: string;
}

/** Pull the engine's error message out of either error body shape. Pure. */
export function engineErrorMessage(status: number, body: unknown): string {
  if (typeof body !== "object" || body === null || !("error" in body))
    return `HTTP ${status}`;
  const err = (body as { error: unknown }).error;
  if (typeof err === "string") return err || `HTTP ${status}`;
  const msg = (err as { message?: unknown } | null)?.message;
  return typeof msg === "string" && msg ? msg : `HTTP ${status}`;
}

/**
 * Interpret the engine's response. Exact shapes (verified against
 * server-task.cpp:1901-1923 to_json on a live 2026-08-29 engine):
 *   save:    {"id_slot":0,"filename":"f","n_saved":53,"n_written":53181480,"timings":{"save_ms":42.5}}
 *   restore: {...,"n_restored":N,"n_read":B,"timings":{"restore_ms":T}}
 *   error:   {"error":{"code":400,"message":"...","type":"..."}}
 * Unknown 2xx is treated as ok with no numbers — never guess values.
 */
export function parseSlotOpResponse(
  status: number,
  body: unknown,
): SlotOpResult {
  if (status >= 400)
    return { ok: false, status, error: engineErrorMessage(status, body) };
  const b = (body ?? {}) as Record<string, unknown> & {
    timings?: Record<string, unknown>;
  };
  const num = (v: unknown): number | undefined =>
    typeof v === "number" ? v : undefined;
  return {
    ok: true,
    status,
    filename: typeof b.filename === "string" ? b.filename : undefined,
    nTokens: num(b.n_saved) ?? num(b.n_restored),
    nBytes: num(b.n_written) ?? num(b.n_read),
    tMs: num(b.timings?.save_ms) ?? num(b.timings?.restore_ms),
  };
}

/** Marker file path for crash-recovery (session stem keyed, traversal-safe). */
export function markerPath(dir: string, sessionStem: string): string {
  const clean = sessionStem
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.{2,}/g, "_");
  return `${dir}/${clean}.json`;
}

/** Marker payload — written after each autosave so a restart knows what to restore. */
export interface CkptMarker {
  endpoint: string;
  slot: number;
  filename: string;
  turn: number;
  model: string;
  at: number;
}

export function encodeMarker(m: CkptMarker): string {
  return JSON.stringify(m, null, 2);
}

export function decodeMarker(text: string): CkptMarker | null {
  try {
    const m = JSON.parse(text) as CkptMarker;
    if (typeof m.filename !== "string" || typeof m.turn !== "number")
      return null;
    return m;
  } catch {
    return null;
  }
}

/**
 * Retention: which turn files to prune after a save. Pure — the caller does
 * the unlinking. Keeps the newest `keep` turns of THIS session (by turn
 * number, not mtime: a crash-back number ordering is the rewind contract),
 * never touches other sessions' files, slot snapshots, or engine spills.
 * (2026-11-19: turn files bypass the engine's cache_max_gb budget —
 * .opencode/plans/turn-checkpoint-cap-breach-2026-11-19.md — so the writer
 * enforces its own ring.)
 */
export function prunableTurnFiles(
  dirEntries: string[],
  sessionStem: string,
  keep: number,
  justSavedTurn: number,
): string[] {
  const prefix = `${sessionStem}-turn-`;
  const suffix = ".bin";
  const own: { turn: number; name: string }[] = [];
  for (const name of dirEntries) {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
    const mid = name.slice(prefix.length, -suffix.length);
    if (!/^\d+$/.test(mid)) continue;
    own.push({ turn: Number(mid), name });
  }
  // The just-saved turn is forced into the ring (it may be an old number via
  // rewind); the remaining slots go to the newest other turns.
  const others = [...new Set(own.map((o) => o.turn))]
    .filter((t) => t !== justSavedTurn)
    .sort((a, b) => b - a);
  const keepN = Math.max(1, keep);
  const keepSet = new Set([justSavedTurn, ...others.slice(0, keepN - 1)]);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const o of own) {
    if (keepSet.has(o.turn) || seen.has(o.name)) continue;
    seen.add(o.name);
    out.push(o.name);
  }
  return out;
}

/** One candidate for the global budget sweep. */
export interface TurnFileStat {
  name: string;
  size: number;
  mtimeMs: number;
}

/** A turn checkpoint filename (any session): `<stem>-turn-<N>.bin`. */
export function isTurnFile(name: string): boolean {
  return /-turn-\d+\.bin$/.test(name);
}

/**
 * Global turn-file budget (2026-11-21). Pure: returns the names to unlink,
 * oldest mtime first, until the surviving turn files fit `capBytes`.
 * Considers turn checkpoints across ALL sessions and nothing else — engine
 * spills (cache-*.bin, slot*.bin) are the engine's own cache_max_gb budget,
 * and markers are tiny. Never returns a protected name.
 */
export function overBudgetTurnFiles(
  files: ReadonlyArray<TurnFileStat>,
  capBytes: number,
  protect: ReadonlySet<string> = new Set(),
): string[] {
  const turns = files
    .filter((f) => isTurnFile(f.name) && !protect.has(f.name))
    .sort((a, b) => a.mtimeMs - b.mtimeMs);
  let total = files
    .filter((f) => isTurnFile(f.name))
    .reduce((sum, f) => sum + f.size, 0);
  const out: string[] = [];
  for (const f of turns) {
    if (total <= capBytes) break;
    out.push(f.name);
    total -= f.size;
  }
  return out;
}

/** True when a marker should be restored: same engine slot + same model. */
export function restoreIsCompatible(
  m: CkptMarker,
  currentModel: string,
): boolean {
  if (!currentModel) return true; // unknown current model — engine validates
  return m.model === currentModel; // restoring into a different model = corruption
}

/**
 * Session identity check (I5, 2026-11-11): a marker's KV blob must carry
 * THIS session's stem-encoded filename. With parallel=1 the engine slot is
 * shared and reassigned by LCP/LRU, so a foreign stem means the marker was
 * written against another session's state — restoring it would land the
 * wrong conversation's KV.
 */
export function markerMatchesSession(
  m: CkptMarker,
  sessionStem: string,
): boolean {
  return m.filename === turnFilename(m.turn, sessionStem);
}

/**
 * Peer gate (I5, 2026-11-11): when another live session shares the engine
 * (parallel=1, slot reassigned by the engine), slot 0 may hold a PEER's
 * state — saving would snapshot the wrong conversation and restoring would
 * clobber the peer's resident KV. Both directions are gated on peer count.
 */
export interface PeerGateVerdict {
  allowed: boolean;
  reason?: string;
}

export function checkpointPeerGate(livePeers: number): PeerGateVerdict {
  if (livePeers > 0) {
    return {
      allowed: false,
      reason: `${livePeers} peer session(s) live — engine slot may hold foreign state`,
    };
  }
  return { allowed: true };
}
