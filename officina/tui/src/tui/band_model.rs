//! Composer-strip model (2026-12-12).
//!
//! The strip between the transcript and the composer has ONE model now:
//!
//! ```text
//! Slot = { id, zone, priority, sticky, maxLines, ttlMs, urgent, lines }
//! ```
//!
//! - **zones** are independent. `primary` (what the harness is doing) is never
//!   displaced by `telemetry` (live counters); `advisory` (advice) never renders
//!   while either has content; `context` is the bottom-anchored ctx row and sits
//!   outside the indicator budget.
//! - **identity** is `(id, hash)`. The strip settles WHICH rows exist, not just
//!   how many: a same-height swap used to render immediately because the old
//!   settle only counted rows, which is exactly the reported "status text
//!   flickers between itself and other status text".
//! - **telemetry keys drop the hash**, so tok/s updates in place instead of
//!   waiting for the settle window. Primary keys keep it, so route text cannot
//!   alternate between two producers.
//!
//! The extension side (`_shared/band.ts`) assembles the payload and ships a
//! metadata first line (`BAND_META_PREFIX` + JSON, one entry per visible line).
//! This module consumes and strips it; a sender that predates v2 simply has no
//! metadata and its lines become anonymous primary rows.
//!
//! Plan: `.opencode/plans/2026-12-12-1420-composer-strip-registry-v2-plan.md`.

use std::collections::{HashMap, HashSet};
use std::time::Instant;

use super::state::{AppState, BAND_SETTLE};

/// Indicator-row budget (primary + telemetry). Must match `_shared/band.ts`.
pub const BAND_MAX_ROWS: usize = 3;

/// Metadata prefix on the FIRST line of the registry payload.
pub const BAND_META_PREFIX: &str = "\u{0}band:v2:";

/// Which part of the strip a slot belongs to. Variant order IS render order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum BandZone {
    /// What the harness is doing (route, mode, plan, loop).
    Primary,
    /// Live counters that accompany it (decode, verify, claims).
    Telemetry,
    /// The context-fill row: bottom-anchored, outside the indicator budget.
    Context,
    /// Advice. Never renders while primary/telemetry has content.
    Advisory,
}

/// One registry slot as declared by the extension side.
#[derive(Debug, Clone)]
pub struct BandSlot {
    pub id: String,
    pub zone: BandZone,
    pub priority: u16,
    pub hash: String,
    pub urgent: bool,
}

/// One candidate row the renderer is considering this frame.
#[derive(Debug, Clone)]
pub struct BandRowView {
    /// Identity key: `slot#line#hash`, or `slot#line` for telemetry.
    pub key: String,
    pub zone: BandZone,
    pub priority: u16,
    pub urgent: bool,
    pub text: String,
}

/// Identity settle for the strip.
///
/// A different identity vector is adopted only after it has held for
/// `BAND_SETTLE`, unless it is `urgent` or nothing is applied yet (the first
/// content a session shows is never delayed).
#[derive(Debug, Default, Clone)]
pub struct BandLayoutSettle {
    applied: Vec<String>,
    pending: Option<(Vec<String>, Instant)>,
}

impl BandLayoutSettle {
    /// Adopt `candidate` after it has held for `BAND_SETTLE`.
    pub fn settle(&mut self, candidate: Vec<String>, urgent: bool, now: Instant) -> Vec<String> {
        if urgent || self.applied.is_empty() {
            self.applied = candidate;
            self.pending = None;
            return self.applied.clone();
        }
        if candidate == self.applied {
            self.pending = None;
            return self.applied.clone();
        }
        match &self.pending {
            Some((pending, since)) if *pending == candidate => {
                if now.saturating_duration_since(*since) >= BAND_SETTLE {
                    self.applied = candidate;
                    self.pending = None;
                }
            }
            _ => self.pending = Some((candidate, now)),
        }
        self.applied.clone()
    }

    /// Drop the applied layout (session switch).
    pub fn reset(&mut self) {
        self.applied.clear();
        self.pending = None;
    }
}

/// Parse the registry metadata line (one entry per visible line).
fn parse_band_meta(json: &str) -> Vec<BandSlot> {
    let Ok(value) = serde_json::from_str::<Vec<serde_json::Value>>(json) else {
        return Vec::new();
    };
    value
        .iter()
        .map(|entry| BandSlot {
            id: entry
                .get("s")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            zone: match entry.get("z").and_then(|v| v.as_str()) {
                Some("primary") => BandZone::Primary,
                Some("advisory") => BandZone::Advisory,
                Some("context") => BandZone::Context,
                _ => BandZone::Telemetry,
            },
            priority: entry.get("p").and_then(|v| v.as_u64()).unwrap_or(100) as u16,
            hash: entry
                .get("h")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            urgent: entry.get("u").and_then(|v| v.as_bool()).unwrap_or(false),
        })
        .collect()
}

/// Everything the strip knows: the last payload, the applied layout and the
/// text of every row seen this frame or held by the settle.
#[derive(Debug, Default, Clone)]
pub struct BandStore {
    /// Registry slots for the current payload, one entry per visible line.
    pub slots: Vec<BandSlot>,
    /// Visible lines of the current payload (metadata stripped).
    pub lines: Vec<String>,
    layout: BandLayoutSettle,
    /// key -> (zone, priority, text) for every row seen this frame or held.
    cache: HashMap<String, (BandZone, u16, String)>,
}

impl BandStore {
    /// Store a registry payload: parse (and strip) the metadata line, keep the
    /// visible lines. A line starting with the sentinel is never rendered, so a
    /// stale sender that ships the prefix to an unaware binary still renders.
    pub fn set_payload(&mut self, lines: Vec<String>) {
        self.slots.clear();
        let mut body: Vec<String> = Vec::new();
        let mut iter = lines.into_iter();
        if let Some(first) = iter.next() {
            match first.strip_prefix(BAND_META_PREFIX) {
                Some(meta) => self.slots = parse_band_meta(meta),
                None => body.push(first),
            }
        }
        body.extend(iter);
        self.lines = body
            .into_iter()
            .filter(|line| !line.starts_with('\u{0}'))
            .collect();
    }

    /// Remember this frame's rows, settle the identity vector and return it.
    pub fn settle(&mut self, rows: &[BandRowView], now: Instant) -> Vec<String> {
        for row in rows {
            self.cache
                .insert(row.key.clone(), (row.zone, row.priority, row.text.clone()));
        }
        let urgent = rows.iter().any(|row| row.urgent);
        let keys: Vec<String> = rows.iter().map(|row| row.key.clone()).collect();
        let applied = self.layout.settle(keys, urgent, now);
        let keep: HashSet<String> = rows
            .iter()
            .map(|row| row.key.clone())
            .chain(applied.iter().cloned())
            .collect();
        self.cache.retain(|key, _| keep.contains(key));
        applied
    }

    /// Lines to paint for a settled identity vector: advisory only when no
    /// status row exists, at most `BAND_MAX_ROWS` status rows, context appended
    /// outside the budget.
    pub fn paint(&self, applied: &[String]) -> Vec<String> {
        let mut status: Vec<String> = Vec::new();
        let mut advisory: Vec<String> = Vec::new();
        let mut context: Vec<String> = Vec::new();
        for key in applied {
            let Some((zone, _priority, text)) = self.cache.get(key) else {
                continue;
            };
            match zone {
                BandZone::Context => context.push(text.clone()),
                BandZone::Advisory => advisory.push(text.clone()),
                _ => status.push(text.clone()),
            }
        }
        let mut out: Vec<String> = if status.is_empty() { advisory } else { status };
        out.truncate(BAND_MAX_ROWS);
        out.extend(context);
        out
    }

    /// Session reset: no payload, no identity, no held text.
    pub fn reset(&mut self) {
        self.slots.clear();
        self.lines.clear();
        self.layout.reset();
        self.cache.clear();
    }

    /// The applied identity vector (tests).
    #[cfg(test)]
    pub fn applied(&self) -> &[String] {
        &self.layout.applied
    }
}

/// One band line echoes the operator's draft: the strip would read as a second,
/// read-only copy of the prompt (BAND-1, 2026-11-17). Per LINE, so a single
/// echoing line can no longer delete the whole strip (2026-12-12).
pub fn line_echoes_draft(line: &str, draft: &str) -> bool {
    let d = draft.trim();
    let l = line.trim();
    if d.is_empty() || l.is_empty() {
        return false;
    }
    l == d || d.starts_with(l) || l.starts_with(d)
}

/// Candidate rows for the strip, in assembly order.
///
/// Registry lines carry their slot identity from the metadata; a legacy
/// belowEditor widget gets a stable identity from its own key. Ordering is
/// zone, then priority, then id — never arrival order.
pub fn candidate_rows(state: &AppState) -> Vec<BandRowView> {
    let mut rows: Vec<BandRowView> = Vec::new();
    for (index, line) in state.band.lines.iter().enumerate() {
        if line.trim().is_empty() || line_echoes_draft(line, &state.input) {
            continue;
        }
        let slot = state.band.slots.get(index);
        let zone = slot.map(|s| s.zone).unwrap_or(BandZone::Primary);
        let id = slot
            .map(|s| s.id.clone())
            .unwrap_or_else(|| format!("line{index}"));
        let hash = slot.map(|s| s.hash.clone()).unwrap_or_default();
        // Telemetry keys drop the hash: live counters update in place. Every
        // other zone keeps it, so a content change is a held identity change.
        let key = match zone {
            BandZone::Telemetry => format!("{id}#{index}"),
            _ => format!("{id}#{index}#{hash}"),
        };
        rows.push(BandRowView {
            key,
            zone,
            priority: slot.map(|s| s.priority).unwrap_or(100),
            urgent: slot.map(|s| s.urgent).unwrap_or(false),
            text: line.clone(),
        });
    }
    for widget in &state.widgets {
        if widget.placement.as_deref() != Some("belowEditor") {
            continue;
        }
        if widget.key == "agent-mode"
            || widget.key == "engine-fire"
            || widget.key == "officina-band"
        {
            continue;
        }
        for (index, line) in widget.lines.iter().enumerate() {
            if line.trim().is_empty() || line_echoes_draft(line, &state.input) {
                continue;
            }
            rows.push(BandRowView {
                key: format!("{}#{index}", widget.key),
                zone: BandZone::Telemetry,
                priority: 900,
                urgent: false,
                text: line.clone(),
            });
        }
    }
    rows.sort_by(|a, b| {
        a.zone
            .cmp(&b.zone)
            .then(a.priority.cmp(&b.priority))
            .then(a.key.cmp(&b.key))
    });
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(key: &str, zone: BandZone, text: &str) -> BandRowView {
        BandRowView {
            key: key.to_string(),
            zone,
            priority: 0,
            urgent: false,
            text: text.to_string(),
        }
    }

    fn keys(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    /// I4: a same-height identity swap is held for the settle window.
    #[test]
    fn identity_swap_is_held_for_the_settle_window() {
        let mut s = BandLayoutSettle::default();
        let t0 = Instant::now();
        assert_eq!(
            s.settle(keys(&["route#0#a", "decode#1"]), false, t0),
            keys(&["route#0#a", "decode#1"])
        );
        // claims replaces decode: SAME height, different identity.
        assert_eq!(
            s.settle(keys(&["route#0#a", "claims#2"]), false, t0),
            keys(&["route#0#a", "decode#1"]),
            "a same-height swap must be held, not rendered"
        );
        // Still pending a quarter of the way through: no change.
        assert_eq!(
            s.settle(
                keys(&["route#0#a", "claims#2"]),
                false,
                t0 + BAND_SETTLE / 4
            ),
            keys(&["route#0#a", "decode#1"])
        );
        // Held long enough: adopt.
        assert_eq!(
            s.settle(keys(&["route#0#a", "claims#2"]), false, t0 + BAND_SETTLE),
            keys(&["route#0#a", "claims#2"])
        );
    }

    /// The first content of a session is never delayed (nothing to preserve).
    #[test]
    fn first_content_is_immediate() {
        let mut s = BandLayoutSettle::default();
        let t0 = Instant::now();
        assert_eq!(
            s.settle(keys(&["route#0#a"]), false, t0),
            keys(&["route#0#a"])
        );
    }

    /// I4: an urgent row bypasses the settle.
    #[test]
    fn urgent_swap_bypasses_the_settle() {
        let mut s = BandLayoutSettle::default();
        let t0 = Instant::now();
        s.settle(keys(&["route#0#a"]), false, t0);
        assert_eq!(
            s.settle(keys(&["engine-down#0#b"]), true, t0),
            keys(&["engine-down#0#b"])
        );
    }

    /// A pending change that reverts is dropped, not adopted late.
    #[test]
    fn a_reverted_candidate_never_lands() {
        let mut s = BandLayoutSettle::default();
        let t0 = Instant::now();
        s.settle(keys(&["a#0#1"]), false, t0);
        s.settle(keys(&["b#0#2"]), false, t0);
        s.settle(keys(&["a#0#1"]), false, t0 + BAND_SETTLE / 2);
        assert_eq!(
            s.settle(keys(&["a#0#1"]), false, t0 + BAND_SETTLE * 2),
            keys(&["a#0#1"])
        );
    }

    /// I11: telemetry keys drop the hash, so a counter updates in place without
    /// waiting for the settle window.
    #[test]
    fn telemetry_identity_ignores_content() {
        let mut store = BandStore::default();
        let t0 = Instant::now();
        let first = store.settle(&[row("decode#0", BandZone::Telemetry, "40 tk/s")], t0);
        assert_eq!(first, keys(&["decode#0"]));
        let second = store.settle(
            &[row("decode#0", BandZone::Telemetry, "41 tk/s")],
            t0 + BAND_SETTLE / 10,
        );
        assert_eq!(second, keys(&["decode#0"]));
        assert_eq!(store.paint(&second), vec!["41 tk/s".to_string()]);
    }

    /// I2: advisory renders only when no status row exists.
    #[test]
    fn advisory_yields_to_status() {
        let mut store = BandStore::default();
        let t0 = Instant::now();
        let advisory = store.settle(&[row("next#0#h", BandZone::Advisory, "next: gates")], t0);
        assert_eq!(store.paint(&advisory), vec!["next: gates".to_string()]);
        // A fresh store: first content is adopted immediately, and paint still
        // keeps the advisory out because a status row is present.
        let mut both = BandStore::default();
        let applied = both.settle(
            &[
                row("route#0#a", BandZone::Primary, "route local"),
                row("next#0#h", BandZone::Advisory, "next: gates"),
            ],
            t0,
        );
        assert_eq!(both.paint(&applied), vec!["route local".to_string()]);
    }

    /// I10: the indicator budget is three rows; context sits outside it.
    #[test]
    fn budget_is_three_rows_plus_context() {
        let mut store = BandStore::default();
        let t0 = Instant::now();
        let applied = store.settle(
            &[
                row("a#0#1", BandZone::Primary, "a"),
                row("b#1#2", BandZone::Primary, "b"),
                row("c#2#3", BandZone::Telemetry, "c"),
                row("d#3#4", BandZone::Telemetry, "d"),
                row("ctx#0#5", BandZone::Context, "ctx"),
            ],
            t0,
        );
        assert_eq!(store.paint(&applied), vec!["a", "b", "c", "ctx"]);
    }

    /// Metadata is parsed, stripped, and never rendered; a v1 payload still works.
    #[test]
    fn payload_metadata_is_consumed_and_stripped() {
        let mut store = BandStore::default();
        store.set_payload(vec![
            format!(
                "{BAND_META_PREFIX}{}",
                r#"[{"s":"overflow-route","z":"primary","p":0,"h":"deadbeef","u":false}]"#
            ),
            "route local".to_string(),
        ]);
        assert_eq!(store.slots.len(), 1);
        assert_eq!(store.slots[0].id, "overflow-route");
        assert_eq!(store.slots[0].zone, BandZone::Primary);
        assert_eq!(store.lines, vec!["route local".to_string()]);

        store.set_payload(vec!["legacy line".to_string()]);
        assert!(store.slots.is_empty());
        assert_eq!(store.lines, vec!["legacy line".to_string()]);
    }

    /// A stale sender's sentinel line never reaches the screen.
    #[test]
    fn stale_binary_strips_metadata_line() {
        let mut store = BandStore::default();
        store.set_payload(vec![
            format!("{BAND_META_PREFIX}not-json"),
            "visible".to_string(),
        ]);
        assert_eq!(store.lines, vec!["visible".to_string()]);
    }

    /// The operator's report, end to end through the REAL chain
    /// (`candidate_rows` → `settle` → `paint`): route + decode on screen,
    /// claims arrives in decode's row (same height, different identity), and
    /// nothing changes under the operator until the settle window elapses.
    ///
    /// This is the acceptance criterion the research note's §8 asks a live
    /// `OFFICINA_BAND_DEBUG` session to measure; pinning it here means the fix
    /// cannot regress while waiting for that session.
    #[test]
    fn the_reported_flicker_does_not_reproduce() {
        let t0 = Instant::now();
        let mut state = AppState::default();
        let paint = |state: &mut AppState, at: Instant| {
            let rows = candidate_rows(state);
            let applied = state.band.settle(&rows, at);
            state.band.paint(&applied)
        };

        state.band.set_payload(vec![
            format!(
                "{BAND_META_PREFIX}{}",
                r#"[{"s":"overflow-route","z":"primary","p":0,"h":"r1","u":false},{"s":"vitriol-decode","z":"telemetry","p":1,"h":"d1","u":false}]"#
            ),
            "route lapis · local".to_string(),
            "◈ VITRIOL 12.3 tok/s".to_string(),
        ]);
        let before = paint(&mut state, t0);
        assert_eq!(before, vec!["route lapis · local", "◈ VITRIOL 12.3 tok/s"]);

        // claims replaces decode in the second row: SAME height.
        state.band.set_payload(vec![
            format!(
                "{BAND_META_PREFIX}{}",
                r#"[{"s":"overflow-route","z":"primary","p":0,"h":"r1","u":false},{"s":"claims","z":"telemetry","p":60,"h":"c1","u":false}]"#
            ),
            "route lapis · local".to_string(),
            "claims: 2 files".to_string(),
        ]);
        let during = paint(&mut state, t0 + BAND_SETTLE / 3);
        assert_eq!(during, before, "the strip changed under the operator");

        let after = paint(&mut state, t0 + BAND_SETTLE * 2);
        assert_eq!(after, vec!["route lapis · local", "claims: 2 files"]);
    }

    /// The payload captured from the REAL registry (probe 2026-12-12) must
    /// parse: one metadata entry per visible line, telemetry repeated for its
    /// two lines, advisory absent because status was present.
    #[test]
    fn parses_the_real_registry_payload() {
        let meta = r#"[{"s":"overflow-route","z":"primary","p":0,"h":"7f13cf47","u":false},{"s":"vitriol-decode","z":"telemetry","p":1,"h":"c8d22485","u":false},{"s":"vitriol-decode","z":"telemetry","p":1,"h":"c8d22485","u":false}]"#;
        let mut store = BandStore::default();
        store.set_payload(vec![
            format!("{BAND_META_PREFIX}{meta}"),
            "route lapis · local · qwen38-buffedmod".to_string(),
            "◈ VITRIOL  slots 1/1   12.3 tok/s".to_string(),
            "◈ log task 7 · 12.3 t/s".to_string(),
        ]);
        assert_eq!(store.slots.len(), 3, "one slot entry per visible line");
        assert_eq!(store.slots[0].zone, BandZone::Primary);
        assert_eq!(store.slots[1].zone, BandZone::Telemetry);
        assert_eq!(store.lines.len(), 3);
        // Telemetry shares one identity key shape, so its two lines are distinct
        // rows but the counter updates in place.
        let rows = vec![
            BandRowView {
                key: "route#0#7f13cf47".into(),
                zone: BandZone::Primary,
                priority: 0,
                urgent: false,
                text: store.lines[0].clone(),
            },
            BandRowView {
                key: "vitriol-decode#1".into(),
                zone: BandZone::Telemetry,
                priority: 1,
                urgent: false,
                text: store.lines[1].clone(),
            },
            BandRowView {
                key: "vitriol-decode#2".into(),
                zone: BandZone::Telemetry,
                priority: 1,
                urgent: false,
                text: store.lines[2].clone(),
            },
        ];
        let applied = store.settle(&rows, Instant::now());
        assert_eq!(store.paint(&applied).len(), 3);
    }

    /// Reset drops payload, identity and held text together.
    #[test]
    fn reset_clears_everything() {
        let mut store = BandStore::default();
        store.set_payload(vec!["x".to_string()]);
        store.settle(&[row("a#0#1", BandZone::Primary, "x")], Instant::now());
        store.reset();
        assert!(store.lines.is_empty());
        assert!(store.slots.is_empty());
        assert!(store.applied().is_empty());
        assert!(store.paint(&keys(&["a#0#1"])).is_empty());
    }

    /// The wire prefix is duplicated on the JS side (`_shared/band.ts`). Pin the
    /// literal so the two halves cannot drift silently: a mismatch would ship a
    /// metadata line as a visible row.
    #[test]
    fn metadata_prefix_matches_the_registry_literal() {
        assert_eq!(BAND_META_PREFIX, "\u{0}band:v2:");
    }

    /// BAND-1 at line granularity: only the echoing line is dropped.
    #[test]
    fn draft_echo_is_per_line() {
        assert!(line_echoes_draft("hello", "hello world"));
        assert!(line_echoes_draft("hello world", "hello"));
        assert!(!line_echoes_draft("route local", "hello"));
        assert!(!line_echoes_draft("anything", "   "));
    }
}
