// Work orders (2026-12-02): the durable contract a PERPETUAL run reads.
//
// A work order is a markdown file whose front-matter is machine-controlled and
// whose body is prose for the operator. The front-matter is NOT decorative:
// `scope` is enforced at tool_call time, `guardrails` become the prompt digest,
// `done_criteria` is what "done" means, and `uncertainty`/`rollback` are the
// policies the loop follows. A guardrail that exists only as prose is how the
// PIPELINE gate rotted (see .opencode/plans/2026-12-02-0900-perpetual-mode-plan.md §2.1).
//
// Status authority: only the operator may declare a run finished or abandoned.
// The loop may move confirmed→running and running→paused. Pinned by tests.

import {
  parseFrontMatter,
  formatScalar,
  type FrontMatterValue,
} from "./frontmatter.ts";

/** Statuses, in lifecycle order. */
export const WO_STATUSES = [
  "draft",
  "confirmed",
  "running",
  "paused",
  "done",
  "abandoned",
] as const;
export type WoStatus = (typeof WO_STATUSES)[number];

export const ID_PATTERN = /^wo-\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*$/;

export const UNCERTAINTY_POLICIES = [
  "proceed-and-record",
  "ask-and-wait",
] as const;
export const ROLLBACK_GRANULARITIES = ["paths", "turn"] as const;

export interface Guardrail {
  id: string;
  statement: string;
  /** Named test that pins the guardrail (review checklist anchor). */
  pinnedBy: string;
}

export interface WorkOrder {
  wo: number;
  id: string;
  objective: string;
  status: WoStatus;
  created: string;
  scope: { writePaths: string[]; readPaths: string[]; forbidden: string[] };
  doneCriteria: string[];
  guardrails: Guardrail[];
  budget: { maxMinutes: number; maxCloudEur: number };
  uncertainty: {
    policy: (typeof UNCERTAINTY_POLICIES)[number];
    timeoutMs: number;
    irreversible: "fail-closed";
  };
  rollback: {
    policy: "propose-and-confirm";
    granularity: (typeof ROLLBACK_GRANULARITIES)[number];
  };
  /** Everything after the closing `---`, verbatim (trailing whitespace trimmed). */
  body: string;
}

export type WorkOrderParse =
  | { ok: true; order: WorkOrder; warnings: string[] }
  | { ok: false; errors: string[] };

// ── reading ────────────────────────────────────────────────────────────────

function str(v: FrontMatterValue | undefined, fallback = ""): string {
  return typeof v === "string"
    ? v
    : typeof v === "number" || typeof v === "boolean"
      ? String(v)
      : fallback;
}

function strList(v: FrontMatterValue | undefined): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

function num(v: FrontMatterValue | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function map(
  v: FrontMatterValue | undefined,
): Record<string, FrontMatterValue> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, FrontMatterValue>)
    : null;
}

/** Relative, inside the repo: no absolute paths, no `..` escapes. */
export function isRepoRelative(path: string): boolean {
  const p = path.trim();
  if (!p || p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p)) return false;
  return !p.split(/[\\/]/).includes("..");
}

function readGuardrails(v: FrontMatterValue | undefined): {
  list: Guardrail[];
  errors: string[];
} {
  const errors: string[] = [];
  if (!Array.isArray(v)) {
    if (v === undefined || v === null) return { list: [], errors };
    return { list: [], errors: ["guardrails must be a list"] };
  }
  const list: Guardrail[] = [];
  for (const [i, item] of v.entries()) {
    const m = map(item);
    if (!m) {
      errors.push(
        `guardrails[${i}] must be a mapping with id/statement/pinned_by`,
      );
      continue;
    }
    const id = str(m.id);
    const statement = str(m.statement);
    const pinnedBy = str(m.pinned_by);
    if (!id) errors.push(`guardrails[${i}].id is required`);
    if (!statement) errors.push(`guardrails[${i}].statement is required`);
    if (!pinnedBy)
      errors.push(`guardrails[${i}].pinned_by is required (name the test)`);
    list.push({ id, statement, pinnedBy });
  }
  const ids = list.map((g) => g.id).filter(Boolean);
  if (new Set(ids).size !== ids.length)
    errors.push("guardrail ids must be unique");
  return { list, errors };
}

/**
 * Parse and validate a work order. Every problem is returned, not thrown: the
 * intake dialogue shows the list and asks the operator to fix it.
 */
export function parseWorkOrder(text: string): WorkOrderParse {
  let header;
  try {
    header = parseFrontMatter(text);
  } catch (error) {
    return { ok: false, errors: [`front-matter: ${(error as Error).message}`] };
  }
  const d = header.data;
  const errors: string[] = [];
  const warnings: string[] = [];

  const id = str(d.id);
  if (!id) errors.push("id is required");
  else if (!ID_PATTERN.test(id))
    errors.push(`id must look like wo-YYYY-MM-DD-slug (got "${id}")`);

  const objective = str(d.objective).trim();
  if (!objective) errors.push("objective is required");

  const status = str(d.status) as WoStatus;
  if (!WO_STATUSES.includes(status)) {
    errors.push(
      `status must be one of ${WO_STATUSES.join(", ")} (got "${status || "missing"}")`,
    );
  }

  const created = str(d.created);
  if (!created) errors.push("created is required (ISO 8601)");
  else if (Number.isNaN(Date.parse(created)))
    errors.push(`created is not a date: "${created}"`);

  const scopeMap = map(d.scope);
  const writePaths = strList(scopeMap?.write_paths);
  const readPaths = strList(scopeMap?.read_paths) ?? [];
  const forbidden = strList(scopeMap?.forbidden);
  if (!scopeMap) errors.push("scope is required");
  if (!writePaths || writePaths.length === 0)
    errors.push("scope.write_paths must be a non-empty list");
  if (!forbidden)
    errors.push("scope.forbidden must be a list (it may be empty, but say so)");
  for (const p of [...(writePaths ?? []), ...readPaths]) {
    if (!isRepoRelative(p))
      errors.push(`scope path must be repo-relative: "${p}"`);
  }

  const doneCriteria = strList(d.done_criteria);
  if (!doneCriteria || doneCriteria.length === 0)
    errors.push("done_criteria must be a non-empty list");

  const guardrails = readGuardrails(d.guardrails);
  errors.push(...guardrails.errors);

  const budgetMap = map(d.budget) ?? {};
  const maxMinutes = num(budgetMap.max_minutes, 0);
  const maxCloudEur = num(budgetMap.max_cloud_eur, 0);
  if (maxMinutes < 0)
    errors.push("budget.max_minutes must be >= 0 (0 = unbounded)");
  if (maxCloudEur < 0)
    errors.push("budget.max_cloud_eur must be >= 0 (0 = unbounded)");

  const uncMap = map(d.uncertainty) ?? {};
  const policy = str(
    uncMap.policy,
    "proceed-and-record",
  ) as WorkOrder["uncertainty"]["policy"];
  if (!UNCERTAINTY_POLICIES.includes(policy)) {
    errors.push(
      `uncertainty.policy must be one of ${UNCERTAINTY_POLICIES.join(", ")}`,
    );
  }
  const timeoutMs = num(uncMap.timeout_ms, 600_000);
  if (timeoutMs <= 0) errors.push("uncertainty.timeout_ms must be > 0");

  const rollMap = map(d.rollback) ?? {};
  const granularity = str(
    rollMap.granularity,
    "paths",
  ) as WorkOrder["rollback"]["granularity"];
  if (!ROLLBACK_GRANULARITIES.includes(granularity)) {
    errors.push(
      `rollback.granularity must be one of ${ROLLBACK_GRANULARITIES.join(", ")}`,
    );
  }

  if (errors.length > 0) return { ok: false, errors };

  if (!strList(d.scope && map(d.scope)?.read_paths)) {
    warnings.push(
      "scope.read_paths is missing — defaulting to the whole repo (read-only)",
    );
  }
  if ((guardrails.list.length ?? 0) === 0) {
    warnings.push(
      "no guardrails declared — the loop will run without a stated contract",
    );
  }

  const wo = num(d.wo, 1);
  return {
    ok: true,
    warnings,
    order: {
      wo,
      id,
      objective,
      status,
      created,
      scope: { writePaths: writePaths!, readPaths, forbidden: forbidden ?? [] },
      doneCriteria: doneCriteria!,
      guardrails: guardrails.list,
      budget: { maxMinutes, maxCloudEur },
      uncertainty: { policy, timeoutMs, irreversible: "fail-closed" },
      rollback: { policy: "propose-and-confirm", granularity },
      body: header.body,
    },
  };
}

// ── writing ────────────────────────────────────────────────────────────────

const q = formatScalar;

/**
 * Render a work order. Key order is canonical so a diff shows only real
 * changes (an operator reading a work-order PR should see the contract, not
 * key churn).
 */
export function serializeWorkOrder(order: WorkOrder): string {
  const lines = [
    "---",
    `wo: ${q(order.wo)}`,
    `id: ${q(order.id)}`,
    `objective: ${q(order.objective)}`,
    `status: ${q(order.status)}`,
    `created: ${q(order.created)}`,
    "scope:",
    `  write_paths: ${JSON.stringify(order.scope.writePaths)}`,
    `  read_paths: ${JSON.stringify(order.scope.readPaths)}`,
    `  forbidden: ${JSON.stringify(order.scope.forbidden)}`,
    "done_criteria:",
    ...order.doneCriteria.map((c) => `  - ${q(c)}`),
    ...(order.guardrails.length === 0
      ? ["guardrails: []"]
      : [
          "guardrails:",
          ...order.guardrails.flatMap((g) => [
            `  - id: ${q(g.id)}`,
            `    statement: ${q(g.statement)}`,
            `    pinned_by: ${q(g.pinnedBy)}`,
          ]),
        ]),
    "budget:",
    `  max_minutes: ${q(order.budget.maxMinutes)}`,
    `  max_cloud_eur: ${q(order.budget.maxCloudEur)}`,
    "uncertainty:",
    `  policy: ${q(order.uncertainty.policy)}`,
    `  timeout_ms: ${q(order.uncertainty.timeoutMs)}`,
    `  irreversible: ${q(order.uncertainty.irreversible)}`,
    "rollback:",
    `  policy: ${q(order.rollback.policy)}`,
    `  granularity: ${q(order.rollback.granularity)}`,
    "---",
    "",
    order.body.trim(),
    "",
  ];
  return lines.join("\n");
}

/** Deterministic id from a clock + slug (no randomness: reproducible in tests). */
export function workOrderId(now: Date, slug: string): string {
  const date = now.toISOString().slice(0, 10);
  const clean = slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `wo-${date}-${clean || "task"}`;
}

/** A fresh draft — status is ALWAYS draft; arming is a separate operator act. */
export function newWorkOrder(input: {
  objective: string;
  now?: Date;
  slug?: string;
  wo?: number;
  writePaths?: string[];
  readPaths?: string[];
  forbidden?: string[];
  doneCriteria?: string[];
  guardrails?: Guardrail[];
  maxMinutes?: number;
  policy?: WorkOrder["uncertainty"]["policy"];
  body?: string;
}): WorkOrder {
  const now = input.now ?? new Date();
  const objective = input.objective.trim();
  return {
    wo: input.wo ?? 1,
    id: workOrderId(now, input.slug ?? objective),
    objective,
    status: "draft",
    created: now.toISOString(),
    scope: {
      writePaths: input.writePaths ?? ["."],
      readPaths: input.readPaths ?? ["."],
      forbidden: input.forbidden ?? [],
    },
    doneCriteria: input.doneCriteria ?? [
      "the operator reads the final diff and accepts it",
    ],
    guardrails: input.guardrails ?? [],
    budget: { maxMinutes: input.maxMinutes ?? 0, maxCloudEur: 0 },
    uncertainty: {
      policy: input.policy ?? "proceed-and-record",
      timeoutMs: 600_000,
      irreversible: "fail-closed",
    },
    rollback: { policy: "propose-and-confirm", granularity: "paths" },
    body:
      input.body ??
      "## Intent\n\n## Edge cases considered\n\n## Assumptions\n\n## Out of scope\n",
  };
}

// ── status authority ───────────────────────────────────────────────────────

export type Actor = "operator" | "loop";

/**
 * Who may move a work order where. The loop can start the run and pause it;
 * it can NEVER declare the work done or abandoned — that is the operator's
 * judgement, and the one rule that keeps "done" honest.
 */
export function canTransition(
  from: WoStatus,
  to: WoStatus,
  actor: Actor,
): boolean {
  if (from === to) return false;
  if (to === "draft") return false;
  // A DRAFT can only ever become confirmed — that act IS the confirm gate.
  // Letting a path jump straight to running would bypass the dialog the whole
  // feature is built around (found by index.test.ts "refuses to run a draft").
  if (from === "draft") return actor === "operator" && to === "confirmed";
  if (actor === "operator") {
    if (to === "running" && (from === "confirmed" || from === "paused")) return true;
    if (to === "paused" && from === "running") return true;
    if (to === "done" || to === "abandoned") return true;
    return false;
  }
  if (from === "confirmed" && to === "running") return true;
  if (from === "running" && to === "paused") return true;
  if (from === "paused" && to === "running") return true;
  return false;
}

/** The loop's own prompt digest: ≤ 6 lines, stable for the whole run. */
export function guardrailDigest(order: WorkOrder, maxLines = 6): string {
  const bits: string[] = [];
  bits.push(`objective: ${order.objective}`);
  bits.push(`scope: ${order.scope.writePaths.join(", ")}`);
  if (order.scope.forbidden.length)
    bits.push(`forbidden: ${order.scope.forbidden.join(", ")}`);
  for (const g of order.guardrails) bits.push(`${g.id}: ${g.statement}`);
  const kept = bits.slice(0, maxLines);
  if (bits.length > kept.length)
    kept.push(`(+${bits.length - kept.length} more in the work order)`);
  return kept.join("\n");
}
