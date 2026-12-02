import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { planPathRevert } from "./rollback.ts";
import {
  appendEntry,
  parseLedger,
  reversalEntry,
  type LedgerEntry,
} from "./ledger.ts";

// Real-git coverage (2026-12-02): the pure tests prove the DECISION; this file
// proves the DECISION actually restores files through git, with the same
// snapshot plumbing snapshot/snap.ts uses. It also pins the two refusals that
// matter operationally: a path changed since the snapshot, and a decision
// already reverted.

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function repo(): {
  dir: string;
  git: (argv: string[], env?: NodeJS.ProcessEnv) => string;
} {
  const dir = mkdtempSync(join(tmpdir(), "perpetual-git-"));
  const git = (argv: string[], env?: NodeJS.ProcessEnv) =>
    execFileSync("git", argv, { cwd: dir, env: { ...process.env, ...env } })
      .toString()
      .trim();
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "test"]);
  return { dir, git };
}

function entry(over: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    v: 1,
    seq: 1,
    ts: "2026-12-02T09:00:00.000Z",
    lap: 1,
    turn: 1,
    kind: "write",
    summary: "changed a.txt",
    paths: ["a.txt"],
    reversible: true,
    because: "test",
    operator: "unasked",
    ...over,
  };
}

describe.skipIf(!hasGit)("rollback against real git", () => {
  it("restores exactly the decision's paths from its snapshot", () => {
    const { dir, git } = repo();
    try {
      writeFileSync(join(dir, "a.txt"), "v1\n");
      writeFileSync(join(dir, "untouched.txt"), "keep\n");
      git(["add", "-A"]);
      git(["commit", "-qm", "base"]);

      // Snapshot with a throwaway index — the live plumbing, not `stash`.
      const idx = join(dir, ".tmp-index");
      git(["read-tree", "HEAD"], { GIT_INDEX_FILE: idx });
      git(["add", "-A"], { GIT_INDEX_FILE: idx });
      const tree = git(["write-tree"], { GIT_INDEX_FILE: idx });
      const sha = git(["commit-tree", tree, "-p", "HEAD", "-m", "snapshot"]);
      const ref = "refs/trismegistus/turns/smoke/1";
      git(["update-ref", ref, sha]);

      // What the loop did after the snapshot.
      writeFileSync(join(dir, "a.txt"), "v2\n");
      writeFileSync(join(dir, "untouched.txt"), "also changed\n");

      const plan = planPathRevert({
        entries: [entry({ snapshot: ref })],
        seq: 1,
        dirtyPaths: [],
      });
      if (!plan.ok) throw new Error(plan.reason);
      expect(plan.plan.argv).toEqual(["checkout", ref, "--", "a.txt"]);

      git(plan.plan.argv);
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("v1\n");
      // Scope discipline: a file the decision did not touch stays as it is.
      expect(readFileSync(join(dir, "untouched.txt"), "utf8")).toBe(
        "also changed\n",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to revert a path the operator has edited since the snapshot", () => {
    const entries = [entry({ snapshot: "refs/x" })];
    const plan = planPathRevert({ entries, seq: 1, dirtyPaths: ["a.txt"] });
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.reason).toMatch(/changed since the snapshot/);
  });

  it("a revert line makes the same decision un-revertable, and the ledger survives a disk round-trip", () => {
    const dir = mkdtempSync(join(tmpdir(), "perpetual-ledger-"));
    try {
      const entries = [entry({ snapshot: "refs/x" })];
      const rev = reversalEntry({
        entries,
        target: 1,
        now: new Date("2026-12-02T10:00:00.000Z"),
        lap: 2,
        turn: 2,
        summary: "reverted #1",
      });
      let text = "";
      for (const e of [...entries, rev]) text = appendEntry(text, e);
      const path = join(dir, "ledger.jsonl");
      writeFileSync(path, text);

      const parsed = parseLedger(readFileSync(path, "utf8"));
      expect(parsed.errors).toEqual([]);
      expect(parsed.entries).toHaveLength(2);
      expect(parsed.entries[1].refsSeq).toBe(1);

      const again = planPathRevert({
        entries: parsed.entries,
        seq: 1,
        dirtyPaths: [],
      });
      expect(again.ok).toBe(false);
      if (again.ok) return;
      expect(again.reason).toMatch(/already reverted/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
