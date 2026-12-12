import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { decodeBandRows, fireLoad, fmtRate, fmtTokens } from "./decode.ts";
import { RAMPS, renderGauge } from "./braille.ts";
import {
  getEngineSnapshot,
  onEngineUpdate,
  startEnginePolling,
} from "../_shared/engine.ts";
import { getVitriolLogSnapshot } from "../_shared/vitriol-log.ts";
import {
  engineRowsVisible,
  telemetryScope,
  type TelemetryScope,
} from "../_shared/telemetry-scope.ts";
import { publishSlot, setBandUi } from "../_shared/band.ts";

// vitriol-decode — live engine telemetry below the editor (2026-08-31).
//
// First-Party Mandate standing requirement (AGENTS.md 2026-08-31, owner):
// the cockpit shows live decode progress — streamed tokens, t/s, slot
// state — so the VITRIOL TUI is never needed to see how far along the
// local agent is. This widget polls the engine's /metrics (cumulative
// counters, fork names verified 2026-08-29) and /slots (slot busy state),
// deltas them locally, and renders a Crush-grade status bar below the
// editor. Generic agents show a spinner; we show ENGINE TRUTH.
//
// 2026-09-01: restored to belowEditor after the sidebar experiment —
// live gauges belong next to the composer (owner decision). The sidebar
// keeps the precise eng/ing numbers (session-panel); gauges here,
// numbers there.
//
// Kill switch: VITRIOL_DECODE_WIDGET=0 (Rule 15). Poll interval:
// VITRIOL_DECODE_POLL_MS (default 700). Engine endpoint: VITRIOL_BASE_URL
// (default http://127.0.0.1:8279, same env the bridge and tris use).
//
// Never throws, never blocks the agent loop (observability contract,
// same discipline as _shared/events.ts). Widget renders "engine down"
// honestly instead of going silent.

export default function (pi: ExtensionAPI) {
  if (process.env.VITRIOL_DECODE_WIDGET === "0") return; // Rule 15

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- ui is ctx-bound; typed loosely here, set in session_start
  let ui: any = null;
  let sessionDir = "";
  /** Which facts this session's own provider produces (2026-11-16). */
  let scope: TelemetryScope = "none";

  const render = () => {
    if (!ui) return;
    // Only an engine-scoped session shows engine truth (2026-11-16): a cloud
    // session used to render the workshop's tok/s and flames.
    if (!engineRowsVisible(scope)) {
      publishSlot("vitriol-decode", { zone: "telemetry", lines: null });
      return;
    } // no session context yet; engine updates render once bound
    const last = getEngineSnapshot();
    // Machine-readable fire load for the Rust TUI's composer flames (owner
    // request 2026-09-02). Raw number, no styling — the TUI parses it and
    // filters the widget from display. Emitted even when the engine is
    // down (FIRE 0.000) so the flames fade out honestly. The JS UI's own
    // flames never materialized; this line only matters across RPC.
    if (process.env.OFFICINA_FIRE !== "0") {
      const load = fireLoad({
        up: last.up,
        busy: last.busy,
        slotCount: last.slots.length,
        tps: last.delta.tps,
        ingestTps: last.ingest.tps,
        gpuLoad: last.gpuLoad,
      });
      ui.setWidget("engine-fire", [`FIRE ${load.toFixed(3)}`], {
        placement: "belowEditor",
      });
    }
    if (!last.up) {
      // ONE atomic publish (2026-12-12): the old path cleared the progress row
      // and then set the state row in two separate RPC messages, so an
      // intermediate assembly (with the row missing) could be rendered. Engine
      // down is one of the closed urgent cases, so it never waits for the
      // identity settle either.
      const down = decodeBandRows(false, []);
      setBandUi(ui);
      publishSlot("vitriol-decode", {
        zone: "primary",
        priority: 1,
        maxLines: 1,
        urgent: true,
        lines: down.state,
      });
      return;
    }
    // Vitriolum visual language (matches the engine TUI): slot capacity on
    // the white→yellow→orange→red ramp, decode activity on the
    // teal→green→cyan ramp, idle rendered on the mercury ramp.
    // Busy truth is TWO-source (2026-08-31 bugfix): slot is_processing
    // flags AND token movement — see busySlots() in decode.ts.
    // renderGauge delegates to the Rust addon when built (same output).
    const busy = last.busy;
    const total = Math.max(last.slots.length, busy, 1);
    const decoding = last.delta.tps > 0 || busy > 0;
    const slotGauge = renderGauge(RAMPS.capacity, busy / total, 10);
    const ratio = Math.min(1, last.delta.tps / 25); // ramp saturates at 25 tok/s
    const tpsGauge = renderGauge(
      decoding ? RAMPS.activity : RAMPS.mercury,
      decoding ? Math.max(0.08, ratio) : 0.08,
      10,
    );
    const line1 =
      `◈ VITRIOL  ${slotGauge} slots ${busy}/${total}` +
      `   ${tpsGauge} ${decoding ? `${fmtRate(last.delta.tps)} tok/s` : "idle"}` +
      `   ·  ${fmtTokens(last.total)} decoded this boot`;
    const log = getVitriolLogSnapshot();
    const logFresh = log && log.ageMs < 10_000 && log.task != null;
    let logLine = "";
    if (logFresh && log) {
      if (log.phase === "prefill") {
        logLine =
          `◈ log  task ${log.task} · prefill ${log.progress != null ? Math.round(log.progress * 100) + "%" : "?"}` +
          ` (${log.promptTokens ?? "?"} tok) · ${log.prefillTps != null ? log.prefillTps.toFixed(0) : "?"} t/s`;
      } else if (log.phase === "decode") {
        logLine =
          `◈ log  task ${log.task} · ${log.generated ?? "?"} gen · ${log.tg != null ? log.tg.toFixed(1) : "?"} t/s` +
          `${log.tg3s != null ? ` (3s ${log.tg3s.toFixed(1)})` : ""}` +
          `${log.draftAcceptance != null ? ` · accept ${(log.draftAcceptance * 100).toFixed(0)}%` : ""}`;
      } else if (log.phase === "done") {
        logLine =
          `◈ log  task ${log.task} · done` +
          `${log.evalTps != null ? ` · ${log.evalTps.toFixed(1)} t/s` : ""}` +
          `${log.draftAcceptance != null ? ` · accept ${(log.draftAcceptance * 100).toFixed(0)}%` : ""}`;
      }
    }
    const line2 = logLine || (sessionDir ? `◈ ${sessionDir}` : "");
    const rpc =
      last.rpc.length > 0
        ? `   ·  rpc ${last.rpc.map((s) => s.split(":")[0]).join(",")}`
        : "";
    const lines = [line1 + rpc];
    if (line2) lines.push(line2);
    const rows = decodeBandRows(true, lines);
    setBandUi(ui);
    // ONE atomic publish (2026-12-12): a tier flip is a slot replace, not a
    // clear followed by a set in two separate messages.
    publishSlot("vitriol-decode", {
      zone: "telemetry",
      priority: 1,
      maxLines: 2,
      lines: rows.progress,
    });
  };

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return; // print/JSON mode: nothing to decorate
    ui = ctx.ui;
    sessionDir = ctx.cwd;
    scope = telemetryScope(ctx.model?.provider, ctx.model?.id);
    try {
      // terminal tab / window title: workshop + which folder
      const title = `officina · ${ctx.cwd.replace(/^\/home\/[^/]+/, "~")}`;
      ctx.ui.setTitle?.(title);
    } catch {
      // title is decoration, never load-bearing
    }
    if (engineRowsVisible(scope)) startEnginePolling();
    onEngineUpdate(render);
    render();
  });

  // Switching model changes which facts belong to this session.
  pi.on("model_select", (event) => {
    const m = (event as { model?: { id?: string; provider?: string } }).model;
    scope = telemetryScope(m?.provider, m?.id);
    if (engineRowsVisible(scope)) startEnginePolling();
    render();
  });
}
