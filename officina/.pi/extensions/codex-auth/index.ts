// /codex-import-auth — explicit bridge from Codex CLI's ChatGPT OAuth token
// to Pi's openai-codex provider credential. Never runs implicitly; never
// prints tokens.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { importCodexAuthFiles, piAuthPath } from "./import.ts";

export default function codexAuth(pi: ExtensionAPI) {
  pi.registerCommand("codex-import-auth", {
    description:
      "Import Codex CLI ChatGPT OAuth tokens into Pi as openai-codex [--force]",
    handler: async (args, ctx) => {
      const force = args.trim().split(/\s+/).includes("--force");
      const result = importCodexAuthFiles({ force });
      if (!result.ok) {
        ctx.ui.notify(`codex auth import failed: ${result.error}`, "warning");
        return;
      }
      const target = piAuthPath();
      ctx.ui.notify(
        `codex auth imported → openai-codex in ${target} (refresh-token rotation warning: prefer one client if both refresh often)`,
        "info",
      );
    },
  });
}
