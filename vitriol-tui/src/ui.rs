//! Render the operational dashboard and its log viewer.

use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Clear, Paragraph};
use ratatui::Frame;

use crate::app::{App, CaduceusMenu, LogSource, Menu, Tab};
use crate::logs::strip_ansi;
use crate::model::EngineSnapshot;
use crate::raster::{raster, RasterCell, RasterScale};
use crate::situation;
use crate::theme;

pub fn draw(frame: &mut Frame, app: &mut App) {
    let area = frame.area();
    frame.render_widget(Block::default().style(Style::new().bg(theme::BG())), area);
    let rows = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(0),
        Constraint::Length(1),
    ])
    .split(area);
    render_header(frame, rows[0], app);
    match app.tab {
        Tab::Dashboard => render_dashboard_view(frame, rows[1], app),
        Tab::Logs => render_logs(frame, rows[1], app, false),
    }
    render_footer(frame, rows[2], app);
    if let Some(menu) = &app.menu {
        if let Menu::Caduceus(caduceus) = menu {
            render_caduceus(frame, rows[1], app, caduceus);
        } else {
            render_menu(frame, area, menu);
        }
    }
}

fn render_header(frame: &mut Frame, area: Rect, app: &mut App) {
    app.tab_hits.clear();
    let tab_labels: Vec<(Tab, String)> = Tab::ALL
        .iter()
        .map(|t| (*t, format!(" {} ", t.label())))
        .collect();
    let mut constraints = vec![Constraint::Length((" VITRIOL ".len()) as u16)];
    for (_, label) in &tab_labels {
        constraints.push(Constraint::Length(label.chars().count() as u16));
    }
    constraints.push(Constraint::Min(0));
    let segs = Layout::horizontal(constraints).split(area);

    frame.render_widget(
        Paragraph::new(Line::from(vec![Span::styled(" VITRIOL ", theme::banner())])),
        segs[0],
    );

    for ((tab, label), seg) in tab_labels.iter().zip(segs.iter().skip(1)) {
        app.tab_hits.push((*seg, *tab));
        let style = if *tab == app.tab {
            theme::title().add_modifier(Modifier::UNDERLINED)
        } else {
            theme::muted()
        };
        frame.render_widget(
            Paragraph::new(Line::from(vec![Span::styled(label.clone(), style)])),
            *seg,
        );
    }
}

fn render_dashboard_view(frame: &mut Frame, area: Rect, app: &mut App) {
    let rows = Layout::vertical([Constraint::Length(1), Constraint::Min(0)]).split(area);
    app.caduceus_hit = rows[0];
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(" [c] Caduceus  ", theme::gold_muted()),
            Span::styled(app.snapshot.caduceus.summary(), theme::text()),
        ])),
        rows[0],
    );
    let area = rows[1];
    if !app.log_sidebar {
        render_dashboard(frame, area, app);
        return;
    }
    let width = (area.width * 2 / 5).clamp(44, 66).min(area.width);
    let sidebar = Rect::new(area.right() - width, area.y, width, area.height);
    if area.width.saturating_sub(width) >= 73 {
        render_dashboard(
            frame,
            Rect {
                width: area.width - width - 1,
                ..area
            },
            app,
        );
    } else {
        render_dashboard(frame, area, app);
        frame.render_widget(Clear, sidebar);
    }
    render_logs(frame, sidebar, app, true);
}

fn render_footer(frame: &mut Frame, area: Rect, app: &App) {
    let keys = match app.tab {
        Tab::Dashboard if matches!(app.menu, Some(Menu::Caduceus(_))) => {
            "[/] search  [↑↓/PgUp/PgDn] browse  [r] sync  [l] logs  [u] unpark  [Esc] close"
        }
        Tab::Dashboard if app.log_sidebar => {
            "[l] close logs  [1–6] source  [ ] slot  [/] search  [Space] pause"
        }
        Tab::Dashboard => "[↑↓] focus  [a] actions  [l] logs  [Tab] log tab  [r] refresh  [q] quit",
        Tab::Logs => "[1–6] source  [ ] slot  [Space] pause  [/] search  [v] detail",
    };
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(format!(" {keys}"), theme::muted()),
            Span::styled(
                format!("   [T] {}", theme::current().name),
                theme::gold_muted(),
            ),
        ])),
        area,
    );
}

fn panel(title: &str) -> Block<'_> {
    Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::new().fg(theme::BORDER_DIM()))
        .style(Style::new().bg(theme::PANEL()))
        .title(Span::styled(title, theme::gold_muted()))
}

fn render_dashboard(frame: &mut Frame, area: Rect, app: &App) {
    let header = header_lines(app, area.width, area.height);
    let table = engine_table_lines(app, area.width);
    let status = if app.action_running {
        Some((true, "Working…"))
    } else {
        app.action_status
            .as_ref()
            .map(|(ok, text)| (*ok, text.as_str()))
    };
    let max_focus = if area.width < 90 {
        3
    } else if area.width >= 110 {
        5
    } else {
        4
    };
    let fixed = header.len() + 1 + table.len() + 2 + usize::from(status.is_some());
    let gpu_reserve = if area.height >= 18 { 5 } else { 3 };
    let available = (area.height as usize).saturating_sub(fixed + 1);
    let focus_limit = available.saturating_sub(gpu_reserve).clamp(1, max_focus);
    let focus = focus_block_lines(app, area.width, focus_limit);
    let rows = Layout::vertical([
        Constraint::Length(header.len() as u16),
        Constraint::Length(1),
        Constraint::Length(table.len() as u16),
        Constraint::Length(focus.len() as u16),
        Constraint::Length(1),
        Constraint::Min(0),
        Constraint::Length(u16::from(status.is_some())),
    ])
    .split(area);
    render_lines(frame, rows[0], header);
    render_lines(frame, rows[1], vec![section_rule("ENGINES", area.width)]);
    render_lines(frame, rows[2], table);
    render_lines(frame, rows[3], focus);
    render_lines(frame, rows[4], vec![section_rule("GPU / HOST", area.width)]);
    render_gpu_section(frame, rows[5], app);
    if let Some((ok, text)) = status {
        let prefix = if ok { "" } else { "Action failed · " };
        let style = if ok { theme::info() } else { theme::warn() };
        frame.render_widget(
            Paragraph::new(Span::styled(format!(" {prefix}{text}"), style))
                .style(Style::new().bg(theme::BG())),
            rows[6],
        );
    }
}

/// One-row horizontal section rule with a gold-muted title.
fn section_rule(title: &str, width: u16) -> Line<'static> {
    let max = width as usize;
    if max == 0 {
        return Line::default();
    }
    let label = format!(" {title} ");
    let label_chars = label.chars().count();
    if max <= 1 + label_chars {
        let truncated = label
            .chars()
            .take(max.saturating_sub(1))
            .collect::<String>();
        return Line::from(Span::styled(format!("─{truncated}"), theme::gold_muted()));
    }
    let fill = max - 1 - label_chars;
    Line::from(vec![
        Span::styled("─", Style::new().fg(theme::BORDER_DIM())),
        Span::styled(label, theme::gold_muted()),
        Span::styled("─".repeat(fill), Style::new().fg(theme::BORDER_DIM())),
    ])
}

fn render_lines(frame: &mut Frame, area: Rect, lines: Vec<Line<'static>>) {
    frame.render_widget(
        Paragraph::new(lines).style(Style::new().bg(theme::BG())),
        area,
    );
}

fn header_lines(app: &App, width: u16, height: u16) -> Vec<Line<'static>> {
    let snapshot = &app.snapshot;
    let mut lines = vec![visual_status_line(snapshot)];
    if !(width < 90 && height < 26) {
        if let Some(line) = shared_model_line(snapshot, width) {
            lines.push(line);
        }
    }
    if let Some(line) = router_visual_line(snapshot) {
        lines.push(line);
    }
    if let Some(line) = last_route_visual_line(snapshot, width) {
        lines.push(line);
    }
    let max_warn = if width >= 110 {
        3
    } else if width < 90 && height < 24 {
        1
    } else {
        2
    };
    for warning in situation::warnings(snapshot).into_iter().take(max_warn) {
        lines.push(Line::from(Span::styled(
            format!(" ! {warning}"),
            theme::warn(),
        )));
    }
    lines
}

fn visual_status_line(snapshot: &crate::model::Snapshot) -> Line<'static> {
    let pool = situation::PoolNow::from_snapshot(snapshot);
    let router = match &snapshot.router {
        Some(r) => format!(
            "router {}/{}",
            r.upstreams.iter().filter(|u| u.up).count(),
            r.upstreams.len()
        ),
        None => "router off".into(),
    };
    let warn = situation::warnings(snapshot).len();
    let text = format!(
        "{}/{} engines · {}/{} slots · {}pre {}dec · pool {:.0} pre / {:.1} dec t/s · {router} · {warn}w",
        pool.engines_up,
        pool.engines_total,
        pool.active_slots,
        pool.total_slots,
        pool.prefill_slots,
        pool.decode_slots,
        pool.prefill_tps,
        pool.decode_tps
    );
    Line::from(Span::styled(
        format!(" {text}"),
        if warn > 0 {
            theme::warn()
        } else {
            theme::title()
        },
    ))
}

fn shared_model_line(snapshot: &crate::model::Snapshot, width: u16) -> Option<Line<'static>> {
    let first = snapshot.engines.first()?;
    let model = first
        .gen
        .model_path
        .as_deref()
        .or(first.gen.model.as_deref());
    let profile = snapshot.configured_profile.as_deref();
    if model.is_none() && profile.is_none() {
        return None;
    }
    let mut text = String::new();
    if let Some(profile) = profile {
        text.push_str(&format!(" profile {profile}"));
    }
    if let Some(model) = model {
        text.push_str(&format!(" · model {model}"));
    }
    let alias = first
        .gen
        .model
        .as_deref()
        .filter(|alias| Some(*alias) != first.gen.model_path.as_deref());
    if width >= 100 {
        if let Some(alias) = alias {
            text.push_str(&format!(" · alias {alias}"));
        }
    }
    let max = width.saturating_sub(1) as usize;
    if text.chars().count() > max {
        text = text.chars().take(max).collect();
    }
    Some(Line::from(Span::styled(text, theme::muted())))
}

fn router_visual_line(snapshot: &crate::model::Snapshot) -> Option<Line<'static>> {
    let router = snapshot.router.as_ref()?;
    let base = router.base_url.trim_start_matches("http://");
    let mut spans = vec![
        Span::styled(" Router ", theme::gold_muted()),
        Span::styled(format!("{base} "), theme::muted()),
    ];
    for up in &router.upstreams {
        let (dot, style) = if up.up {
            ("●", theme::info())
        } else {
            ("○", theme::warn())
        };
        spans.push(Span::styled(dot, style));
        spans.push(Span::styled(
            format!(" {} ", up.name),
            if up.up { theme::text() } else { theme::warn() },
        ));
        spans.push(Span::styled(format!("{}r ", up.reserved), theme::muted()));
    }
    spans.push(Span::styled(
        format!(
            "· {} sess · {} spills · {} fail",
            router.sessions_count, router.spills, router.failovers
        ),
        theme::muted(),
    ));
    Some(Line::from(spans))
}

fn last_route_visual_line(snapshot: &crate::model::Snapshot, width: u16) -> Option<Line<'static>> {
    let decision = snapshot.router.as_ref()?.last_decision.as_ref()?;
    if width < 100 && decision.reason == "affinity" {
        return None;
    }
    let session = decision
        .session
        .chars()
        .rev()
        .take(8)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    Some(Line::from(Span::styled(
        format!(
            " last → {} s{} · {} · {}",
            decision.upstream, decision.slot, decision.reason, session
        ),
        theme::muted(),
    )))
}

fn history_or(values: Option<Vec<f64>>, fallback: f64) -> Vec<f64> {
    values
        .filter(|values| !values.is_empty())
        .unwrap_or_else(|| vec![fallback])
}

/// Stable fixed rate ceiling from a sticky peak and current fallback value.
fn rate_scale_max(peak: f64, fallback: f64) -> f64 {
    crate::history::nice_ceiling(peak.max(fallback))
}

/// Stable fixed rate scale from a sticky peak and current fallback value.
fn rate_scale(peak: f64, fallback: f64) -> RasterScale {
    RasterScale::Fixed {
        min: 0.0,
        max: rate_scale_max(peak, fallback),
    }
}

/// Render one braille row with active ramp colour or a dimmed inactive ramp.
fn raster_row_spans(
    row: &[RasterCell],
    ramp: theme::BrailleRamp,
    inactive: bool,
) -> Vec<Span<'static>> {
    row.iter()
        .map(|cell| {
            let style = if !cell.filled {
                Style::new().fg(theme::current().faint)
            } else if inactive {
                Style::new().fg(theme::dim_color(ramp.color(cell.level)))
            } else {
                Style::new().fg(ramp.color(cell.level))
            };
            Span::styled(cell.ch.to_string(), style)
        })
        .collect()
}

struct GaugeSpec {
    label: String,
    value: String,
    values: Vec<f64>,
    cells: usize,
    scale: RasterScale,
    ramp: theme::BrailleRamp,
    inactive: bool,
    label_style: Style,
    value_style: Style,
}

/// Render labelled one-row braille gauges side by side onto a single line.
fn gauge_line(specs: &[GaugeSpec]) -> Line<'static> {
    if specs.is_empty() {
        return Line::default();
    }
    let label_w = specs
        .iter()
        .map(|spec| spec.label.chars().count())
        .max()
        .unwrap_or(0)
        + 1;
    let value_w = specs
        .iter()
        .map(|spec| spec.value.chars().count())
        .max()
        .unwrap_or(0)
        + 1;
    let mut spans = Vec::new();
    for spec in specs {
        let grid = raster(&spec.values, spec.cells, 1, spec.scale);
        spans.push(Span::styled(
            format!("{:<label_w$}", spec.label),
            spec.label_style,
        ));
        spans.extend(raster_row_spans(&grid[0], spec.ramp, spec.inactive));
        spans.push(Span::styled(
            format!(" {:<value_w$}", spec.value),
            spec.value_style,
        ));
    }
    Line::from(spans)
}

fn graph_cells(width: u16, wide: usize, mid: usize, narrow: usize) -> usize {
    if width >= 120 {
        wide
    } else if width >= 90 {
        mid
    } else {
        narrow
    }
}

/// One-row persistent prefill/decode braille graph line for an engine.
fn engine_graph_line(app: &App, engine: &EngineSnapshot, width: u16) -> Line<'static> {
    let now = situation::EngineNow::from_engine(engine);
    let history = app.history.engine(&engine.upstream);
    let prefill_values = history_or(history.map(|h| h.prefill_tps.snapshot()), now.prefill_tps);
    let decode_values = history_or(history.map(|h| h.decode_tps.snapshot()), now.decode_tps);
    let prefill_peak = history.map_or(0.0, |h| h.prefill_tps.peak);
    let decode_peak = history.map_or(0.0, |h| h.decode_tps.peak);
    let prefill_active = engine.gen.up && now.prefill_slots > 0;
    let decode_active = engine.gen.up && now.decode_slots > 0;
    let cells = graph_cells(width, 16, 11, 7);
    let specs = vec![
        GaugeSpec {
            label: " ▲ pre ".into(),
            value: format!("{:.1} t/s", now.prefill_tps),
            values: prefill_values,
            cells,
            scale: rate_scale(prefill_peak, now.prefill_tps),
            ramp: theme::BrailleRamp::Activity,
            inactive: !prefill_active,
            label_style: if prefill_active {
                theme::info()
            } else {
                theme::muted()
            },
            value_style: if prefill_active {
                theme::text()
            } else {
                theme::muted()
            },
        },
        GaugeSpec {
            label: "  ▼ dec ".into(),
            value: format!("{:.1} t/s", now.decode_tps),
            values: decode_values,
            cells,
            scale: rate_scale(decode_peak, now.decode_tps),
            ramp: theme::BrailleRamp::Activity,
            inactive: !decode_active,
            label_style: if decode_active {
                theme::live()
            } else {
                theme::muted()
            },
            value_style: if decode_active {
                theme::text()
            } else {
                theme::muted()
            },
        },
    ];
    gauge_line(&specs)
}

fn engine_table_lines(app: &App, width: u16) -> Vec<Line<'static>> {
    let snapshot = &app.snapshot;
    if snapshot.engines.is_empty() {
        return vec![Line::from(Span::styled(
            " No engine telemetry (router unavailable and direct endpoint down)",
            theme::muted(),
        ))];
    }
    let mut lines = Vec::new();
    for engine in &snapshot.engines {
        append_engine_lines(&mut lines, app, engine, snapshot, width);
    }
    lines
}

/// Append one engine header, its persistent graph line and all slot rows.
fn append_engine_lines(
    lines: &mut Vec<Line<'static>>,
    app: &App,
    engine: &EngineSnapshot,
    snapshot: &crate::model::Snapshot,
    width: u16,
) {
    lines.push(engine_header_line(engine, snapshot, width));
    lines.push(engine_graph_line(app, engine, width));
    for slot in &engine.gen.slots {
        lines.push(slot_row_line(app, engine, slot, width));
    }
}

fn engine_header_line(
    engine: &EngineSnapshot,
    snapshot: &crate::model::Snapshot,
    width: u16,
) -> Line<'static> {
    let short_done = width < 120;
    let port = engine
        .gen
        .effective_port
        .or_else(|| {
            engine
                .base_url
                .rsplit_once(':')
                .and_then(|(_, p)| p.parse().ok())
        })
        .map_or_else(|| "—".into(), |p| p.to_string());
    let state = if engine.gen.up { "ready" } else { "down" };
    let gpu = situation::engine_gpu_tag(engine, &snapshot.gpu_processes);
    let cap = situation::engine_cap_label(engine);
    let done = situation::compact_done_label(engine, short_done);
    let mut spans = vec![
        Span::styled(format!(" {} ", engine.upstream), theme::title()),
        Span::styled(format!(":{port} "), theme::muted()),
        Span::styled(
            format!("{state:<5} "),
            if engine.gen.up {
                theme::info()
            } else {
                theme::warn()
            },
        ),
    ];
    if let Some(gpu) = gpu {
        spans.push(Span::styled(format!("{gpu:<4} "), theme::gold_muted()));
    }
    if let Some(cap) = cap {
        spans.push(Span::styled(format!("{cap}  "), theme::muted()));
    }
    if width >= 80 {
        spans.push(Span::styled(done, theme::text()));
    }
    if width >= 110 {
        if let Some(io) = &engine.gen.checkpoint_io {
            spans.push(Span::styled(
                format!(
                    "  · KV {} s{} {:.0}ms",
                    io.operation, io.slot, io.milliseconds
                ),
                theme::muted(),
            ));
        }
    }
    Line::from(spans)
}

fn slot_row_line(
    app: &App,
    engine: &EngineSnapshot,
    slot: &crate::model::SlotSnapshot,
    width: u16,
) -> Line<'static> {
    let key = (engine.upstream.clone(), slot.id);
    let selected = app.focus_slot.as_ref() == Some(&key);
    let marker = if selected { "▸" } else { " " };
    let marker_style = if selected {
        theme::gold_muted()
    } else {
        theme::muted()
    };
    let phase = situation::slot_phase(slot);
    let window = slot
        .n_ctx
        .or(engine.gen.n_ctx)
        .map_or_else(|| "—".into(), |v| v.to_string());
    let filled = slot.filled.map_or_else(|| "—".into(), |v| v.to_string());
    let history = app.history.slot(&key);
    let context_ratio = situation::slot_context_ratio(engine, slot).unwrap_or(0.0);
    let context_values = history_or(history.map(|h| h.context_pct.snapshot()), context_ratio);
    let cells = graph_cells(width, 12, 9, 6);
    let row = raster(
        &context_values,
        cells,
        1,
        RasterScale::Fixed { min: 0.0, max: 1.0 },
    );
    let inactive = phase == situation::SlotPhase::Idle;
    let (phase_text, phase_style) = match phase {
        situation::SlotPhase::Prefill => ("▲ pre", theme::info().add_modifier(Modifier::BOLD)),
        situation::SlotPhase::Decode => ("▼ dec", theme::live().add_modifier(Modifier::BOLD)),
        situation::SlotPhase::Idle => ("○ idle", theme::muted()),
    };
    let rate_text = match phase {
        situation::SlotPhase::Idle => "—".to_string(),
        _ => format!("{:>5.1} t/s", situation::slot_rate(slot)),
    };
    let rate_style = if inactive {
        theme::muted()
    } else {
        theme::text()
    };
    let mut spans = vec![
        Span::styled(format!(" {marker} s{:<2} ", slot.id), marker_style),
        Span::styled(format!("{phase_text:<7}"), phase_style),
        Span::styled(format!("{rate_text:<10}"), rate_style),
    ];
    spans.extend(raster_row_spans(
        &row[0],
        theme::BrailleRamp::Capacity,
        inactive,
    ));
    spans.push(Span::styled(
        format!(" {:>3.0}% ctx ", 100.0 * context_ratio),
        theme::muted(),
    ));
    let count = match phase {
        situation::SlotPhase::Idle => format!("{filled}/{window}"),
        situation::SlotPhase::Prefill => {
            let total = slot.prompt_total.or(slot.filled).unwrap_or(0);
            format!("{}/{}", slot.prompt_processed.unwrap_or(0), total)
        }
        situation::SlotPhase::Decode => format!("{} gen", slot.n_decoded),
    };
    spans.push(Span::styled(
        format!(" {count:<14}"),
        if inactive {
            theme::muted()
        } else {
            theme::text()
        },
    ));
    if !inactive {
        if let Some(task) = slot.id_task {
            spans.push(Span::styled(format!(" task {task}"), theme::muted()));
        }
    }
    Line::from(spans)
}

/// One-row persistent prefill/decode/context braille graph line for a slot.
fn slot_graph_line(
    app: &App,
    engine: &EngineSnapshot,
    slot: &crate::model::SlotSnapshot,
    width: u16,
) -> Line<'static> {
    let key = (engine.upstream.clone(), slot.id);
    let history = app.history.slot(&key);
    let engine_history = app.history.engine(&engine.upstream);
    let prefill_peak = engine_history.map_or(0.0, |h| h.prefill_tps.peak);
    let decode_peak = engine_history.map_or(0.0, |h| h.decode_tps.peak);
    let phase = situation::slot_phase(slot);
    let prefill_rate = slot.prompt_tps.unwrap_or(0.0);
    let decode_rate = slot.decode_tps.unwrap_or(0.0);
    let context = situation::slot_context_ratio(engine, slot).unwrap_or(0.0);
    let cells = graph_cells(width, 10, 7, 4);
    let pre_active = phase == situation::SlotPhase::Prefill;
    let dec_active = phase == situation::SlotPhase::Decode;
    let ctx_active = slot.is_processing;
    let specs = vec![
        GaugeSpec {
            label: " ▲ pre ".into(),
            value: format!("{:.1} t/s", prefill_rate),
            values: history_or(history.map(|h| h.prefill_tps.snapshot()), prefill_rate),
            cells,
            scale: rate_scale(prefill_peak, prefill_rate),
            ramp: theme::BrailleRamp::Activity,
            inactive: !pre_active,
            label_style: if pre_active {
                theme::info()
            } else {
                theme::muted()
            },
            value_style: if pre_active {
                theme::text()
            } else {
                theme::muted()
            },
        },
        GaugeSpec {
            label: "  ▼ dec ".into(),
            value: format!("{:.1} t/s", decode_rate),
            values: history_or(history.map(|h| h.decode_tps.snapshot()), decode_rate),
            cells,
            scale: rate_scale(decode_peak, decode_rate),
            ramp: theme::BrailleRamp::Activity,
            inactive: !dec_active,
            label_style: if dec_active {
                theme::live()
            } else {
                theme::muted()
            },
            value_style: if dec_active {
                theme::text()
            } else {
                theme::muted()
            },
        },
        GaugeSpec {
            label: "  ctx ".into(),
            value: format!("{:.0}%", context * 100.0),
            values: history_or(history.map(|h| h.context_pct.snapshot()), context),
            cells,
            scale: RasterScale::Fixed { min: 0.0, max: 1.0 },
            ramp: theme::BrailleRamp::Capacity,
            inactive: !ctx_active,
            label_style: if ctx_active {
                theme::info()
            } else {
                theme::muted()
            },
            value_style: if ctx_active {
                theme::text()
            } else {
                theme::muted()
            },
        },
    ];
    gauge_line(&specs)
}

fn focus_block_lines(app: &App, width: u16, limit: usize) -> Vec<Line<'static>> {
    let Some((engine, slot)) = app.focused() else {
        return vec![
            section_rule("FOCUS", width),
            Line::from(Span::styled(
                " no slot selected · ↑↓ select a slot",
                theme::muted(),
            )),
        ];
    };
    let title = format!("FOCUS {} · s{}", engine.upstream, slot.id);
    let mut lines = vec![section_rule(&title, width)];
    lines.push(slot_graph_line(app, engine, slot, width));
    let scale_hint = if width >= 110 && limit >= 2 {
        focus_scale_hint(app, engine)
    } else {
        None
    };
    let detail_limit = if scale_hint.is_some() {
        limit.saturating_sub(1)
    } else {
        limit.max(1)
    };
    let details = situation::focus_lines(engine, slot, &app.snapshot);
    for (index, detail) in details.into_iter().take(detail_limit).enumerate() {
        let style = if index == 0 {
            theme::text()
        } else {
            theme::muted()
        };
        lines.push(Line::from(Span::styled(format!(" {detail}"), style)));
    }
    if let Some(hint) = scale_hint {
        lines.push(Line::from(Span::styled(format!(" {hint}"), theme::muted())));
    }
    lines
}

/// Wide-terminal note exposing the sticky rate ceilings behind focus colour.
fn focus_scale_hint(app: &App, engine: &EngineSnapshot) -> Option<String> {
    let now = situation::EngineNow::from_engine(engine);
    let history = app.history.engine(&engine.upstream);
    let prefill_peak = history.map_or(0.0, |h| h.prefill_tps.peak);
    let decode_peak = history.map_or(0.0, |h| h.decode_tps.peak);
    let pre_max = rate_scale_max(prefill_peak, now.prefill_tps);
    let dec_max = rate_scale_max(decode_peak, now.decode_tps);
    Some(format!("scale pre {pre_max:.0} t/s · dec {dec_max:.0} t/s"))
}

fn render_gpu_section(frame: &mut Frame, area: Rect, app: &App) {
    if area.height >= 12 {
        let rows = Layout::vertical([Constraint::Length(1), Constraint::Min(0)]).split(area);
        render_host_line(frame, rows[0], app);
        render_gpu(frame, rows[1], app);
        return;
    }
    let rows_per_gpu = if area.height >= 5 { 2 } else { 1 };
    let lines = compact_gpu_lines(app, area.width, rows_per_gpu);
    render_lines(frame, area, lines);
}

fn host_line_spans(app: &App, width: u16) -> Line<'static> {
    let snapshot = &app.snapshot;
    let avail = snapshot.host.mem_available_mib as f64;
    let values = history_or(Some(app.history.host_mem_available_mib.snapshot()), avail);
    let cells = graph_cells(width, 8, 6, 4);
    let row = raster(&values, cells, 1, RasterScale::Auto { floor: 1.0 });
    let free = snapshot
        .gpus
        .iter()
        .filter(|gpu| gpu.vram_total_mib > 0)
        .map(|gpu| {
            format!(
                "GPU{} {:.1}G free",
                gpu.index,
                gpu.vram_total_mib.saturating_sub(gpu.vram_used_mib) as f64 / 1024.0
            )
        })
        .collect::<Vec<_>>()
        .join(" · ");
    let mut spans = vec![Span::styled(
        format!(" HOST {:.1} GiB available ", avail / 1024.0),
        theme::muted(),
    )];
    spans.extend(raster_row_spans(
        &row[0],
        theme::BrailleRamp::Activity,
        false,
    ));
    if !free.is_empty() {
        spans.push(Span::styled(format!(" · {free}"), theme::muted()));
    }
    Line::from(spans)
}

fn render_host_line(frame: &mut Frame, area: Rect, app: &App) {
    frame.render_widget(
        Paragraph::new(host_line_spans(app, area.width)).style(Style::new().bg(theme::BG())),
        area,
    );
}

fn inline_gauge_spans(
    label: &str,
    value: String,
    values: Vec<f64>,
    cells: usize,
    scale: RasterScale,
    ramp: theme::BrailleRamp,
) -> Vec<Span<'static>> {
    let row = raster(&values, cells, 1, scale);
    let mut spans = vec![Span::styled(format!("{label} "), theme::muted())];
    spans.extend(raster_row_spans(&row[0], ramp, false));
    spans.push(Span::styled(format!(" {value} "), theme::text()));
    spans
}

fn compact_gpu_lines(app: &App, width: u16, rows_per_gpu: usize) -> Vec<Line<'static>> {
    let snapshot = &app.snapshot;
    let mut lines = vec![host_line_spans(app, width)];
    if snapshot.gpus.is_empty() {
        lines.push(Line::from(Span::styled(
            " GPU telemetry unavailable",
            theme::muted(),
        )));
        return lines;
    }
    let cells = if width >= 110 { 8 } else { 5 };
    let small = if width >= 110 { 6 } else { 4 };
    let tiny = if width >= 110 { 5 } else { 3 };
    for gpu in &snapshot.gpus {
        let hist = app.history.gpu(gpu.index);
        let used = gpu.vram_used_mib as f64;
        let total = gpu.vram_total_mib as f64;
        let vram_ratio = if total > 0.0 { used / total } else { 0.0 };
        let power_ratio = ratio(gpu.power_w, gpu.power_limit_w);
        let vram_values = history_or(hist.map(|h| h.vram_ratio.snapshot()), vram_ratio);
        let util_values = history_or(
            hist.map(|h| h.util_ratio.snapshot()),
            gpu.util_pct as f64 / 100.0,
        );
        let temp_values = history_or(hist.map(|h| h.temp_c.snapshot()), gpu.temp_c as f64);
        let power_values = history_or(hist.map(|h| h.power_ratio.snapshot()), power_ratio);
        let clock_values = history_or(
            hist.map(|h| h.sm_clock_mhz.snapshot()),
            gpu.sm_clock_mhz as f64,
        );
        if rows_per_gpu >= 2 {
            let name = gpu
                .name
                .trim_start_matches("NVIDIA GeForce ")
                .trim_start_matches("NVIDIA ");
            let mut first = vec![Span::styled(
                format!(" GPU{} {} ", gpu.index, name),
                theme::gold_muted(),
            )];
            first.extend(inline_gauge_spans(
                "VRAM",
                format!("{:.1}/{:.1}G", used / 1024.0, total / 1024.0),
                vram_values,
                cells,
                RasterScale::Fixed { min: 0.0, max: 1.0 },
                theme::BrailleRamp::Capacity,
            ));
            first.extend(inline_gauge_spans(
                "Util",
                format!("{}%", gpu.util_pct),
                util_values,
                cells,
                RasterScale::Fixed { min: 0.0, max: 1.0 },
                theme::BrailleRamp::Activity,
            ));
            first.extend(inline_gauge_spans(
                "T",
                format!("{}C", gpu.temp_c),
                temp_values,
                small,
                RasterScale::Fixed {
                    min: 0.0,
                    max: 100.0,
                },
                theme::BrailleRamp::Heat,
            ));
            lines.push(Line::from(first));
            let mut second = vec![Span::styled("    ", theme::muted())];
            second.extend(inline_gauge_spans(
                "Power",
                format!("{:.0}/{:.0}W", gpu.power_w, gpu.power_limit_w),
                power_values,
                cells,
                RasterScale::Fixed { min: 0.0, max: 1.0 },
                theme::BrailleRamp::Power,
            ));
            second.extend(inline_gauge_spans(
                "Clk",
                format!("{}/{} MHz", gpu.sm_clock_mhz, gpu.mem_clock_mhz),
                clock_values,
                cells,
                RasterScale::Fixed {
                    min: 0.0,
                    max: 2000.0,
                },
                theme::BrailleRamp::Pulse,
            ));
            let procs = snapshot
                .gpu_processes
                .iter()
                .filter(|p| p.gpu_index == Some(gpu.index))
                .count();
            let pcie = if gpu.pcie_gen_max > 0 {
                format!(
                    "· PCIe G{}x{} · ",
                    gpu.pcie_gen_current, gpu.pcie_width_current
                )
            } else {
                String::new()
            };
            second.push(Span::styled(format!("{pcie}{procs} proc"), theme::muted()));
            lines.push(Line::from(second));
        } else {
            let mut first = vec![Span::styled(
                format!(" GPU{} ", gpu.index),
                theme::gold_muted(),
            )];
            first.extend(inline_gauge_spans(
                "VRAM",
                format!("{:.1}G", used / 1024.0),
                vram_values,
                tiny + 1,
                RasterScale::Fixed { min: 0.0, max: 1.0 },
                theme::BrailleRamp::Capacity,
            ));
            first.extend(inline_gauge_spans(
                "Util",
                format!("{}%", gpu.util_pct),
                util_values,
                tiny + 1,
                RasterScale::Fixed { min: 0.0, max: 1.0 },
                theme::BrailleRamp::Activity,
            ));
            first.extend(inline_gauge_spans(
                "T",
                format!("{}C", gpu.temp_c),
                temp_values,
                tiny,
                RasterScale::Fixed {
                    min: 0.0,
                    max: 100.0,
                },
                theme::BrailleRamp::Heat,
            ));
            first.extend(inline_gauge_spans(
                "P",
                format!("{:.0}W", gpu.power_w),
                power_values,
                tiny,
                RasterScale::Fixed { min: 0.0, max: 1.0 },
                theme::BrailleRamp::Power,
            ));
            first.extend(inline_gauge_spans(
                "Clk",
                format!("{}M", gpu.sm_clock_mhz),
                clock_values,
                tiny,
                RasterScale::Fixed {
                    min: 0.0,
                    max: 2000.0,
                },
                theme::BrailleRamp::Pulse,
            ));
            lines.push(Line::from(first));
        }
    }
    lines
}

fn split_line_for_gpu(snapshot: &crate::model::Snapshot, gpu_index: u8) -> String {
    for engine in &snapshot.engines {
        let Some(split) = &engine.gen.split else {
            continue;
        };
        let pid = engine.gen.model_pid;
        let placed_here = snapshot
            .gpu_processes
            .iter()
            .any(|p| p.gpu_index == Some(gpu_index) && Some(p.pid) == pid);
        let device = if split.devices.len() > 1 {
            split.device_for(gpu_index)
        } else if placed_here {
            split.devices.first()
        } else {
            None
        };
        let Some(device) = device else {
            continue;
        };
        return device_line(device);
    }
    String::new()
}

fn device_line(device: &crate::model::SplitDeviceSnapshot) -> String {
    let cap = if device.sm_cap_applied {
        format!(
            "cap {:.2} ({} / {} SM)",
            device.sm_cap_requested, device.sm_cap_target_sms, device.sm_cap_total_sms
        )
    } else if device.sm_cap_requested < 1.0 {
        format!("cap {:.2} NOT applied", device.sm_cap_requested)
    } else {
        "uncapped".into()
    };
    format!(
        "{}L · {} visits · {} full-attn KV · {:.2} GiB · {cap}",
        device.physical_layers,
        device.visits,
        device.full_attn_visits,
        device.weights_mib / 1024.0
    )
}

fn render_gpu(frame: &mut Frame, area: Rect, app: &App) {
    let gpus = &app.snapshot.gpus;
    if gpus.is_empty() {
        frame.render_widget(
            Paragraph::new(Span::styled(" GPU telemetry unavailable", theme::muted())),
            area,
        );
        return;
    }
    let split = if area.width >= 72 && (1..=2).contains(&gpus.len()) {
        let cards = Layout::vertical([Constraint::Length(10), Constraint::Min(0)]).split(area);
        Layout::horizontal(vec![Constraint::Ratio(1, gpus.len() as u32); gpus.len()])
            .spacing(1)
            .split(cards[0])
    } else {
        Layout::vertical(vec![Constraint::Length(10); gpus.len()]).split(area)
    };
    for (gpu, bounds) in gpus.iter().zip(split.iter().copied()) {
        if bounds.height < 3 {
            continue;
        }
        let name = gpu
            .name
            .trim_start_matches("NVIDIA GeForce ")
            .trim_start_matches("NVIDIA ");
        let title = format!(" GPU{} · {} ", gpu.index, name);
        let block = panel(&title);
        let inner = block.inner(bounds);
        frame.render_widget(block, bounds);
        let rows = Layout::vertical([Constraint::Length(1); 8]).split(inner);
        let hist = app.history.gpu(gpu.index);
        let used = gpu.vram_used_mib as f64;
        let total = gpu.vram_total_mib as f64;
        if total > 0.0 {
            render_metric_row(
                frame,
                rows[0],
                MetricRow {
                    label: "VRAM",
                    ratio: ratio(used, total),
                    value: format!("{:.1}/{:.1} GiB", used / 1024.0, total / 1024.0),
                    values: history_or(hist.map(|h| h.vram_ratio.snapshot()), ratio(used, total)),
                    scale: RasterScale::Fixed { min: 0.0, max: 1.0 },
                    ramp: theme::BrailleRamp::Capacity,
                },
            );
        }
        render_metric_row(
            frame,
            rows[1],
            MetricRow {
                label: "Util",
                ratio: gpu.util_pct as f64 / 100.0,
                value: format!("{}%", gpu.util_pct),
                values: history_or(
                    hist.map(|h| h.util_ratio.snapshot()),
                    gpu.util_pct as f64 / 100.0,
                ),
                scale: RasterScale::Fixed { min: 0.0, max: 1.0 },
                ramp: theme::BrailleRamp::Activity,
            },
        );
        if gpu.temp_c > 0 {
            render_metric_row(
                frame,
                rows[2],
                MetricRow {
                    label: "Temp",
                    ratio: gpu.temp_c as f64 / 100.0,
                    value: format!("{} °C", gpu.temp_c),
                    values: history_or(hist.map(|h| h.temp_c.snapshot()), gpu.temp_c as f64),
                    scale: RasterScale::Fixed {
                        min: 0.0,
                        max: 100.0,
                    },
                    ramp: theme::BrailleRamp::Heat,
                },
            );
        }
        if gpu.power_w > 0.0 && rows[3].height > 0 {
            render_metric_row(
                frame,
                rows[3],
                MetricRow {
                    label: "Power",
                    ratio: ratio(gpu.power_w, gpu.power_limit_w),
                    value: format!("{:.0} W", gpu.power_w),
                    values: history_or(
                        hist.map(|h| h.power_ratio.snapshot()),
                        ratio(gpu.power_w, gpu.power_limit_w),
                    ),
                    scale: RasterScale::Fixed { min: 0.0, max: 1.0 },
                    ramp: theme::BrailleRamp::Power,
                },
            );
        }
        if gpu.sm_clock_mhz > 0 && rows[4].height > 0 {
            render_metric_row(
                frame,
                rows[4],
                MetricRow {
                    label: "Clocks",
                    ratio: gpu.sm_clock_mhz as f64 / 2000.0,
                    value: format!("{}/{} MHz", gpu.sm_clock_mhz, gpu.mem_clock_mhz),
                    values: history_or(
                        hist.map(|h| h.sm_clock_mhz.snapshot()),
                        gpu.sm_clock_mhz as f64,
                    ),
                    scale: RasterScale::Fixed {
                        min: 0.0,
                        max: 2000.0,
                    },
                    ramp: theme::BrailleRamp::Pulse,
                },
            );
        }
        let free_mib = gpu.vram_total_mib.saturating_sub(gpu.vram_used_mib);
        let pcie = if gpu.pcie_gen_max > 0 {
            format!(
                "PCIe Gen{} x{} / max Gen{} x{} · {:.1} GiB free",
                gpu.pcie_gen_current,
                gpu.pcie_width_current,
                gpu.pcie_gen_max,
                gpu.pcie_width_max,
                free_mib as f64 / 1024.0
            )
        } else if total > 0.0 {
            format!("{:.1} GiB free", free_mib as f64 / 1024.0)
        } else {
            String::new()
        };
        frame.render_widget(
            Paragraph::new(Span::styled(pcie, theme::muted()))
                .style(Style::new().bg(theme::PANEL())),
            rows[5],
        );
        let split_line = split_line_for_gpu(&app.snapshot, gpu.index);
        frame.render_widget(
            Paragraph::new(Span::styled(split_line, theme::gold_muted()))
                .style(Style::new().bg(theme::PANEL())),
            rows[6],
        );
        let processes = app
            .snapshot
            .gpu_processes
            .iter()
            .filter(|process| process.gpu_index == Some(gpu.index))
            .map(|process| {
                format!(
                    "{} {} MiB",
                    process.name.rsplit('/').next().unwrap_or(&process.name),
                    process.vram_mib
                )
            })
            .take(3)
            .collect::<Vec<_>>()
            .join(" · ");
        frame.render_widget(
            Paragraph::new(Span::styled(processes, theme::muted()))
                .style(Style::new().bg(theme::PANEL())),
            rows[7],
        );
    }
}

struct MetricRow {
    label: &'static str,
    value: String,
    ratio: f64,
    values: Vec<f64>,
    scale: RasterScale,
    ramp: theme::BrailleRamp,
}

/// A GPU metric row: label | braille time-series raster | value.
fn render_metric_row(frame: &mut Frame, area: Rect, metric: MetricRow) {
    let cols = Layout::horizontal([
        Constraint::Length(8),
        Constraint::Min(0),
        Constraint::Length(18),
    ])
    .split(area);
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            metric.label,
            theme::gauge_label_style(metric.ramp, metric.ratio),
        ))),
        cols[0],
    );
    let cells = cols[1].width as usize;
    if cells > 0 {
        let grid = raster(&metric.values, cells, 1, metric.scale);
        let spans = raster_row_spans(&grid[0], metric.ramp, false);
        frame.render_widget(
            Paragraph::new(Line::from(spans)).style(Style::new().bg(theme::PANEL())),
            cols[1],
        );
    }
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            metric.value,
            theme::gauge_value_style(metric.ramp, metric.ratio),
        ))),
        cols[2],
    );
}

fn render_caduceus(frame: &mut Frame, area: Rect, app: &App, menu: &CaduceusMenu) {
    let lanes = menu.matching(&app.snapshot.caduceus.lanes);
    let width = area.width.min(88);
    let height = area
        .height
        .min((app.snapshot.caduceus.lanes.len() + 5).clamp(8, 29) as u16);
    let rect = Rect::new(
        area.x + (area.width - width) / 2,
        area.y + (area.height - height) / 2,
        width,
        height,
    );
    let block = panel(" Caduceus · Router ");
    let rows = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Min(0),
        Constraint::Length(1),
    ])
    .split(block.inner(rect));
    frame.render_widget(Clear, rect);
    frame.render_widget(block, rect);
    frame.render_widget(
        Paragraph::new(Span::styled(
            app.snapshot.caduceus.summary(),
            theme::title(),
        )),
        rows[0],
    );
    frame.render_widget(
        Paragraph::new(Span::styled(
            caduceus_catalog_label(app, menu, lanes.len()),
            theme::muted(),
        )),
        rows[1],
    );
    render_caduceus_lanes(frame, rows[2], &lanes, menu.selected.as_deref());
    render_caduceus_action(frame, rows[3], app);
}

fn caduceus_catalog_label(app: &App, menu: &CaduceusMenu, visible: usize) -> String {
    let matches = if visible == 1 { "match" } else { "matches" };
    if menu.editing {
        return format!(
            "Search: {}▏ · {visible} {matches} · Enter apply · Esc clear",
            menu.query
        );
    }
    if !menu.query.is_empty() {
        return format!("Search: {} · {visible} {matches}", menu.query);
    }
    app.snapshot.caduceus.catalog_count.map_or_else(
        || "Catalog unavailable · r to sync".into(),
        |count| format!("{count} catalog models"),
    )
}

fn render_caduceus_lanes(
    frame: &mut Frame,
    area: Rect,
    lanes: &[&crate::caduceus::Lane],
    selected: Option<&str>,
) {
    let capacity = area.height as usize;
    let index = lanes
        .iter()
        .position(|lane| lane.model.as_str() == selected.unwrap_or_default())
        .unwrap_or(0);
    let start = index.saturating_add(1).saturating_sub(capacity);
    let entries: Vec<Line<'_>> = lanes
        .iter()
        .skip(start)
        .take(capacity)
        .map(|lane| caduceus_lane(lane, lane.model.as_str() == selected.unwrap_or_default()))
        .collect();
    frame.render_widget(Paragraph::new(entries), area);
}

fn caduceus_lane(lane: &crate::caduceus::Lane, highlighted: bool) -> Line<'static> {
    let prefix = if highlighted { " › " } else { "   " };
    let state = lane.remaining.map_or_else(
        || if lane.in_route { "Eligible" } else { "Catalog" }.into(),
        |seconds| {
            let reason = lane.reason.as_deref().unwrap_or("reason unavailable");
            format!("Parked {seconds}s · {reason}")
        },
    );
    let model_style = if highlighted {
        theme::title().bg(theme::current().user_bg)
    } else {
        theme::text()
    };
    let state_style = if lane.remaining.is_some() {
        theme::warn()
    } else {
        theme::muted()
    };
    Line::from(vec![
        Span::styled(format!("{prefix}{}", lane.model), model_style),
        Span::styled(format!("  {state}"), state_style),
    ])
}

fn render_caduceus_action(frame: &mut Frame, area: Rect, app: &App) {
    let action = if app.action_running {
        Some((true, "Working…"))
    } else {
        app.action_status
            .as_ref()
            .map(|(ok, message)| (*ok, message.as_str()))
    };
    if let Some((ok, message)) = action {
        frame.render_widget(
            Paragraph::new(Span::styled(
                message,
                if ok { theme::info() } else { theme::warn() },
            )),
            area,
        );
    }
}

fn render_menu(frame: &mut Frame, area: Rect, menu: &Menu) {
    let (title, index, choices) = match menu {
        Menu::Actions(index) => (
            " Actions ",
            *index,
            vec![
                "Switch profile".into(),
                "Start service".into(),
                "Restart service".into(),
                "Stop service".into(),
            ],
        ),
        Menu::Profiles(index, profiles) => (
            " Select profile ",
            *index,
            profiles
                .iter()
                .map(|p| {
                    if p.description.is_empty() {
                        p.name.clone()
                    } else {
                        format!("{}  ·  {}", p.name, p.description)
                    }
                })
                .collect(),
        ),
        Menu::Caduceus(_) => return,
    };
    let width = area.width.min(72);
    let height = area.height.min((choices.len() + 3).clamp(5, 17) as u16);
    let rect = Rect::new(
        area.x + (area.width - width) / 2,
        area.y + (area.height - height) / 2,
        width,
        height,
    );
    let block = panel(title);
    let inner = block.inner(rect);
    frame.render_widget(Clear, rect);
    frame.render_widget(block, rect);
    let capacity = inner.height.saturating_sub(1) as usize;
    let start = index.saturating_add(1).saturating_sub(capacity);
    let mut lines = choices
        .iter()
        .enumerate()
        .skip(start)
        .take(capacity)
        .map(|(i, choice)| {
            let selected = i == index;
            let prefix = if selected { " › " } else { "   " };
            let style = if selected {
                theme::title().bg(theme::current().user_bg)
            } else {
                theme::text()
            };
            Line::from(Span::styled(format!("{prefix}{choice}"), style))
        })
        .collect::<Vec<_>>();
    if choices.is_empty() {
        lines.push(Line::from(Span::styled(
            "No saved profiles",
            theme::muted(),
        )));
    }
    lines.push(Line::from(Span::styled(
        " ↑↓ move   Enter select   Esc close",
        theme::muted(),
    )));
    frame.render_widget(Paragraph::new(lines), inner);
}

fn log_slot_label(key: &str) -> String {
    key.split_once(':').map_or_else(
        || format!("slot {key}"),
        |(upstream, slot)| format!("{upstream} slot {slot}"),
    )
}

fn render_logs(frame: &mut Frame, area: Rect, app: &mut App, compact: bool) {
    let scope = if app.log_source.is_slot_scoped() {
        app.log_slot.as_deref().map_or_else(
            || " · All slots".into(),
            |key| format!(" · {}", log_slot_label(key)),
        )
    } else if app.log_source == LogSource::Caduceus {
        app.log_route
            .as_ref()
            .map_or_else(String::new, |id| format!(" · {id}"))
    } else {
        String::new()
    };
    let title = format!(" Logs · {}{scope} ", app.log_source.label());
    let block = panel(&title);
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let rows = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(0),
        Constraint::Length(1),
    ])
    .split(inner);
    frame.render_widget(
        Paragraph::new(log_source_chips(app, compact && inner.width < 56)),
        rows[0],
    );
    render_log_entries(frame, rows[1], app, compact);
    frame.render_widget(
        Paragraph::new(Span::styled(log_status(app), theme::muted())),
        rows[2],
    );
}

fn log_source_chips(app: &App, compact: bool) -> Line<'static> {
    let mut chips = LogSource::ALL
        .iter()
        .enumerate()
        .map(|(i, source)| {
            let style = if *source == app.log_source {
                theme::title().bg(theme::current().user_bg)
            } else {
                theme::muted()
            };
            Span::styled(format!(" {} {} ", i + 1, source.label()), style)
        })
        .collect::<Vec<_>>();
    if compact {
        chips = vec![Span::styled(" 1–6 source   [ ] slot", theme::muted())];
    }
    if app.paused_log.is_some() {
        chips.push(Span::styled("   Paused", theme::warn()));
    }
    Line::from(chips)
}

fn render_log_entries(frame: &mut Frame, area: Rect, app: &mut App, compact: bool) {
    let query = app.log_query.to_lowercase();
    let lines = filtered_lines(&app.log_lines(), &query, app.logs_verbose);
    let capacity = area.height as usize;
    app.log_offset = app.log_offset.min(lines.len().saturating_sub(capacity));
    let end = lines.len() - app.log_offset;
    let start = end.saturating_sub(capacity);
    let mut visible = lines[start..end]
        .iter()
        .map(|line| log_entry(line, app.log_source, app.logs_verbose, compact))
        .collect::<Vec<_>>();
    if visible.is_empty() {
        visible.push(Line::from(Span::styled(
            empty_log_message(app.log_source, &query),
            theme::muted(),
        )));
    }
    frame.render_widget(Paragraph::new(visible), area);
}

fn log_entry(line: &str, source: LogSource, verbose: bool, sidebar: bool) -> Line<'_> {
    let short = match (source, verbose) {
        (LogSource::Slots, false) if sidebar => crate::logs::compact_slot(line),
        (LogSource::Caduceus, false) => crate::caduceus::compact_event(line),
        _ => None,
    };
    let text = short.map_or(std::borrow::Cow::Borrowed(line), std::borrow::Cow::Owned);
    let style = if line.contains("error") || line.starts_with("Journal unavailable") {
        theme::warn()
    } else {
        theme::text()
    };
    Line::from(Span::styled(text, style))
}

fn empty_log_message(source: LogSource, query: &str) -> &'static str {
    if !query.is_empty() {
        return "No matching entries";
    }
    match source {
        LogSource::Slots => "No slot-tagged engine output yet",
        LogSource::Caduceus => "No Caduceus router events yet",
        _ => "No entries yet",
    }
}

fn log_status(app: &App) -> String {
    if app.search_open {
        return format!(" Search: {}▏   Enter filter · Esc clear", app.log_query);
    }
    if !app.log_query.is_empty() {
        return format!(" Filter: {}   Esc clear", app.log_query);
    }
    if app.log_source == LogSource::Caduceus && app.log_route.is_some() {
        return " Route events · Esc show all".into();
    }
    let level = if app.logs_verbose {
        "Detail"
    } else {
        "Concise · one row/slot · v Detail"
    };
    format!(" {level} · ↑↓ scroll · End latest")
}

fn filtered_lines(lines: &[String], query: &str, verbose: bool) -> Vec<String> {
    let filtered: Vec<String> = lines
        .iter()
        .filter_map(|line| {
            if !verbose
                && query.is_empty()
                && (line.contains("decode heartbeat") || line.contains("\"meta_only\""))
            {
                return None;
            }
            let line = strip_ansi(line);
            if line.to_lowercase().contains(query) {
                Some(line)
            } else {
                None
            }
        })
        .collect();
    if verbose {
        filtered
    } else {
        crate::logs::collapse_slot_timings(&filtered, true)
    }
}

/// A ratio safe against a zero denominator.
fn ratio(num: f64, den: f64) -> f64 {
    if den == 0.0 {
        0.0
    } else {
        num / den
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::model::{
        DraftSnapshot, EngineSnapshot, GenSnapshot, GpuProcess, GpuSnapshot, HostSnapshot,
        MetricsTotals, SlotSnapshot, Snapshot, SplitDeviceSnapshot, SplitSnapshot,
    };
    use ratatui::{backend::TestBackend, style::Color, Terminal};
    use serde_json::json;

    fn engine(
        name: &str,
        url: &str,
        slots: Vec<SlotSnapshot>,
        totals: MetricsTotals,
    ) -> EngineSnapshot {
        let cap = if name == "gpu1" { 1.0 } else { 0.65 };
        EngineSnapshot {
            upstream: name.into(),
            base_url: url.into(),
            priority: if name == "gpu1" { 0 } else { 1 },
            autosave_unit: None,
            gen: GenSnapshot {
                up: true,
                model: Some("Lapis Occultus".into()),
                model_path: Some("Kintsugi-27B-12G.gguf".into()),
                model_pid: Some(if name == "gpu1" { 812 } else { 813 }),
                n_ctx: Some(184_320),
                n_parallel: Some(slots.len() as u64),
                slots,
                totals,
                split: Some(SplitSnapshot {
                    n_phys_layers: 24,
                    n_visits: 48,
                    hops: 0,
                    output_device: Some(0),
                    devices: vec![SplitDeviceSnapshot {
                        device: 0,
                        name: "CUDA0".into(),
                        physical_layers: 24,
                        visits: 48,
                        full_attn_visits: 8,
                        weights_mib: 8387.7,
                        sm_cap_requested: cap,
                        sm_cap_effective: cap,
                        sm_cap_applied: cap < 1.0,
                        sm_cap_target_sms: if cap < 1.0 { 18 } else { 0 },
                        sm_cap_total_sms: if cap < 1.0 { 28 } else { 0 },
                        ..Default::default()
                    }],
                }),
                ..Default::default()
            },
        }
    }

    fn two_engine_snapshot() -> Snapshot {
        let prefill = SlotSnapshot {
            id: 1,
            id_task: Some(3783),
            is_processing: true,
            prompt_total: Some(121_639),
            prompt_processed: Some(66_081),
            prompt_tps: Some(336.0),
            n_ctx: Some(184_320),
            filled: Some(66_337),
            ..Default::default()
        };
        let idle = SlotSnapshot {
            id: 0,
            id_task: Some(123),
            filled: Some(23),
            n_ctx: Some(184_320),
            ..Default::default()
        };
        let decode = SlotSnapshot {
            id: 0,
            id_task: Some(4235),
            is_processing: true,
            n_decoded: 1362,
            decode_tps: Some(15.0),
            filled: Some(109_403),
            n_ctx: Some(184_320),
            ..Default::default()
        };
        let idle2 = SlotSnapshot {
            id: 1,
            id_task: Some(232),
            filled: Some(867),
            n_ctx: Some(184_320),
            ..Default::default()
        };
        let gpu1 = engine(
            "gpu1",
            "http://127.0.0.1:8281",
            vec![idle, prefill],
            MetricsTotals {
                prompt_tokens_total: 33,
                prompt_tokens_cached_total: 0,
                tokens_predicted_total: 12,
                prompt_tokens_inflight: 66_081,
                prompt_live_tps: 336.0,
                ttft_seconds_sum: Some(10.0),
                ttft_count: Some(2),
                ..Default::default()
            },
        );
        let gpu0 = engine(
            "gpu0",
            "http://127.0.0.1:8280",
            vec![decode, idle2],
            MetricsTotals {
                prompt_tokens_total: 565,
                prompt_tokens_cached_total: 36_770,
                tokens_predicted_total: 324,
                decode_live_tps: 15.0,
                ..Default::default()
            },
        );
        let router = crate::router::parse_status(
            "http://127.0.0.1:8279",
            &json!({
                "upstreams": [
                    {"name":"gpu1","url":"http://127.0.0.1:8281","priority":0,"up":true,"last_ok_age_s":0.2,"reserved":1},
                    {"name":"gpu0","url":"http://127.0.0.1:8280","priority":1,"up":true,"last_ok_age_s":0.3,"reserved":1}
                ],
                "sessions": {"count": 2},
                "counters": {"routed": {"gpu1:1": 5, "gpu0:0": 7}, "affinity_hits": 4, "spills": 1, "failovers": 0},
                "recent": [{"session":"pck:01a27b3a-8b4c-7621-bb10-de14c80fa36c","upstream":"gpu0","slot":0,"reason":"affinity","est_tokens":83423}]
            }),
        );
        Snapshot {
            engines: vec![gpu1, gpu0],
            router,
            host: HostSnapshot {
                mem_available_mib: 24_576,
                mem_total_mib: 32_000,
            },
            service_state: "active".into(),
            configured_profile: Some("kintsugi-inkling2-mini".into()),
            mismatch: false,
            gpus: (0..2)
                .map(|index| GpuSnapshot {
                    index,
                    name: "NVIDIA GeForce RTX 3060".into(),
                    vram_total_mib: 12_288,
                    vram_used_mib: if index == 1 { 10_600 } else { 10_700 },
                    util_pct: 50,
                    temp_c: 50,
                    power_w: 60.0,
                    power_limit_w: 120.0,
                    sm_clock_mhz: 1800,
                    mem_clock_mhz: 7000,
                    ..Default::default()
                })
                .collect(),
            gpu_processes: vec![
                GpuProcess {
                    pid: 812,
                    name: "vitriol-server".into(),
                    vram_mib: 10_960,
                    gpu_index: Some(1),
                },
                GpuProcess {
                    pid: 813,
                    name: "vitriol-server".into(),
                    vram_mib: 10_900,
                    gpu_index: Some(0),
                },
            ],
            logs: Default::default(),
            caduceus: Default::default(),
        }
    }

    fn prepared_app(snapshot: Snapshot) -> App {
        let mut app = App::new(Config::from_env());
        app.apply_snapshot(snapshot);
        for value in [10.0, 40.0, 120.0, 260.0, 336.0] {
            app.history
                .engines
                .entry("gpu1".into())
                .or_default()
                .prefill_tps
                .push(value);
            let prefill = app.history.slots.entry(("gpu1".into(), 1)).or_default();
            prefill.prefill_tps.push(value);
            prefill.prefill_pct.push(value / 400.0);
            prefill.context_pct.push(0.30);
        }
        for value in [5.0, 9.0, 12.0, 14.0, 15.0] {
            app.history
                .engines
                .entry("gpu0".into())
                .or_default()
                .decode_tps
                .push(value);
            let decode = app.history.slots.entry(("gpu0".into(), 0)).or_default();
            decode.decode_tps.push(value);
            decode.context_pct.push(value / 30.0);
        }
        for index in [0u8, 1] {
            let gpu = app.history.gpus.entry(index).or_default();
            for value in [15.0, 30.0, 45.0, 50.0, 50.0] {
                gpu.util_ratio.push(value / 100.0);
            }
            gpu.vram_ratio.push(0.85);
            gpu.temp_c.push(45.0);
            gpu.power_ratio.push(0.5);
            gpu.sm_clock_mhz.push(1700.0);
            gpu.mem_clock_mhz.push(7000.0);
        }
        app
    }

    fn render_dashboard_text(app: &mut App, width: u16, height: u16) -> String {
        render_dashboard_buffer(app, width, height)
            .content
            .chunks(width as usize)
            .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn render_dashboard_buffer(app: &mut App, width: u16, height: u16) -> ratatui::buffer::Buffer {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        terminal.draw(|frame| draw(frame, app)).unwrap();
        terminal.backend().buffer().clone()
    }

    fn is_braille(ch: char) -> bool {
        ('\u{2800}'..='\u{28FF}').contains(&ch)
    }

    #[test]
    fn raster_row_spans_use_ramp_intensity_and_dimmed_inactive_colours() {
        let _theme_lock = theme::THEME_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let ramp = theme::BrailleRamp::Activity;
        let row = vec![
            RasterCell {
                ch: '⣀',
                level: 0.0,
                filled: false,
            },
            RasterCell {
                ch: '⡀',
                level: 0.2,
                filled: true,
            },
            RasterCell {
                ch: '⣿',
                level: 0.8,
                filled: true,
            },
        ];
        let active = raster_row_spans(&row, ramp, false);
        assert_eq!(active[0].style.fg, Some(theme::FAINT()));
        assert_eq!(active[1].style.fg, Some(ramp.color(0.2)));
        assert_eq!(active[2].style.fg, Some(ramp.color(0.8)));
        assert_ne!(active[1].style.fg, active[2].style.fg);

        let inactive = raster_row_spans(&row, ramp, true);
        assert_eq!(inactive[0].style.fg, Some(theme::FAINT()));
        assert_eq!(
            inactive[1].style.fg,
            Some(theme::dim_color(ramp.color(0.2)))
        );
        assert_eq!(
            inactive[2].style.fg,
            Some(theme::dim_color(ramp.color(0.8)))
        );
        assert_ne!(inactive[2].style.fg, Some(theme::MUTED()));
        assert_ne!(inactive[2].style.fg, active[2].style.fg);
    }

    #[test]
    fn dashboard_graphs_are_single_row_and_keep_colour_intensity() {
        let _theme_lock = theme::THEME_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut app = prepared_app(two_engine_snapshot());
        // Nonzero history for an inactive phase proves dimmed ramp colouring.
        for value in [10.0, 40.0, 120.0, 260.0, 336.0] {
            app.history
                .engines
                .entry("gpu0".into())
                .or_default()
                .prefill_tps
                .push(value);
        }
        for (width, height) in [(132u16, 42u16), (100, 30), (80, 24)] {
            let buffer = render_dashboard_buffer(&mut app, width, height);
            let rows = buffer.content.chunks(width as usize).collect::<Vec<_>>();
            let lines: Vec<String> = rows
                .iter()
                .map(|row| row.iter().map(|cell| cell.symbol()).collect())
                .collect();
            for line in &lines {
                let trimmed = line.trim();
                let orphan_braille =
                    !trimmed.is_empty() && trimmed.chars().all(|ch| ch == ' ' || is_braille(ch));
                assert!(
                    !orphan_braille,
                    "{width}x{height}: orphan braille-only line: {line:?}"
                );
            }
            assert_eq!(
                lines.iter().filter(|line| line.contains("▲ pre")).count(),
                4,
                "{width}x{height}: prefill labels"
            );
            assert_eq!(
                lines.iter().filter(|line| line.contains("▼ dec")).count(),
                4,
                "{width}x{height}: decode labels"
            );
            let paired = lines
                .iter()
                .filter(|line| line.contains("▲ pre") && line.contains("▼ dec"))
                .count();
            assert_eq!(
                paired, 3,
                "{width}x{height}: engine+focus graph lines must each be one row"
            );

            let braille_fgs: std::collections::HashSet<Color> = rows
                .iter()
                .flat_map(|row| row.iter())
                .filter(|cell| cell.symbol().chars().next().is_some_and(is_braille))
                .map(|cell| cell.fg)
                .collect();
            assert!(
                braille_fgs.contains(&theme::FAINT()),
                "{width}x{height}: missing faint baseline cells"
            );
            assert!(
                !braille_fgs.contains(&theme::MUTED()),
                "{width}x{height}: flat muted braille colour is back"
            );
            assert!(
                braille_fgs.len() >= 3,
                "{width}x{height}: expected multiple ramp intensities, got {braille_fgs:?}"
            );

            let cells = graph_cells(width, 16, 11, 7);
            let active_history = app.history.engine("gpu1").expect("gpu1 history");
            let active_values = active_history.prefill_tps.snapshot();
            let active_grid = raster(
                &active_values,
                cells,
                1,
                rate_scale(active_history.prefill_tps.peak, 336.0),
            );
            let active_colors: Vec<Color> = active_grid[0]
                .iter()
                .filter(|cell| cell.filled)
                .map(|cell| theme::BrailleRamp::Activity.color(cell.level))
                .collect();
            assert!(!active_colors.is_empty());
            for color in active_colors {
                assert!(
                    braille_fgs.contains(&color),
                    "{width}x{height}: missing active ramp colour {color:?}"
                );
            }

            let inactive_history = app.history.engine("gpu0").expect("gpu0 history");
            let inactive_values = inactive_history.prefill_tps.snapshot();
            let inactive_grid = raster(
                &inactive_values,
                cells,
                1,
                rate_scale(inactive_history.prefill_tps.peak, 336.0),
            );
            let inactive_colors: Vec<Color> = inactive_grid[0]
                .iter()
                .filter(|cell| cell.filled)
                .map(|cell| theme::dim_color(theme::BrailleRamp::Activity.color(cell.level)))
                .collect();
            assert!(!inactive_colors.is_empty());
            for color in inactive_colors {
                assert!(
                    braille_fgs.contains(&color),
                    "{width}x{height}: missing dimmed inactive colour {color:?}"
                );
            }
        }
    }

    #[test]
    fn slot_rows_have_fixed_raster_column_and_sorted_ids() {
        let mut snapshot = two_engine_snapshot();
        for engine in &mut snapshot.engines {
            engine.gen.slots.reverse();
        }
        let mut app = prepared_app(snapshot);
        for (width, height) in [(132u16, 42u16), (100, 30), (80, 24)] {
            let text = render_dashboard_text(&mut app, width, height);
            let slot_lines: Vec<&str> = text
                .lines()
                .filter(|line| {
                    (line.contains(" s0") || line.contains(" s1"))
                        && line.contains("% ctx")
                        && (line.contains("○ idle")
                            || line.contains("▲ pre")
                            || line.contains("▼ dec"))
                })
                .collect();
            assert_eq!(
                slot_lines.len(),
                4,
                "{width}x{height}: expected 4 slot rows in:\n{text}"
            );
            let raster_cols: Vec<usize> = slot_lines
                .iter()
                .map(|line| {
                    line.chars()
                        .position(is_braille)
                        .unwrap_or_else(|| panic!("no raster in slot row: {line:?}"))
                })
                .collect();
            assert!(
                raster_cols.windows(2).all(|pair| pair[0] == pair[1]),
                "{width}x{height}: slot rasters start at columns {raster_cols:?}:\n{text}"
            );
            let gpu1_pos = text.find("gpu1 :8281").expect("gpu1 header");
            let s0_pos = text[gpu1_pos..].find(" s0").expect("gpu1 s0");
            let s1_pos = text[gpu1_pos..].find(" s1").expect("gpu1 s1");
            assert!(
                s0_pos < s1_pos,
                "{width}x{height}: slots not sorted by id:\n{text}"
            );
            assert!(text.contains("36% ctx"));
            assert!(text.contains("66081/121639"));
            assert!(text.contains("○ idle —"));
        }
    }

    #[test]
    fn two_engine_dashboard_shows_visual_rows_sparklines_and_focus() {
        let mut app = prepared_app(two_engine_snapshot());
        let text = render_dashboard_text(&mut app, 132, 42);
        for expected in [
            "2/2 engines · 2/4 slots · 1pre 1dec",
            "─ ENGINES",
            "─ GPU / HOST",
            "profile kintsugi-inkling2-mini",
            "model Kintsugi-27B-12G.gguf",
            "alias Lapis Occultus",
            "● gpu1 1r",
            "● gpu0 1r",
            "2 sess",
            "1 spills",
            "last → gpu0 s0 · affinity",
            "gpu1 :8281 ready GPU1 uncapped",
            "gpu0 :8280 ready GPU0 cap 0.65 (18/28 SM)",
            "done 33 new · 0 cache · 12 gen",
            "done 565 new · 36.8k cache · 324 gen",
            "▲ pre",
            "66081/121639",
            "336.0 t/s",
            "36% ctx",
            "prefill 54%",
            "task 3783",
            "▼ dec",
            "1362 gen",
            "15.0 t/s",
            "59% ctx",
            "task 4235",
            "FOCUS gpu1 · s1",
            "prompt 121639 · 66081 new + 0 cached",
            "done 33 new + 0 cached prompt · 12 generated",
            "pid 812",
            "scale pre 400 t/s",
            "GPU1 · 10.70 GiB",
            "uncapped",
            "HOST 24.0 GiB available",
            "GPU1 1.6G free",
            "Power",
            "Clocks",
            "60 W",
            "1800/7000 MHz",
        ] {
            assert!(text.contains(expected), "missing {expected:?} in:\n{text}");
        }
        assert_eq!(text.matches("profile kintsugi").count(), 1);
        assert_eq!(text.matches("model Kintsugi").count(), 1);
        assert!(
            !text.chars().any(|c| "▁▂▃▄▅▆▇█".contains(c)),
            "block sparkline glyphs should be gone:\n{text}"
        );
        assert!(
            text.chars().any(|c| ('\u{2800}'..='\u{28FF}').contains(&c)),
            "expected braille raster glyphs in:\n{text}"
        );
        assert!(
            text.contains('⣀'),
            "expected braille baseline dots in:\n{text}"
        );
        assert_eq!(text.matches("▲ pre").count(), 4); // 2 engines + focus + slot row
        assert_eq!(text.matches("▼ dec").count(), 4);
    }

    #[test]
    fn medium_100_dashboard_keeps_compact_done_and_focus() {
        let mut app = prepared_app(two_engine_snapshot());
        let text = render_dashboard_text(&mut app, 100, 30);
        for expected in [
            "2/2 engines",
            "gpu1 :8281",
            "gpu0 :8280",
            "D 33/0/12 0%",
            "D 565/36.8k/324 98%",
            "FOCUS gpu1 · s1",
            "prompt 121639 · 66081 new + 0 cached",
            "HOST 24.0 GiB available",
        ] {
            assert!(text.contains(expected), "missing {expected:?} in:\n{text}");
        }
    }

    #[test]
    fn idle_engines_keep_muted_braille_graphs_visible() {
        use crate::model::SlotSnapshot;
        let mut snapshot = two_engine_snapshot();
        for engine in &mut snapshot.engines {
            for slot in &mut engine.gen.slots {
                *slot = SlotSnapshot {
                    id: slot.id,
                    id_task: slot.id_task,
                    filled: slot.filled,
                    n_ctx: slot.n_ctx,
                    ..Default::default()
                };
            }
        }
        let mut app = prepared_app(snapshot);
        let text = render_dashboard_text(&mut app, 132, 42);
        for expected in ["▲ pre", "▼ dec", "⣀", "○ idle"] {
            assert!(text.contains(expected), "missing {expected:?} in:\n{text}");
        }
        assert!(!text.chars().any(|c| "▁▂▃▄▅▆▇█".contains(c)));
    }

    #[test]
    fn engine_header_shows_checkpoint_io_on_wide_layouts() {
        let mut snapshot = two_engine_snapshot();
        snapshot.engines[1].gen.checkpoint_io = Some(crate::request_metrics::CheckpointIo {
            operation: "save".into(),
            slot: 0,
            bytes: 4 * 1024 * 1024,
            milliseconds: 250.0,
        });
        let mut app = prepared_app(snapshot);
        let wide = render_dashboard_text(&mut app, 132, 42);
        assert!(wide.contains("KV save s0 250ms"), "{wide}");
        let narrow = render_dashboard_text(&mut app, 100, 30);
        assert!(!narrow.contains("KV save s0"), "{narrow}");
    }

    #[test]
    fn narrow_80x24_keeps_both_engines_tokens_and_warnings() {
        let mut snapshot = two_engine_snapshot();
        snapshot.mismatch = true;
        let mut app = prepared_app(snapshot);
        let text = render_dashboard_text(&mut app, 80, 24);
        for expected in [
            "gpu1",
            "gpu0",
            "66081/121639",
            "1362 gen",
            "profile/model mismatch",
            "─ ENGINES",
            "FOCUS gpu1 · s1",
            "─ GPU / HOST",
            "VRAM",
            "Power",
            "Clk",
        ] {
            assert!(text.contains(expected), "missing {expected:?} in:\n{text}");
        }
        assert_eq!(text.lines().count(), 24);
        assert!(!text.contains("scale pre"));
    }

    #[test]
    fn split_fallback_shows_one_engine_with_four_slot_rows() {
        let mut snapshot = two_engine_snapshot();
        let mut split_engine = snapshot.engines.remove(0);
        split_engine.upstream = "split".into();
        split_engine.base_url = "http://127.0.0.1:8281".into();
        split_engine.gen.slots = (0..4)
            .map(|id| SlotSnapshot {
                id,
                id_task: Some(10 + id),
                is_processing: id == 1,
                filled: Some(1000 + id),
                n_ctx: Some(184_320),
                ..Default::default()
            })
            .collect();
        snapshot.engines = vec![split_engine];
        snapshot.router = None;
        let mut app = prepared_app(snapshot);
        let text = render_dashboard_text(&mut app, 110, 40);
        for expected in [
            "split :8281 ready",
            "1/4 slots",
            "s0",
            "s1",
            "s2",
            "s3",
            "task 11",
            "router mode off",
            "FOCUS split · s1",
        ] {
            assert!(text.contains(expected), "missing {expected:?} in:\n{text}");
        }
    }

    #[test]
    fn prefill_slot_line_exposes_new_and_cached_prefix_counts() {
        let snapshot = two_engine_snapshot();
        let mut engine = snapshot.engines[0].clone();
        engine.gen.slots[1].prompt_processed = Some(64);
        engine.gen.slots[1].prompt_cached = Some(201_000);
        let line = situation::slot_line(&engine, &engine.gen.slots[1]);
        assert!(line.contains("64/121639 new"));
        assert!(line.contains("201000 cached"));
    }

    #[test]
    fn aether_paints_panel_and_keeps_identity_text() {
        let _theme_lock = theme::THEME_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let previous = theme::current().name;
        theme::set("aether").unwrap();
        let mut snapshot = two_engine_snapshot();
        snapshot.configured_profile = Some("kintsugi-gpu1".into());
        snapshot.engines[0].gen.draft = Some(DraftSnapshot {
            n_total: 10,
            n_accepted: 8,
        });
        snapshot.engines[0].gen.slots = vec![SlotSnapshot {
            filled: Some(4118),
            n_ctx: Some(65536),
            ..Default::default()
        }];
        snapshot.engines[0].gen.model_path = Some("Kintsugi-27B-12G.gguf".into());
        snapshot.engines[0].gen.model = Some("Lapis Occultus".into());
        let mut app = prepared_app(snapshot);
        app.focus_slot = Some(("gpu1".into(), 0));
        let text = render_dashboard_text(&mut app, 132, 42);
        assert!(text.contains("Kintsugi-27B-12G.gguf"));
        assert!(text.contains("Lapis Occultus"));
        assert!(text.contains("kintsugi-gpu1"));
        assert!(text.contains("4118/65536"));
        assert!(text.contains("Draft acc. 80%"));
        assert!(text.contains("GPU1 · 10.70 GiB"));
        let buffer = {
            let mut terminal = Terminal::new(TestBackend::new(132, 42)).unwrap();
            terminal.draw(|frame| draw(frame, &mut app)).unwrap();
            terminal.backend().buffer().clone()
        };
        assert!(buffer
            .content
            .iter()
            .all(|cell| { cell.bg == theme::AETHERSHIP.bg || cell.bg == theme::AETHERSHIP.panel }));
        theme::set(previous).unwrap();
    }

    #[test]
    fn section_rule_is_exactly_width_and_bit_short() {
        for width in [1u16, 5, 20, 80, 132] {
            let line = section_rule("ENGINES", width);
            let len: usize = line
                .spans
                .iter()
                .map(|span| span.content.chars().count())
                .sum();
            assert_eq!(len, width as usize, "width={width} line={line:?}");
        }
        let narrow = section_rule("FOCUS gpu1 · s1", 12);
        let text: String = narrow
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect();
        assert!(text.starts_with("─ "));
        assert_eq!(text.chars().count(), 12);
    }

    #[test]
    fn log_sidebar_keeps_composite_slot_title_while_dashboard_shrinks() {
        let mut app = prepared_app(two_engine_snapshot());
        app.toggle_log_sidebar();
        app.set_log_source(LogSource::Slots);
        app.snapshot.logs.slot_tails.insert(
            "gpu1:0".into(),
            vec!["I slot release: id 0 | task 1 | done".into()],
        );
        app.cycle_log_slot(1);
        let text = render_dashboard_text(&mut app, 100, 30);
        assert!(text.contains("gpu0 slot 0"), "{text}");
        assert!(text.contains("gpu1"), "{text}");
        assert!(text.contains("gpu0"), "{text}");
    }

    #[test]
    fn log_search_keeps_unicode_and_can_find_quiet_lines() {
        let lines = vec![
            format!("{}🎯", "界".repeat(157)),
            "decode heartbeat 41 tok/s".into(),
        ];
        assert_eq!(filtered_lines(&lines, "", false), [lines[0].clone()]);
        assert_eq!(
            filtered_lines(&lines, "heartbeat", false),
            [lines[1].clone()]
        );
    }

    #[test]
    fn concise_logs_collapse_slot_progress_and_detail_keeps_all() {
        let lines: Vec<String> = (0..50)
            .map(|i| {
                format!(
                    "I slot print_timing: id  0 | task 7 | prompt processing, n_tokens = {:>6}, progress = 0.50, t = 4.00 s / 200.00 tokens per second",
                    128 * i
                )
            })
            .chain(std::iter::once(
                "W srv operator: kept warning".to_string(),
            ))
            .collect();
        let concise = filtered_lines(&lines, "", false);
        assert_eq!(concise.len(), 2);
        assert!(concise[0].contains("n_tokens =   6272"));
        assert_eq!(concise[1], "W srv operator: kept warning");
        assert_eq!(filtered_lines(&lines, "", true).len(), lines.len());
    }
}
