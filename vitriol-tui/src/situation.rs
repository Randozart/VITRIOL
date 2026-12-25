//! Pure derivation of the operator-facing "situation" summary and warnings.
//!
//! The Dashboard and `vitrol-tui --dump` both render from these functions so
//! live token values, per-engine totals, pool sums and warnings cannot drift
//! between the interactive and scriptable views.

use crate::model::{
    EngineSnapshot, GpuProcess, GpuSnapshot, MetricsTotals, SlotSnapshot, Snapshot,
};

/// Slot phase shown by the btop-style Dashboard and focus pane.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SlotPhase {
    Idle,
    Prefill,
    Decode,
}

/// Phase of one slot; `Prefill` while processing before first decoded token.
pub fn slot_phase(slot: &SlotSnapshot) -> SlotPhase {
    if !slot.is_processing {
        return SlotPhase::Idle;
    }
    if slot.is_prompt_eval() {
        SlotPhase::Prefill
    } else {
        SlotPhase::Decode
    }
}

/// Rate (t/s) represented by a slot's recent-history sparkline.
/// Prefill uses prompt tps, decode uses decode tps, idle is zero.
pub fn slot_rate(slot: &SlotSnapshot) -> f64 {
    match slot_phase(slot) {
        SlotPhase::Prefill => slot.prompt_tps.unwrap_or(0.0),
        SlotPhase::Decode => slot.decode_tps.unwrap_or(0.0),
        SlotPhase::Idle => 0.0,
    }
}

/// Phase-appropriate progress bar for an active slot.
#[derive(Debug, Clone, Copy, PartialEq)]
#[allow(dead_code)] // retained compatibility helper for external callers
pub struct SlotBar {
    /// Fill ratio in `0..1`.
    pub ratio: f64,
    /// Percentage in `0..100`.
    pub percent: f64,
    /// Label (`pre` for prefill progress, `ctx` for decode context fill).
    pub label: &'static str,
}

/// Context-fill fraction (0..1) for a slot, using the slot window when present.
pub fn slot_context_ratio(engine: &EngineSnapshot, slot: &SlotSnapshot) -> Option<f64> {
    if let Some(ratio) = slot.context_percent() {
        return Some(ratio);
    }
    let window = slot.n_ctx.or(engine.gen.n_ctx).filter(|w| *w > 0)?;
    Some((slot.filled? as f64 / window as f64).clamp(0.0, 1.0))
}

/// Return the one progress bar shown on an active slot row.
#[allow(dead_code)] // retained compatibility helper for external callers
pub fn slot_bar(engine: &EngineSnapshot, slot: &SlotSnapshot) -> Option<SlotBar> {
    match slot_phase(slot) {
        SlotPhase::Idle => None,
        SlotPhase::Prefill => {
            let ratio = slot.prefill_percent().unwrap_or(0.0).clamp(0.0, 1.0);
            Some(SlotBar {
                ratio,
                percent: ratio * 100.0,
                label: "pre",
            })
        }
        SlotPhase::Decode => {
            let ratio = slot_context_ratio(engine, slot).unwrap_or(0.0);
            Some(SlotBar {
                ratio,
                percent: ratio * 100.0,
                label: "ctx",
            })
        }
    }
}

/// Compact human token count (`998`, `137.7k`, `3.21M`, `1.20G`).
pub fn compact_count(value: u64) -> String {
    if value < 1_000 {
        return value.to_string();
    }
    if value < 1_000_000 {
        return format!("{:.1}k", value as f64 / 1_000.0);
    }
    if value < 1_000_000_000 {
        return format!("{:.2}M", value as f64 / 1_000_000.0);
    }
    format!("{:.2}G", value as f64 / 1_000_000_000.0)
}

/// Engine header completed-totals summary for the visual Dashboard.
pub fn compact_done_label(engine: &EngineSnapshot, short: bool) -> String {
    if !engine.gen.up {
        return "done —".into();
    }
    let done = EngineDone::from_totals(&engine.gen.totals);
    let new = compact_count(done.prompt_new);
    let cache = compact_count(done.prompt_cached);
    let gen = compact_count(done.generated);
    if short {
        let hit = done
            .cache_hit_pct
            .map_or_else(|| "—".into(), |p| format!("{p:.0}%"));
        return format!("D {new}/{cache}/{gen} {hit}");
    }
    let mut text = format!("done {new} new · {cache} cache · {gen} gen");
    if let Some(hit) = done.cache_hit_pct {
        text.push_str(&format!(" · {hit:.0}% hit"));
    }
    if let Some(ttft) = done.ttft_mean_s {
        text.push_str(&format!(" · TTFT {ttft:.1}s"));
    }
    text
}

/// Live (in-progress) token state for one engine, derived from `/slots` and
/// that engine's live `/metrics` gauges.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct EngineNow {
    pub active_slots: usize,
    pub prefill_slots: usize,
    pub decode_slots: usize,
    pub prompt_new: u64,
    pub prompt_cached: u64,
    pub prompt_total: u64,
    pub prompt_inflight: u64,
    pub prefill_tps: f64,
    pub decode_tps: f64,
    pub generated: u64,
}

/// Completed (`/metrics` boundary-flushed) totals for one engine.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct EngineDone {
    pub prompt_new: u64,
    pub prompt_cached: u64,
    pub generated: u64,
    pub cache_hit_pct: Option<f64>,
    pub ttft_mean_s: Option<f64>,
}

/// Pool aggregate computed by summing per-engine values (never by reading the
/// router's flattened `/metrics`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PoolNow {
    pub engines_up: usize,
    pub engines_total: usize,
    pub active_slots: usize,
    pub total_slots: usize,
    pub prefill_slots: usize,
    pub decode_slots: usize,
    pub prefill_tps: f64,
    pub decode_tps: f64,
    pub prompt_inflight: u64,
    pub generated: u64,
}

impl EngineNow {
    /// Derive live counts/rates from active slots and live gauges.
    pub fn from_engine(engine: &EngineSnapshot) -> Self {
        let mut now = Self::default();
        for slot in engine.gen.slots.iter().filter(|s| s.is_processing) {
            now.active_slots += 1;
            if slot.is_prompt_eval() {
                now.prefill_slots += 1;
                now.prompt_new += slot.prompt_processed.unwrap_or(0);
                now.prompt_cached += slot.prompt_cached.unwrap_or(0);
                now.prompt_total += slot.prompt_total.or(slot.filled).unwrap_or(0);
                now.prefill_tps += slot.prompt_tps.unwrap_or(0.0);
            } else {
                now.decode_slots += 1;
                now.generated += slot.n_decoded;
                now.decode_tps += slot.decode_tps.unwrap_or(0.0);
            }
        }
        now.prompt_inflight = engine.gen.totals.prompt_tokens_inflight;
        if now.prompt_inflight == 0 {
            now.prompt_inflight = now.prompt_new;
        }
        now.use_live_gauges(&engine.gen.totals);
        now
    }

    fn use_live_gauges(&mut self, totals: &MetricsTotals) {
        if self.prefill_slots > 0 && totals.prompt_live_tps > 0.0 {
            self.prefill_tps = totals.prompt_live_tps;
        }
        if self.decode_slots > 0 && totals.decode_live_tps > 0.0 {
            self.decode_tps = totals.decode_live_tps;
        }
    }
}

impl EngineDone {
    /// Derive completed counters from one engine's `/metrics` totals.
    pub fn from_totals(totals: &MetricsTotals) -> Self {
        let seen = totals
            .prompt_tokens_total
            .saturating_add(totals.prompt_tokens_cached_total);
        let cache_hit_pct =
            (seen > 0).then(|| 100.0 * totals.prompt_tokens_cached_total as f64 / seen as f64);
        Self {
            prompt_new: totals.prompt_tokens_total,
            prompt_cached: totals.prompt_tokens_cached_total,
            generated: totals.tokens_predicted_total,
            cache_hit_pct,
            ttft_mean_s: totals.ttft_mean_seconds(),
        }
    }
}

impl PoolNow {
    /// Sum per-engine live values across all engines in the snapshot.
    pub fn from_snapshot(snapshot: &Snapshot) -> Self {
        let mut pool = Self {
            engines_total: snapshot.engines.len(),
            ..Default::default()
        };
        for engine in &snapshot.engines {
            let now = EngineNow::from_engine(engine);
            if engine.gen.up {
                pool.engines_up += 1;
            }
            pool.active_slots += now.active_slots;
            pool.total_slots += engine.gen.slots.len();
            pool.prefill_slots += now.prefill_slots;
            pool.decode_slots += now.decode_slots;
            pool.prefill_tps += now.prefill_tps;
            pool.decode_tps += now.decode_tps;
            pool.prompt_inflight += now.prompt_inflight;
            pool.generated += now.generated;
        }
        pool
    }
}

/// Phase label and count summary for one slot row.
pub fn slot_line(engine: &EngineSnapshot, slot: &SlotSnapshot) -> String {
    let window = slot
        .n_ctx
        .or(engine.gen.n_ctx)
        .map_or_else(|| "—".into(), |v| v.to_string());
    let task = slot
        .id_task
        .map_or_else(|| format!("#{}", slot.id), |id| format!("task {}", id));
    if !slot.is_processing {
        let filled = slot.filled.map_or_else(|| "—".into(), |v| v.to_string());
        return format!("slot{} {task} · idle · {filled}/{window} filled", slot.id);
    }
    if slot.is_prompt_eval() {
        let total = slot.prompt_total.or(slot.filled).unwrap_or(0);
        let pct = slot.prefill_percent().map_or(0.0, |p| 100.0 * p);
        return format!(
            "slot{} {task} · prefill {pct:.0}% · {}/{} new · {} cached · {:.0} t/s",
            slot.id,
            slot.prompt_processed.unwrap_or(0),
            total,
            slot.prompt_cached.unwrap_or(0),
            slot.prompt_tps.unwrap_or(0.0)
        );
    }
    let ctx = slot
        .context_percent()
        .map_or_else(String::new, |p| format!(" · {:.0}% ctx", 100.0 * p));
    format!(
        "slot{} {task} · decode {} gen · {:.1} t/s{ctx}",
        slot.id,
        slot.n_decoded,
        slot.decode_tps.unwrap_or(0.0)
    )
}

/// One-line live ("Now") summary for an engine.
pub fn now_line(engine: &EngineSnapshot) -> String {
    let now = EngineNow::from_engine(engine);
    if now.active_slots == 0 {
        return "Now    idle".into();
    }
    let mut parts = Vec::new();
    if now.prefill_slots > 0 {
        parts.push(format!(
            "prefill {} new + {} cached · {:.0} t/s",
            now.prompt_new, now.prompt_cached, now.prefill_tps
        ));
    }
    if now.decode_slots > 0 {
        parts.push(format!(
            "decode {} gen · {:.1} t/s",
            now.generated, now.decode_tps
        ));
    }
    format!("Now    {}", parts.join(" · "))
}

/// One-line completed ("Done") summary for an engine.
pub fn done_line(engine: &EngineSnapshot) -> String {
    if !engine.gen.up {
        return "Done   —".into();
    }
    let done = EngineDone::from_totals(&engine.gen.totals);
    let hit = done
        .cache_hit_pct
        .map_or_else(|| "cache hit —".into(), |p| format!("cache hit {p:.0}%"));
    format!(
        "Done   {} new + {} cached prompt · {} generated · {hit}",
        done.prompt_new, done.prompt_cached, done.generated
    )
}

/// Detail line kept from the old Decode card (TTFT / draft / restore / KV I/O).
pub fn detail_line(engine: &EngineSnapshot) -> Option<String> {
    let mut parts = Vec::new();
    let done = EngineDone::from_totals(&engine.gen.totals);
    if let Some(ttft) = done.ttft_mean_s {
        parts.push(format!("TTFT mean {ttft:.2}s"));
    }
    if let Some(acceptance) = engine.gen.draft.and_then(|d| d.acceptance_rate()) {
        parts.push(format!("Draft acc. {:.0}%", 100.0 * acceptance));
    }
    if let Some(restore) = engine.gen.restores.last() {
        parts.push(format!(
            "Restore slot {} · {} tok · {:.2}s",
            restore.slot,
            restore.tokens,
            restore.milliseconds / 1000.0
        ));
    }
    if let Some(io) = &engine.gen.checkpoint_io {
        parts.push(format!(
            "KV I/O {} s{} · {:.1} MiB · {:.2}s",
            io.operation,
            io.slot,
            io.bytes as f64 / (1024.0 * 1024.0),
            io.milliseconds / 1000.0
        ));
    }
    if let Some(request) = engine.gen.completed_requests.first() {
        parts.push(format!(
            "Last task s{} · {} · {} new · {} cached",
            request.slot,
            request.task,
            request
                .prompt_tokens
                .map_or_else(|| "—".into(), |n| n.to_string()),
            request
                .cached_tokens
                .map_or_else(|| "—".into(), |n| n.to_string())
        ));
    }
    (!parts.is_empty()).then(|| format!("Detail {}", parts.join(" · ")))
}

/// Exact focus-pane lines (slot, prompt, done, placement/restore) for a
/// selected engine/slot. Short enough to wrap into four compact lines.
pub fn focus_lines(
    engine: &EngineSnapshot,
    slot: &SlotSnapshot,
    snapshot: &Snapshot,
) -> Vec<String> {
    let mut lines = vec![
        focus_slot_line(engine, slot),
        focus_slot_prompt_line(engine, slot),
        focus_done_line(engine),
    ];
    if let Some(extra) = focus_extra_line(engine, snapshot) {
        lines.push(extra);
    }
    lines
}

fn focus_slot_line(engine: &EngineSnapshot, slot: &SlotSnapshot) -> String {
    let task = slot.id_task.map_or_else(|| "—".into(), |id| id.to_string());
    let window = slot
        .n_ctx
        .or(engine.gen.n_ctx)
        .map_or_else(|| "—".into(), |v| v.to_string());
    let filled = slot.filled.map_or_else(|| "—".into(), |v| v.to_string());
    match slot_phase(slot) {
        SlotPhase::Idle => format!("idle · task {task} · filled {filled}/{window}"),
        SlotPhase::Prefill => {
            let pct = slot.prefill_percent().map_or(0.0, |p| 100.0 * p);
            format!(
                "prefill {pct:.0}% · {:.1} t/s · task {task}",
                slot.prompt_tps.unwrap_or(0.0)
            )
        }
        SlotPhase::Decode => {
            let ctx = slot.context_percent().map_or(0.0, |p| 100.0 * p);
            format!(
                "decode {} gen · {:.1} t/s · ctx {ctx:.0}% · task {task}",
                slot.n_decoded,
                slot.decode_tps.unwrap_or(0.0)
            )
        }
    }
}

fn focus_slot_prompt_line(engine: &EngineSnapshot, slot: &SlotSnapshot) -> String {
    let total = slot.prompt_total.or(slot.filled).unwrap_or(0);
    let window = slot
        .n_ctx
        .or(engine.gen.n_ctx)
        .map_or_else(|| "—".into(), |v| v.to_string());
    let filled = slot.filled.map_or_else(|| "—".into(), |v| v.to_string());
    format!(
        "prompt {total} · {} new + {} cached · filled {filled}/{window}",
        slot.prompt_processed.unwrap_or(0),
        slot.prompt_cached.unwrap_or(0)
    )
}

fn focus_done_line(engine: &EngineSnapshot) -> String {
    if !engine.gen.up {
        return "done —".into();
    }
    let done = EngineDone::from_totals(&engine.gen.totals);
    let mut line = format!(
        "done {} new + {} cached prompt · {} generated",
        done.prompt_new, done.prompt_cached, done.generated
    );
    if let Some(hit) = done.cache_hit_pct {
        line.push_str(&format!(" · cache hit {hit:.0}%"));
    }
    if let Some(ttft) = done.ttft_mean_s {
        line.push_str(&format!(" · TTFT mean {ttft:.2}s"));
    }
    if let Some(acceptance) = engine.gen.draft.and_then(|draft| draft.acceptance_rate()) {
        line.push_str(&format!(" · Draft acc. {:.0}%", 100.0 * acceptance));
    }
    line
}

fn focus_extra_line(engine: &EngineSnapshot, snapshot: &Snapshot) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(pid) = engine.gen.model_pid {
        parts.push(format!("pid {pid}"));
    }
    if let Some(placement) = engine_placement(engine, &snapshot.gpu_processes) {
        parts.push(placement);
    }
    if let Some(cap) = engine_cap_label(engine) {
        parts.push(cap);
    }
    if let Some(restore) = engine.gen.restores.last() {
        parts.push(format!(
            "restore slot {} {} tok {:.2}s",
            restore.slot,
            restore.tokens,
            restore.milliseconds / 1000.0
        ));
    }
    if let Some(io) = &engine.gen.checkpoint_io {
        parts.push(format!(
            "KV {} s{} {:.1}MiB {:.2}s",
            io.operation,
            io.slot,
            io.bytes as f64 / (1024.0 * 1024.0),
            io.milliseconds / 1000.0
        ));
    }
    if let Some(request) = engine.gen.completed_requests.first() {
        parts.push(format!(
            "last task s{} {} ({} new · {} cached)",
            request.slot,
            request.task,
            request
                .prompt_tokens
                .map_or_else(|| "—".into(), |n| n.to_string()),
            request
                .cached_tokens
                .map_or_else(|| "—".into(), |n| n.to_string())
        ));
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// Title line for an engine card / dump section.
pub fn engine_heading(engine: &EngineSnapshot, processes: &[GpuProcess]) -> String {
    let url = engine.base_url.trim_end_matches('/');
    let state = if engine.gen.up { "ready" } else { "down" };
    let placement = engine_placement(engine, processes);
    let cap = engine_cap_label(engine);
    let mut head = format!("Engine {} · {url} · {state}", engine.upstream);
    if let Some(placement) = placement {
        head.push_str(" · ");
        head.push_str(&placement);
    }
    if let Some(cap) = cap {
        head.push_str(" · ");
        head.push_str(&cap);
    }
    head
}

/// Short physical GPU tag (`GPU1`, `GPU0+GPU1`) for engine headers.
pub fn engine_gpu_tag(engine: &EngineSnapshot, processes: &[GpuProcess]) -> Option<String> {
    let pid = engine.gen.model_pid?;
    let gpus = processes
        .iter()
        .filter(|p| p.pid == pid)
        .filter_map(|p| Some(format!("GPU{}", p.gpu_index?)))
        .collect::<Vec<_>>();
    (!gpus.is_empty()).then(|| gpus.join("+"))
}

fn engine_placement(engine: &EngineSnapshot, processes: &[GpuProcess]) -> Option<String> {
    let pid = engine.gen.model_pid?;
    let gpus = processes
        .iter()
        .filter(|p| p.pid == pid)
        .filter_map(|p| {
            Some(format!(
                "GPU{} · {:.2} GiB",
                p.gpu_index?,
                p.vram_mib as f64 / 1024.0
            ))
        })
        .collect::<Vec<_>>();
    (!gpus.is_empty()).then(|| gpus.join("+"))
}

pub fn engine_cap_label(engine: &EngineSnapshot) -> Option<String> {
    let split = engine.gen.split.as_ref()?;
    let device = split.devices.first()?;
    if device.sm_cap_applied {
        return Some(format!(
            "cap {:.2} ({}/{} SM)",
            device.sm_cap_requested, device.sm_cap_target_sms, device.sm_cap_total_sms
        ));
    }
    if device.sm_cap_requested < 1.0 {
        return Some(format!("cap {:.2} NOT applied", device.sm_cap_requested));
    }
    Some("uncapped".into())
}

/// Compact summary for narrow terminals.
#[allow(dead_code)] // retained compact summary helper for future layouts
pub fn compact_summary_line(snapshot: &Snapshot) -> String {
    let pool = PoolNow::from_snapshot(snapshot);
    let router = match &snapshot.router {
        Some(r) => format!(
            "router {}/{}",
            r.upstreams.iter().filter(|u| u.up).count(),
            r.upstreams.len()
        ),
        None => "router off/direct".into(),
    };
    format!(
        "Situation {}/{} engines · {}/{} slots · pool {:.0}+{:.1} t/s · {router} · {} warn",
        pool.engines_up,
        pool.engines_total,
        pool.active_slots,
        pool.total_slots,
        pool.prefill_tps,
        pool.decode_tps,
        warnings(snapshot).len()
    )
}

/// Model/profile line shared by the Dashboard card and `--dump`.
pub fn engine_model_line(engine: &EngineSnapshot, snapshot: &Snapshot) -> String {
    let model = engine
        .gen
        .model_path
        .as_deref()
        .or(engine.gen.model.as_deref())
        .unwrap_or("—");
    let profile = snapshot.configured_profile.as_deref().unwrap_or("—");
    format!("Profile {profile} · Model {model}")
}

/// URL/health/placement/cap line shared by the Dashboard card and `--dump`.
pub fn engine_status_line(engine: &EngineSnapshot, processes: &[GpuProcess]) -> String {
    let url = engine.base_url.trim_end_matches('/');
    let state = if engine.gen.up { "ready" } else { "down" };
    let mut line = format!("{url} · {state}");
    if let Some(placement) = engine_placement(engine, processes) {
        line.push_str(" · ");
        line.push_str(&placement);
    }
    if let Some(cap) = engine_cap_label(engine) {
        line.push_str(" · ");
        line.push_str(&cap);
    }
    line
}

/// Body lines of one engine card (without borders) shared by UI and dump.
pub fn engine_body_lines(engine: &EngineSnapshot, snapshot: &Snapshot) -> Vec<String> {
    let mut lines = vec![
        engine_model_line(engine, snapshot),
        engine_status_line(engine, &snapshot.gpu_processes),
    ];
    for slot in &engine.gen.slots {
        lines.push(slot_line(engine, slot));
    }
    lines.push(now_line(engine));
    lines.push(done_line(engine));
    if let Some(detail) = detail_line(engine) {
        lines.push(detail);
    }
    lines
}

/// Compact router strip for narrow terminals.
#[allow(dead_code)] // retained compact router helper for future layouts
pub fn router_line_compact(snapshot: &Snapshot) -> Option<String> {
    let r = snapshot.router.as_ref()?;
    let ups = r
        .upstreams
        .iter()
        .map(|u| {
            format!(
                "{} {} ({}r)",
                u.name,
                if u.up { "up" } else { "down" },
                u.reserved
            )
        })
        .collect::<Vec<_>>()
        .join(" · ");
    Some(format!(
        "Router {ups} · sessions {} · spills {} · failovers {}",
        r.sessions_count, r.spills, r.failovers
    ))
}

/// Top Situation summary line; warnings are displayed separately.
pub fn summary_line(snapshot: &Snapshot) -> String {
    let pool = PoolNow::from_snapshot(snapshot);
    let router = match &snapshot.router {
        Some(r) => {
            let up = r.upstreams.iter().filter(|u| u.up).count();
            format!("router {up}/{} up", r.upstreams.len())
        }
        None => "router off/direct".into(),
    };
    let warnings = warnings(snapshot).len();
    format!(
        "Situation  {}/{} engines up · {}/{} slots active ({} prefill, {} decode) · pool prefill {:.0} t/s · decode {:.1} t/s · {router} · {warnings} warnings",
        pool.engines_up,
        pool.engines_total,
        pool.active_slots,
        pool.total_slots,
        pool.prefill_slots,
        pool.decode_slots,
        pool.prefill_tps,
        pool.decode_tps
    )
}

/// Router health/counter strip; `None` when no router snapshot exists.
pub fn router_line(snapshot: &Snapshot) -> Option<String> {
    let r = snapshot.router.as_ref()?;
    let ups = r
        .upstreams
        .iter()
        .map(|u| {
            if u.up {
                let age = u
                    .last_ok_age_s
                    .map_or_else(String::new, |a| format!(" {a:.1}s"));
                format!("{} ready{age} ({} reserved)", u.name, u.reserved)
            } else {
                format!("{} down ({} reserved)", u.name, u.reserved)
            }
        })
        .collect::<Vec<_>>()
        .join(" · ");
    Some(format!(
        "Router {} · {ups} · sessions {} · spills {} · failovers {}",
        r.base_url, r.sessions_count, r.spills, r.failovers
    ))
}

/// Latest routing decision line, when present.
pub fn last_route_line(snapshot: &Snapshot) -> Option<String> {
    let r = snapshot.router.as_ref()?;
    let d = r.last_decision.as_ref()?;
    let session = if d.session.chars().count() > 16 {
        format!("{}…", d.session.chars().take(15).collect::<String>())
    } else {
        d.session.clone()
    };
    Some(format!(
        "Last route {session} → {} slot {} · {} · est {} tok",
        d.upstream, d.slot, d.reason, d.est_tokens
    ))
}

/// Factual warnings, highest priority first (never speculative).
pub fn warnings(snapshot: &Snapshot) -> Vec<String> {
    let mut out = Vec::new();
    if snapshot.router.is_none() {
        if let Some(engine) = snapshot.engines.first() {
            out.push(format!(
                "router mode off/unavailable · direct {} only",
                engine.base_url
            ));
        }
    }
    if let Some(router) = &snapshot.router {
        for up in router.upstreams.iter().filter(|u| !u.up) {
            let age = up
                .last_ok_age_s
                .map_or_else(|| "never ok".into(), |a| format!("last ok {a:.0}s ago"));
            out.push(format!("{} unreachable from router ({age})", up.name));
        }
    }
    for engine in &snapshot.engines {
        if !engine.gen.up && !router_mentions_down(snapshot, &engine.upstream) {
            out.push(format!("engine {} unreachable", engine.upstream));
        }
        push_cap_warning(&mut out, engine);
    }
    if snapshot.mismatch {
        out.push("profile/model mismatch · restart to apply".into());
    }
    if let Some(pid) = snapshot.engines.first().and_then(|e| e.gen.model_pid) {
        if snapshot.engines.first().is_some_and(|e| e.gen.up)
            && !snapshot.gpu_processes.iter().any(|p| p.pid == pid)
        {
            out.push("engine process not visible on any GPU".into());
        }
    }
    push_vram_warnings(&mut out, &snapshot.gpus);
    out
}

fn router_mentions_down(snapshot: &Snapshot, name: &str) -> bool {
    snapshot
        .router
        .as_ref()
        .is_some_and(|r| r.upstream(name).is_some_and(|u| !u.up))
}

fn push_cap_warning(out: &mut Vec<String>, engine: &EngineSnapshot) {
    let Some(split) = &engine.gen.split else {
        return;
    };
    for device in &split.devices {
        if device.sm_cap_requested < 1.0 && !device.sm_cap_applied {
            out.push(format!(
                "{} cap {:.2} requested but NOT applied ({})",
                engine.upstream, device.sm_cap_requested, device.name
            ));
        }
    }
}

fn push_vram_warnings(out: &mut Vec<String>, gpus: &[GpuSnapshot]) {
    for gpu in gpus {
        if gpu.vram_total_mib == 0 {
            continue;
        }
        let free = gpu.vram_total_mib.saturating_sub(gpu.vram_used_mib);
        if free < 1024 {
            out.push(format!("GPU{} free VRAM {} MiB (<1024)", gpu.index, free));
        }
    }
}

/// Plain-text snapshot for `vitriol-tui --dump`.
pub fn dump_text(snapshot: &Snapshot) -> String {
    let mut lines = vec![summary_line(snapshot)];
    for warning in warnings(snapshot) {
        lines.push(format!("! {warning}"));
    }
    for engine in &snapshot.engines {
        lines.push(String::new());
        lines.push(engine_heading(engine, &snapshot.gpu_processes));
        let mut body = engine_body_lines(engine, snapshot);
        if body.len() > 1 {
            body.remove(1); // heading already carries URL/health/placement/cap
        }
        for line in body {
            lines.push(format!("  {line}"));
        }
    }
    if let Some(router) = router_line(snapshot) {
        lines.push(String::new());
        lines.push(router);
    }
    if let Some(last) = last_route_line(snapshot) {
        lines.push(last);
    }
    lines.push(String::new());
    lines.push(format!(
        "Host {} MiB available / {} MiB total",
        snapshot.host.mem_available_mib, snapshot.host.mem_total_mib
    ));
    for gpu in &snapshot.gpus {
        let free = gpu.vram_total_mib.saturating_sub(gpu.vram_used_mib);
        let temp = if gpu.temp_c > 0 {
            format!(" · temp {}C", gpu.temp_c)
        } else {
            String::new()
        };
        lines.push(format!(
            "GPU{} {} used/free VRAM {}/{} MiB · util {}%{temp}",
            gpu.index, gpu.vram_used_mib, free, gpu.vram_total_mib, gpu.util_pct
        ));
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{
        EngineSnapshot, GenSnapshot, GpuSnapshot, HostSnapshot, MetricsTotals, SlotSnapshot,
    };

    fn engine(name: &str, slots: Vec<SlotSnapshot>, totals: MetricsTotals) -> EngineSnapshot {
        EngineSnapshot {
            upstream: name.into(),
            base_url: format!(
                "http://127.0.0.1:{}",
                if name == "gpu1" { 8281 } else { 8280 }
            ),
            priority: u8::from(name != "gpu1"),
            autosave_unit: None,
            gen: GenSnapshot {
                up: true,
                model: Some("Lapis Occultus".into()),
                model_path: Some("Kintsugi-Inkling-2-Mini-12G.gguf".into()),
                slots,
                totals,
                ..Default::default()
            },
        }
    }

    fn snapshot() -> Snapshot {
        let prefill = SlotSnapshot {
            id: 1,
            id_task: Some(7),
            is_processing: true,
            prompt_total: Some(1000),
            prompt_processed: Some(400),
            prompt_cached: Some(100),
            prompt_tps: Some(200.0),
            ..Default::default()
        };
        let decode = SlotSnapshot {
            id: 0,
            id_task: Some(8),
            is_processing: true,
            n_decoded: 50,
            decode_tps: Some(15.0),
            ..Default::default()
        };
        Snapshot {
            engines: vec![
                engine(
                    "gpu1",
                    vec![prefill],
                    MetricsTotals {
                        prompt_tokens_total: 33,
                        prompt_tokens_cached_total: 0,
                        tokens_predicted_total: 12,
                        prompt_tokens_inflight: 400,
                        prompt_live_tps: 220.0,
                        ..Default::default()
                    },
                ),
                engine(
                    "gpu0",
                    vec![decode],
                    MetricsTotals {
                        prompt_tokens_total: 565,
                        prompt_tokens_cached_total: 36770,
                        tokens_predicted_total: 324,
                        decode_live_tps: 15.0,
                        ..Default::default()
                    },
                ),
            ],
            router: crate::router::parse_status(
                "http://127.0.0.1:8279",
                &serde_json::json!({
                    "upstreams": [
                        {"name":"gpu1","url":"http://127.0.0.1:8281","priority":0,"up":true,"reserved":1},
                        {"name":"gpu0","url":"http://127.0.0.1:8280","priority":1,"up":true,"reserved":1}
                    ],
                    "sessions": {"count": 2},
                    "counters": {"routed": {}, "affinity_hits": 0, "spills": 0, "failovers": 0}
                }),
            ),
            host: HostSnapshot {
                mem_available_mib: 24000,
                mem_total_mib: 32000,
            },
            configured_profile: Some("kintsugi-inkling2-mini".into()),
            service_state: "active".into(),
            gpus: vec![GpuSnapshot {
                index: 0,
                vram_total_mib: 12288,
                vram_used_mib: 11800,
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    #[test]
    fn pool_sums_per_engine_values_not_max() {
        let snap = snapshot();
        let pool = PoolNow::from_snapshot(&snap);
        assert_eq!(pool.engines_up, 2);
        assert_eq!(pool.active_slots, 2);
        assert_eq!(pool.prefill_slots, 1);
        assert_eq!(pool.decode_slots, 1);
        assert_eq!(pool.prefill_tps, 220.0); // live gauge replaces 200 slot fallback
        assert_eq!(pool.decode_tps, 15.0);
        assert_eq!(pool.prompt_inflight, 400);
        assert_eq!(pool.generated, 50);
        assert_eq!(pool.total_slots, 2);
    }

    #[test]
    fn warnings_are_factual_and_ordered() {
        let mut snap = snapshot();
        assert_eq!(warnings(&snap), vec!["GPU0 free VRAM 488 MiB (<1024)"]);
        snap.mismatch = true;
        snap.engines[0].gen.up = false;
        let got = warnings(&snap);
        assert_eq!(got.len(), 3, "{got:?}");
        assert!(got[0].contains("engine gpu1 unreachable"));
        assert!(got[1].contains("profile/model mismatch"));
        assert!(got[2].contains("GPU0 free VRAM"));
    }

    #[test]
    fn compact_counts_use_short_units() {
        assert_eq!(compact_count(998), "998");
        assert_eq!(compact_count(18_741), "18.7k");
        assert_eq!(compact_count(137_718), "137.7k");
        assert_eq!(compact_count(3_205_320), "3.21M");
        assert_eq!(compact_count(1_200_000_000), "1.20G");
    }

    #[test]
    fn phase_bar_rate_and_focus_lines_are_consistent() {
        let snap = snapshot();
        let prefill_engine = &snap.engines[0];
        let prefill_slot = &prefill_engine.gen.slots[0];
        assert_eq!(slot_phase(prefill_slot), SlotPhase::Prefill);
        assert_eq!(slot_rate(prefill_slot), 200.0);
        let bar = slot_bar(prefill_engine, prefill_slot).expect("prefill bar");
        assert_eq!(bar.label, "pre");
        assert!((bar.percent - 50.0).abs() < 1e-9);

        let decode_engine = &snap.engines[1];
        let decode_slot = &decode_engine.gen.slots[0];
        assert_eq!(slot_phase(decode_slot), SlotPhase::Decode);
        assert_eq!(slot_rate(decode_slot), 15.0);
        assert!(slot_bar(decode_engine, decode_slot).is_none() || decode_slot.filled.is_none());

        let focus = focus_lines(prefill_engine, prefill_slot, &snap);
        assert!(focus[0].contains("prefill 50%"));
        assert!(focus[0].contains("task 7"));
        assert!(focus[1].contains("prompt 1000"));
        assert!(focus[1].contains("400 new + 100 cached"));
        assert!(focus[2].contains("done 33 new + 0 cached prompt"));
        let idle = SlotSnapshot {
            id: 0,
            id_task: Some(9),
            ..Default::default()
        };
        assert_eq!(slot_phase(&idle), SlotPhase::Idle);
        assert_eq!(slot_bar(prefill_engine, &idle), None);
        assert_eq!(slot_rate(&idle), 0.0);
    }

    #[test]
    fn compact_done_label_respects_up_and_short_forms() {
        let snap = snapshot();
        let wide = compact_done_label(&snap.engines[1], false);
        assert!(wide.contains("done 565 new · 36.8k cache"), "{wide}");
        assert!(wide.contains("324 gen · 98% hit"), "{wide}");
        let short = compact_done_label(&snap.engines[1], true);
        assert!(short.starts_with("D "));
        let mut down = snap.engines[1].clone();
        down.gen.up = false;
        assert_eq!(compact_done_label(&down, true), "done —");
    }

    #[test]
    fn dump_has_both_engines_and_now_done_labels() {
        let text = dump_text(&snapshot());
        assert!(text.contains("Profile kintsugi-inkling2-mini · Model"));
        assert!(text.contains("Engine gpu1"));
        assert!(text.contains("Engine gpu0"));
        assert_eq!(text.matches("http://127.0.0.1:8281").count(), 1);
        assert!(text.contains("Done   33 new"));
        assert!(text.contains("Done   565 new"));
        assert!(text.contains("Now    prefill"));
        assert!(text.contains("Now    decode"));
        assert!(text.contains("Host 24000 MiB available"));
    }

    #[test]
    fn cap_warning_only_for_requested_unapplied_cap() {
        let mut snap = snapshot();
        snap.engines[0].gen.split = Some(crate::model::SplitSnapshot {
            devices: vec![crate::model::SplitDeviceSnapshot {
                device: 0,
                name: "CUDA0".into(),
                sm_cap_requested: 0.65,
                sm_cap_effective: 0.65,
                sm_cap_applied: false,
                ..Default::default()
            }],
            ..Default::default()
        });
        let got = warnings(&snap);
        assert!(got
            .iter()
            .any(|w| w.contains("cap 0.65 requested but NOT applied")));
        snap.engines[0].gen.split.as_mut().unwrap().devices[0].sm_cap_applied = true;
        let got = warnings(&snap);
        assert!(!got.iter().any(|w| w.contains("cap 0.65")));
    }
}
