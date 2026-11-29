// Slot-dir resolution gate (2026-11-29 leak).
//
// The 2026-11-19/21 retention fixes were dead for launcher-managed
// profiles: slotSaveDir() only understood env VITRIOL_KV_DISK_DIR and the
// `slot_save_path` config line, while the kintsugi/inkling launchers derive
// the dir from `launcher = <name>` and pass it to the ENGINE only. 161 GiB
// of turn files piled up while every prune silently skipped. These tests
// pin the resolution chain and the warn-once contract.

import { describe, expect, it } from "vitest";
import { resolveSlotSaveDir } from "./client.ts";

const HOME = "/home/randozart";

describe("resolveSlotSaveDir precedence", () => {
  it("env VITRIOL_KV_DISK_DIR beats everything", () => {
    const r = resolveSlotSaveDir(
      { VITRIOL_KV_DISK_DIR: "/scratch/kvtier" },
      "slot_save_path = /somewhere/else\n",
      HOME,
    );
    expect(r).toEqual({ dir: "/scratch/kvtier", source: "env" });
  });

  it("resolves the slot_save_path config line (parity, I1)", () => {
    const cfg = "model = x\nslot_save_path = /scratch/kvtier\nmetrics = on\n";
    const r = resolveSlotSaveDir({}, cfg, HOME);
    expect(r).toEqual({
      dir: "/scratch/kvtier",
      source: "config-slot-save-path",
    });
  });

  it("expands ~/ in the config line", () => {
    const cfg = "slot_save_path = ~/kvdir\n";
    const r = resolveSlotSaveDir({}, cfg, HOME);
    expect(r.dir).toBe(`${HOME}/kvdir`);
  });

  it("derives the launcher-managed dir (2026-11-29 fix, I2)", () => {
    const cfg = "# inkling upstream\nlauncher = inkling\n";
    const r = resolveSlotSaveDir({}, cfg, HOME);
    expect(r).toEqual({
      dir: `${HOME}/.vitriol/checkpoints-inkling`,
      source: "launcher-derived",
    });
  });

  it("derives the kintsugi-reference dir from its launcher line", () => {
    const r = resolveSlotSaveDir({}, "launcher = kintsugi-reference\n", HOME);
    expect(r.dir).toBe(`${HOME}/.vitriol/checkpoints-kintsugi-reference`);
  });

  it("slot_save_path wins over launcher when both exist", () => {
    const cfg =
      "launcher = inkling\nslot_save_path = /scratch/kvtier-inkling\n";
    const r = resolveSlotSaveDir({}, cfg, HOME);
    expect(r).toEqual({
      dir: "/scratch/kvtier-inkling",
      source: "config-slot-save-path",
    });
  });

  it("unresolved when neither source exists", () => {
    const r = resolveSlotSaveDir({}, "model = x\nparallel = 1\n", HOME);
    expect(r).toEqual({ dir: null, source: "unresolved" });
  });

  it("unresolved when config is unreadable (null) and env unset", () => {
    const r = resolveSlotSaveDir({}, null, HOME);
    expect(r).toEqual({ dir: null, source: "unresolved" });
  });

  it("ignores empty launcher value", () => {
    const r = resolveSlotSaveDir({}, "launcher =\n", HOME);
    expect(r).toEqual({ dir: null, source: "unresolved" });
  });

  it("strips trailing slashes from env values", () => {
    const r = resolveSlotSaveDir(
      { VITRIOL_KV_DISK_DIR: "/scratch/kv/" },
      null,
      HOME,
    );
    expect(r.dir).toBe("/scratch/kv");
  });
});
