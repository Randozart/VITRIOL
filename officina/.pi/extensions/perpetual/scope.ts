// Scope enforcement (2026-12-02) — the guardrails that are NOT prose.
//
// The PIPELINE lesson (plan §2.1): a rule that exists only in a directive rots.
// So the work order's `scope.write_paths` and `scope.forbidden` become a
// `tool_call` gate, evaluated before the tool runs.
//
// Honest limits, stated once: this is path/pattern matching, not a shell
// parser. It catches the mistakes an autonomous loop actually makes (a write
// outside scope, an accidental push, a `rm -rf`), not a determined adversary.
// Irreversible intent is ALSO fail-closed at the uncertainty modal.

export interface ScopeRules {
  writePaths: string[];
  forbidden: string[];
}

export type GateVerdict = { block: false } | { block: true; reason: string };

const ALLOW: GateVerdict = { block: false };

/** Normalise a path for comparison: no leading ./ , no duplicate slashes. */
export function normalizePath(path: string): string {
  return String(path ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/{2,}/g, "/")
    .trim();
}

/**
 * Does `path` fall inside a scope pattern? Patterns are repo-relative and may
 * end in `/**` (a subtree) — that is the only glob form the contract uses, on
 * purpose: a general glob matcher would make the scope unreadable.
 */
export function inScope(path: string, patterns: string[]): boolean {
  const p = normalizePath(path);
  if (!p) return false;
  return patterns.some((raw) => {
    const pat = normalizePath(raw);
    if (!pat) return false;
    if (pat === "." || pat === "**") return true;
    if (pat.endsWith("/**")) {
      const base = pat.slice(0, -3);
      return p === base || p.startsWith(`${base}/`);
    }
    return p === pat || p.startsWith(`${pat}/`);
  });
}

/** Command segments, so `x && git push` cannot hide behind a safe prefix. */
export function commandSegments(command: string): string[] {
  return String(command ?? "")
    .split(/&&|\|\||;|\n|\|/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** First word of a segment, minus common wrappers (`sudo`, `env VAR=1`). */
export function segmentProgram(segment: string): string {
  const words = segment.split(/\s+/);
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i += 1;
  return (words[i] ?? "").replace(/^['"]|['"]$/g, "");
}

/** Does a forbidden pattern (a phrase like "git push") match the command? */
export function matchesForbidden(
  command: string,
  forbidden: string[],
): string | null {
  const flat = String(command ?? "")
    .replace(/\s+/g, " ")
    .trim();
  for (const raw of forbidden) {
    const pat = raw.trim().replace(/\s+/g, " ");
    if (!pat) continue;
    // Phrase match on the flattened command, so `git   push` still counts.
    if (pat.includes(" ")) {
      if (flat.includes(pat)) return pat;
      continue;
    }
    // A single word must stand alone: `sudoers` is not `sudo`.
    const re = new RegExp(
      `(^|[^A-Za-z0-9_-])${pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_-]|$)`,
    );
    if (re.test(flat)) return pat;
    for (const seg of commandSegments(flat)) {
      if (segmentProgram(seg) === pat) return pat;
    }
  }
  return null;
}

/** Write targets a shell command would touch, from the obvious forms only. */
export function commandWriteTargets(command: string): string[] {
  const targets: string[] = [];
  const push = (p: string | undefined) => {
    const clean = normalizePath(String(p ?? "").replace(/^['"]|['"]$/g, ""));
    if (clean) targets.push(clean);
  };
  const text = String(command ?? "");
  for (const m of text.matchAll(
    /(?:^|\s)(?:>>?|tee\s+(?:-a\s+)?)\s*([^\s;&|]+)/g,
  ))
    push(m[1]);
  for (const m of text.matchAll(
    /\b(?:cp|mv|install|ln)\s+(?:-\S+\s+)*\S+\s+([^\s;&|]+)/g,
  ))
    push(m[1]);
  for (const m of text.matchAll(/\bdd\s+[^;&|]*of=([^\s;&|]+)/g)) push(m[1]);
  return targets;
}

/**
 * Gate one tool call.
 *
 * - write/edit/multi_edit: the target path must be inside `writePaths`;
 * - bash: no forbidden phrase, and no obvious write target outside scope.
 * A tool this gate does not understand is allowed — the scope list is a net,
 * not a sandbox, and blocking unknown tools would break the loop's own
 * bookkeeping tools.
 */
export function gateToolCall(input: {
  toolName: string;
  path?: string;
  command?: string;
  scope: ScopeRules;
}): GateVerdict {
  const tool = String(input.toolName ?? "").toLowerCase();

  if (
    tool === "write" ||
    tool === "edit" ||
    tool === "multi_edit" ||
    tool === "apply_patch"
  ) {
    const path = input.path ?? "";
    if (!path) return ALLOW;
    if (inScope(path, input.scope.writePaths)) return ALLOW;
    return {
      block: true,
      reason: `perpetual scope: "${path}" is outside the work order's write_paths (${input.scope.writePaths.join(", ") || "none"}). Ask the operator, or update the work order.`,
    };
  }

  if (tool !== "bash") return ALLOW;

  const command = input.command ?? "";
  const forbidden = matchesForbidden(command, input.scope.forbidden);
  if (forbidden) {
    return {
      block: true,
      reason: `perpetual scope: "${forbidden}" is forbidden by the work order. If it is genuinely required, ask the operator.`,
    };
  }
  for (const target of commandWriteTargets(command)) {
    if (target.startsWith("/dev/") || target.startsWith("/tmp/")) continue;
    if (inScope(target, input.scope.writePaths)) continue;
    return {
      block: true,
      reason: `perpetual scope: this command writes "${target}", outside write_paths. Scope is enforced for autonomous runs.`,
    };
  }
  return ALLOW;
}
