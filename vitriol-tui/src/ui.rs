//! Render the operational dashboard and its log viewer.

use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Clear, Paragraph};
use ratatui::Frame;

use crate::app::{App, CaduceusMenu, LogSource, Menu, Tab};
use crate::logs::strip_ansi;
use crate::model::EngineSnapshot;
use crate::situation;
use crate::{braille, theme};

pub fn draw(frame: &mut Frame, app: &mut App) {
    let area = frame.area();
    frame.render_widget(Block::default().style(Style::new().bg(theme::BG())), area);
    let rows = Layout::vertical([
        Constraint::Length(2),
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
        Tab::Dashboard => "[a] actions  [l] log sidebar  [Tab] logs  [r] refresh  [q] quit",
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
    let snapshot = &app.snapshot;
    let compact = area.width < 96;
    let situation_lines = situation_lines(snapshot, area.width);
    let side_by_side = snapshot.engines.len() > 1 && !compact;
    let bodies = snapshot
        .engines
        .iter()
        .map(|engine| engine_card_lines(engine, snapshot, compact))
        .collect::<Vec<_>>();
    let engine_height = if side_by_side {
        bodies.iter().map(|b| b.len() as u16 + 2).max().unwrap_or(0)
    } else {
        bodies.iter().map(|b| b.len() as u16 + 2).sum()
    };
    let status = if app.action_running {
        Some((true, "Working…"))
    } else {
        app.action_status
            .as_ref()
            .map(|(ok, text)| (*ok, text.as_str()))
    };
    let status_height = u16::from(status.is_some());
    let rows = Layout::vertical([
        Constraint::Length(situation_lines.len() as u16),
        Constraint::Length(engine_height),
        Constraint::Min(0),
        Constraint::Length(status_height),
    ])
    .split(area);
    render_situation(frame, rows[0], situation_lines);
    render_engines(frame, rows[1], snapshot, &bodies, side_by_side);
    render_gpu(frame, rows[2], app);
    if let Some((ok, text)) = status {
        let prefix = if ok { "" } else { "Action failed · " };
        let style = if ok { theme::info() } else { theme::warn() };
        frame.render_widget(
            Paragraph::new(Span::styled(format!(" {prefix}{text}"), style)),
            rows[3],
        );
    }
}

fn situation_lines(snapshot: &crate::model::Snapshot, width: u16) -> Vec<Line<'static>> {
    let warnings = situation::warnings(snapshot);
    let mut lines = vec![Line::from(Span::styled(
        if width >= 110 {
            situation::summary_line(snapshot)
        } else {
            situation::compact_summary_line(snapshot)
        },
        theme::title(),
    ))];
    let max_warn = if width >= 110 { 3 } else { 2 };
    for warning in warnings.into_iter().take(max_warn) {
        lines.push(Line::from(Span::styled(
            format!(" ! {warning}"),
            theme::warn(),
        )));
    }
    let router = if width >= 110 {
        situation::router_line(snapshot)
    } else {
        situation::router_line_compact(snapshot)
    };
    if let Some(router) = router {
        lines.push(Line::from(Span::styled(router, theme::gold_muted())));
    }
    if let Some(last) = situation::last_route_line(snapshot) {
        lines.push(Line::from(Span::styled(last, theme::muted())));
    }
    lines.push(Line::from(Span::styled(
        host_line(snapshot),
        theme::muted(),
    )));
    lines
}

fn host_line(snapshot: &crate::model::Snapshot) -> String {
    let free = snapshot
        .gpus
        .iter()
        .filter(|gpu| gpu.vram_total_mib > 0)
        .map(|gpu| {
            format!(
                "GPU{} {:.1} GiB free",
                gpu.index,
                gpu.vram_total_mib.saturating_sub(gpu.vram_used_mib) as f64 / 1024.0
            )
        })
        .collect::<Vec<_>>()
        .join(" · ");
    if free.is_empty() {
        format!(
            "Host {} GiB available",
            snapshot.host.mem_available_mib as f64 / 1024.0
        )
    } else {
        format!(
            "Host {:.1} GiB available · {free}",
            snapshot.host.mem_available_mib as f64 / 1024.0
        )
    }
}

fn render_situation(frame: &mut Frame, area: Rect, lines: Vec<Line<'static>>) {
    frame.render_widget(
        Paragraph::new(lines).style(Style::new().bg(theme::PANEL())),
        area,
    );
}

fn engine_card_lines(
    engine: &EngineSnapshot,
    snapshot: &crate::model::Snapshot,
    compact: bool,
) -> Vec<String> {
    let mut lines = situation::engine_body_lines(engine, snapshot);
    if compact {
        lines.retain(|line| !line.starts_with("Detail "));
    }
    lines
}

fn render_engines(
    frame: &mut Frame,
    area: Rect,
    snapshot: &crate::model::Snapshot,
    bodies: &[Vec<String>],
    side_by_side: bool,
) {
    if snapshot.engines.is_empty() {
        frame.render_widget(
            Paragraph::new(Span::styled(
                " No engine telemetry (router unavailable and direct endpoint down)",
                theme::muted(),
            )),
            area,
        );
        return;
    }
    if side_by_side {
        let constraints =
            vec![Constraint::Ratio(1, snapshot.engines.len() as u32); snapshot.engines.len()];
        let cols = Layout::horizontal(constraints).spacing(1).split(area);
        for (index, (engine, body)) in snapshot.engines.iter().zip(bodies).enumerate() {
            render_engine_card(frame, cols[index], engine, body);
        }
        return;
    }
    let constraints = bodies
        .iter()
        .map(|body| Constraint::Length(body.len() as u16 + 2))
        .collect::<Vec<_>>();
    let rows = Layout::vertical(constraints).split(area);
    for (index, (engine, body)) in snapshot.engines.iter().zip(bodies).enumerate() {
        render_engine_card(frame, rows[index], engine, body);
    }
}

fn render_engine_card(frame: &mut Frame, area: Rect, engine: &EngineSnapshot, body: &[String]) {
    let alias = engine
        .gen
        .model
        .as_deref()
        .filter(|alias| Some(*alias) != engine.gen.model_path.as_deref());
    let title = alias.map_or_else(
        || format!(" Engine {} ", engine.upstream),
        |alias| format!(" Engine {} · {alias} ", engine.upstream),
    );
    let block = panel(&title);
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let lines = body
        .iter()
        .map(|line| {
            let style = if line.starts_with("Now ") {
                theme::info()
            } else if line.starts_with("Done ") {
                theme::text()
            } else if line.starts_with("Detail ") {
                theme::muted()
            } else {
                theme::text()
            };
            Line::from(Span::styled(line.clone(), style))
        })
        .collect::<Vec<_>>();
    frame.render_widget(
        Paragraph::new(lines).style(Style::new().bg(theme::PANEL())),
        inner,
    );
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

fn render_braille_bar(frame: &mut Frame, area: Rect, ratio: f64, ramp: theme::BrailleRamp) {
    let bar = braille::bar(ratio, area.width as usize);
    let spans: Vec<Span> = bar
        .iter()
        .map(|c| {
            let style = if c.lit {
                Style::new().fg(ramp.color(c.t)).bg(theme::PANEL())
            } else {
                Style::new().fg(theme::current().faint).bg(theme::PANEL())
            };
            Span::styled(c.ch.to_string(), style)
        })
        .collect();
    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

struct MetricRow {
    label: &'static str,
    value: String,
    ratio: f64,
    ramp: theme::BrailleRamp,
}

/// A GPU metric row: label | braille gauge | value.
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
    render_braille_bar(frame, cols[1], metric.ratio, metric.ramp);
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
        MetricsTotals, SlotSnapshot, Snapshot,
    };
    use ratatui::{backend::TestBackend, Terminal};
    use serde_json::json;

    fn engine(
        name: &str,
        url: &str,
        slots: Vec<SlotSnapshot>,
        totals: MetricsTotals,
    ) -> EngineSnapshot {
        EngineSnapshot {
            upstream: name.into(),
            base_url: url.into(),
            priority: if name == "gpu1" { 0 } else { 1 },
            gen: GenSnapshot {
                up: true,
                model: Some("Lapis Occultus".into()),
                model_path: Some("Kintsugi-27B-12G.gguf".into()),
                model_pid: Some(if name == "gpu1" { 812 } else { 813 }),
                n_ctx: Some(184_320),
                n_parallel: Some(slots.len() as u64),
                slots,
                totals,
                ..Default::default()
            },
        }
    }

    fn two_engine_snapshot() -> Snapshot {
        let mut prefill = SlotSnapshot {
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
        prefill.filled = Some(66_337);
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
            engines: vec![gpu1.clone(), gpu0],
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

    fn render_dashboard_text(app: &mut App, width: u16, height: u16) -> String {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        terminal.draw(|frame| draw(frame, app)).unwrap();
        terminal
            .backend()
            .buffer()
            .content
            .chunks(width as usize)
            .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn two_engine_dashboard_shows_both_cards_now_done_and_router() {
        let mut app = App::new(Config::from_env());
        app.snapshot = two_engine_snapshot();
        let text = render_dashboard_text(&mut app, 132, 40);
        for expected in [
            "gpu1",
            "gpu0",
            "Kintsugi-27B-12G.gguf",
            "Lapis Occultus",
            "kintsugi-inkling2-mini",
            "GPU1 · 10.70 GiB",
            "GPU0 · 10.64 GiB",
            "task 3783",
            "prefill 54%",
            "66081/121639",
            "task 4235",
            "decode 1362 gen",
            "Now    prefill 66081 new",
            "Done   33 new + 0 cached",
            "Done   565 new + 36770 cached",
            "Router http://127.0.0.1:8279",
            "sessions 2",
            "spills 1",
            "Last route",
            "Host 24.0 GiB available",
            "GPU1 1.6 GiB free",
        ] {
            assert!(text.contains(expected), "missing {expected:?} in:\n{text}");
        }
        assert!(text.contains("pool prefill 336 t/s · decode 15.0 t/s"));
    }

    #[test]
    fn narrow_dashboard_keeps_engine_tokens_and_warnings_visible() {
        let mut app = App::new(Config::from_env());
        let mut snapshot = two_engine_snapshot();
        snapshot.engines[1].gen.up = false;
        snapshot.mismatch = true;
        app.snapshot = snapshot;
        let text = render_dashboard_text(&mut app, 80, 30);
        for expected in [
            "gpu1",
            "gpu0",
            "66081/121639",
            "task 4235",
            "profile/model mismatch",
        ] {
            assert!(text.contains(expected), "missing {expected:?} in:\n{text}");
        }
    }

    #[test]
    fn split_fallback_shows_one_engine_with_four_slots() {
        let mut app = App::new(Config::from_env());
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
        app.snapshot = snapshot;
        let text = render_dashboard_text(&mut app, 110, 40);
        for expected in [
            "Engine split",
            "slot0 task 10",
            "slot1 task 11",
            "slot2 task 12",
            "slot3 task 13",
            "router mode off",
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
        let previous = theme::current().name;
        theme::set("aether").unwrap();
        let mut app = App::new(Config::from_env());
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
        app.snapshot = snapshot;
        let text = render_dashboard_text(&mut app, 132, 42);
        assert!(text.contains("Kintsugi-27B-12G.gguf"));
        assert!(text.contains("Lapis Occultus"));
        assert!(text.contains("kintsugi-gpu1"));
        assert!(text.contains("GPU1 · 10.70 GiB"));
        assert!(text.contains("4118/65536"));
        assert!(text.contains("Draft acc. 80%"));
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
