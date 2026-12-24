// AGENTS.md aware (2026-11-14; rewritten 2026-12-24 as the system-prompt
// policy owner). pi injects every discovered AGENTS.md/CLAUDE.md into the
// system prompt's project_context section; this extension caps or removes
// that context per mode:
//   compact (default) — long files become a deterministic headings+bullets
//     digest plus a pointer to the full file on disk
//   full — pi's native context untouched
//   off — project_context removed
// The transform depends only on (path, content, cap), so an unchanged file
// yields a byte-identical section and no prefix-cache invalidation.
//
// Kill switch: OFFICINA_NO_AGENTS_MD=1 (extension does nothing = pi native).
// Tuning: OFFICINA_AGENTS_MODE (compact|full|off),
// OFFICINA_AGENTS_DIGEST_CHARS (per-file cap, default 6000),
// OFFICINA_AGENTS_FILES (colon-separated paths for /agents-md display).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  applyAgentsMode,
  buildDigest,
  compactFile,
  digestSummary,
  loadAgentsFiles,
  normalizeAgentsMode,
  type AgentsMode,
} from "./discovery.ts";

export default function (pi: ExtensionAPI) {
  if (process.env.OFFICINA_NO_AGENTS_MD === "1") return;

  let mode: AgentsMode = normalizeAgentsMode(process.env.OFFICINA_AGENTS_MODE);
  let cwd = process.cwd();

  const maxChars = (): number =>
    Number(process.env.OFFICINA_AGENTS_DIGEST_CHARS) || 6000;

  pi.on("session_start", (_event, ctx) => {
    const sessionCwd = (ctx as { cwd?: string }).cwd;
    if (sessionCwd) cwd = sessionCwd;
  });

  // pi rebuilds project_context from the returned systemPromptOptions after the
  // handler chain; mutating contextFiles here is the documented hook.
  pi.on("before_agent_start", (event) => {
    const options = (
      event as { systemPromptOptions?: { contextFiles?: unknown } }
    ).systemPromptOptions;
    if (!options || !Array.isArray(options.contextFiles)) return;
    const files = options.contextFiles as { path: string; content: string }[];
    options.contextFiles = applyAgentsMode(files, mode, maxChars());
  });

  pi.registerCommand("agents-md", {
    description:
      "Show or set how Officina feeds AGENTS.md to the model (mode compact|full|off)",
    handler: async (args, ctx) => {
      const parts = String(args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (parts[0] === "mode") {
        const next = parts[1]?.toLowerCase();
        if (next === "compact" || next === "full" || next === "off") {
          mode = next;
          ctx.ui?.notify?.(
            `AGENTS.md mode: ${mode} (applies from the next turn)`,
            "info",
          );
          return;
        }
        ctx.ui?.notify?.(
          `AGENTS.md mode: ${mode} (use /agents-md mode compact|full|off)`,
          "info",
        );
        return;
      }
      if (parts[0] === "compact" || parts[0] === "full" || parts[0] === "off") {
        mode = parts[0];
        ctx.ui?.notify?.(
          `AGENTS.md mode: ${mode} (applies from the next turn)`,
          "info",
        );
        return;
      }
      const cap = maxChars();
      const files = loadAgentsFiles(cwd);
      const built = buildDigest(files, { maxChars: cap, cwd });
      const shown = applyAgentsMode(
        files.map((f) => ({ path: f.path, content: f.text })),
        mode,
        cap,
      );
      const lines = [
        `mode=${mode} cap=${cap} · ${digestSummary(files, built.rules, built.text.length)}`,
        ...files.map((f) => {
          const after = shown.find((s) => s.path === f.path);
          const seen = after ? after.content.length : 0;
          return `- ${f.path}: ${f.text.length} chars on disk → ${seen} chars in prompt`;
        }),
        "",
        mode === "compact" && files[0]
          ? compactFile(files[0].text, files[0].path, cap)
          : built.text,
      ];
      ctx.ui?.notify?.(lines.join("\n"), "info");
    },
  });
}
