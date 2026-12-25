//! Render the operational dashboard and its log viewer.

use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Clear, Paragraph};
use ratatui::Frame;

use crate::app::{App, CaduceusMenu, LogSource, Menu, Tab};
use crate::logs::strip_ansi;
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
    let height = 11
        + app.snapshot.gen.slots.len().min(4) as u16
        + if app.snapshot.gen.completed_requests.is_empty() {
            0
        } else {
            6
        };
    let rows = Layout::vertical([
        Constraint::Length(height),
        Constraint::Min(0),
        Constraint::Length(1),
    ])
    .split(area);
    let cards = Layout::horizontal([Constraint::Percentage(55), Constraint::Percentage(45)])
        .spacing(1)
        .split(rows[0]);
    render_engine(frame, cards[0], app);
    render_decode_card(frame, cards[1], app);
    render_gpu(frame, rows[1], app);
    let status = if app.action_running {
        Some((true, "Working…"))
    } else {
        app.action_status
            .as_ref()
            .map(|(ok, text)| (*ok, text.as_str()))
    };
    if let Some((ok, text)) = status {
        let prefix = if ok { "" } else { "Action failed · " };
        let style = if ok { theme::info() } else { theme::warn() };
        frame.render_widget(
            Paragraph::new(Span::styled(format!(" {prefix}{text}"), style)),
            rows[2],
        );
    }
}

fn datum(label: &str, value: impl Into<String>) -> Line<'static> {
    Line::from(vec![
        Span::styled(format!("{label:<11}"), theme::muted()),
        Span::styled(value.into(), theme::text()),
    ])
}

fn render_engine(frame: &mut Frame, area: Rect, app: &App) {
    let snapshot = &app.snapshot;
    let engine = &snapshot.gen;
    let block = panel(" Engine ");
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let port = engine
        .effective_port
        .map_or_else(|| "—".into(), |port| format!(":{port}"));
    let api = if engine.up { "ready" } else { "unreachable" };
    let service = if snapshot.service_state.is_empty() {
        "checking"
    } else {
        &snapshot.service_state
    };
    let mut lines = vec![
        datum("Service", format!("{service} · API {api} {port}")),
        datum(
            "Running",
            engine
                .model_path
                .as_deref()
                .or(engine.model.as_deref())
                .unwrap_or("—"),
        ),
        datum(
            "Selected",
            snapshot.configured_profile.as_deref().unwrap_or("—"),
        ),
    ];
    if snapshot.mismatch {
        lines.push(Line::from(Span::styled(
            "Selected config targets a different model · restart to apply",
            theme::warn(),
        )));
    } else if let Some(alias) = engine
        .model
        .as_deref()
        .filter(|alias| Some(*alias) != engine.model_path.as_deref())
    {
        lines.push(datum("Alias", alias));
    }
    let gpu = snapshot
        .gpu_processes
        .iter()
        .filter(|process| Some(process.pid) == engine.model_pid)
        .filter_map(|process| {
            Some(format!(
                "GPU{} · {:.2} GiB",
                process.gpu_index?,
                process.vram_mib as f64 / 1024.0
            ))
        })
        .collect::<Vec<_>>();
    if !gpu.is_empty() {
        lines.push(datum("Placement", gpu.join(" / ")));
    }
    if let Some(split) = &engine.split {
        lines.push(datum(
            "Topology",
            format!(
                "{} phys · {} visits · {} hops · out GPU{}",
                split.n_phys_layers,
                split.n_visits,
                split.hops,
                split
                    .output_device
                    .map_or_else(|| "—".into(), |v| v.to_string())
            ),
        ));
    }
    if let Some(acceptance) = engine.draft.and_then(|draft| draft.acceptance_rate()) {
        lines.push(datum("Draft acc.", format!("{:.0}%", 100.0 * acceptance)));
    }
    if engine.up {
        for slot in engine.slots.iter().take(4) {
            let filled = slot
                .filled
                .map_or_else(|| "—".into(), |value| value.to_string());
            let window = slot
                .n_ctx
                .or(engine.n_ctx)
                .map_or_else(|| "—".into(), |value| value.to_string());
            let detail = if !slot.is_processing {
                format!("{filled}/{window} · idle")
            } else if let Some(percent) = slot.prefill_percent() {
                let total = slot.prompt_total.or(slot.filled).unwrap_or(0);
                let done = slot
                    .prompt_processed
                    .unwrap_or(0)
                    .saturating_add(slot.prompt_cached.unwrap_or(0));
                let rate = slot
                    .prompt_tps
                    .filter(|rate| *rate > 0.0)
                    .map_or_else(String::new, |rate| format!(" · {rate:.0} t/s"));
                format!(
                    "prefill {:.0}% · {done}/{total} · {} new{rate}",
                    100.0 * percent,
                    slot.prompt_processed.unwrap_or(0)
                )
            } else {
                let ctx = slot
                    .context_percent()
                    .map_or_else(String::new, |p| format!(" · {:.0}% ctx", 100.0 * p));
                let rate = slot
                    .decode_tps
                    .filter(|rate| *rate > 0.0)
                    .map_or_else(String::new, |rate| format!(" · {rate:.1} t/s"));
                format!("decode {} gen{ctx}{rate}", slot.n_decoded)
            };
            lines.push(datum(&format!("Slot {}", slot.id), detail));
        }
    }
    frame.render_widget(Paragraph::new(lines), inner);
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
        if gpu.power_w > 0.0 {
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
        if gpu.sm_clock_mhz > 0 {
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
        let pcie = if gpu.pcie_gen_max > 0 {
            format!(
                "PCIe Gen{} x{} / max Gen{} x{}",
                gpu.pcie_gen_current, gpu.pcie_width_current, gpu.pcie_gen_max, gpu.pcie_width_max
            )
        } else {
            String::new()
        };
        frame.render_widget(Paragraph::new(Span::styled(pcie, theme::muted())), rows[5]);
        let split_line = app
            .snapshot
            .gen
            .split
            .as_ref()
            .and_then(|split| split.device_for(gpu.index))
            .map_or_else(String::new, |device| {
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
            });
        frame.render_widget(
            Paragraph::new(Span::styled(split_line, theme::gold_muted())),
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
            Paragraph::new(Span::styled(processes, theme::muted())),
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

fn render_decode_card(frame: &mut Frame, area: Rect, app: &App) {
    let block = panel(" Decode ");
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let speed = app.snapshot.gen.decode_speed;
    let peak = app.decode_history.iter().copied().fold(0.0f64, f64::max);
    let active: Vec<&crate::model::SlotSnapshot> = app
        .snapshot
        .gen
        .slots
        .iter()
        .filter(|s| s.is_processing)
        .collect();

    let mut summary = vec![datum(
        "Slots",
        app.snapshot
            .gen
            .n_parallel
            .map_or_else(|| "—".into(), |n| format!("{}/{n} active", active.len())),
    )];
    let engine = &app.snapshot.gen;
    summary.push(datum(
        "TTFT mean",
        engine.totals.ttft_mean_seconds().map_or_else(
            || "unavailable".into(),
            |seconds| format!("{seconds:.3}s · since boot"),
        ),
    ));
    summary.push(datum(
        "KV I/O",
        engine.checkpoint_io.as_ref().map_or_else(
            || "unavailable".into(),
            |io| {
                format!(
                    "{} s{} · {:.1}MiB · {:.2}s",
                    io.operation,
                    io.slot,
                    io.bytes as f64 / (1024.0 * 1024.0),
                    io.milliseconds / 1000.0
                )
            },
        ),
    ));
    if let Some(restore) = engine.restores.last() {
        summary.push(datum(
            "Restore",
            format!(
                "slot {} · {} tok · {:.2}s",
                restore.slot,
                restore.tokens,
                restore.milliseconds / 1000.0
            ),
        ));
    } else {
        summary.push(datum("Restore", "—"));
    }
    for request in engine.completed_requests.iter().take(1) {
        summary.push(datum(
            "Last task",
            format!("slot {} · {}", request.slot, request.task),
        ));
        summary.push(datum(
            "Prompt",
            format!(
                "{} new · {} cached",
                request
                    .prompt_tokens
                    .map_or_else(|| "—".into(), |n| n.to_string()),
                request
                    .cached_tokens
                    .map_or_else(|| "—".into(), |n| n.to_string())
            ),
        ));
        summary.push(datum(
            "Time",
            format!(
                "{:.2}s prefill · {:.2}s decode",
                request.prompt_ms.unwrap_or_default() / 1000.0,
                request.decode_ms.unwrap_or_default() / 1000.0
            ),
        ));
        if let Some((accepted, proposed)) = request.draft_accepted.zip(request.draft_proposed) {
            summary.push(datum("Draft", format!("{accepted}/{proposed} accepted")));
        }
    }
    if engine.decode_t_s > 0.0 {
        summary.push(datum(
            "Last decode",
            format!("{:.1} t/s", engine.decode_t_s),
        ));
    }
    let totals = engine.totals;
    let seen = totals.prompt_tokens_total + totals.prompt_tokens_cached_total;
    if seen > 0 {
        summary.push(datum(
            "Cache hit",
            format!(
                "{:.0}% · {} generated",
                100.0 * totals.prompt_tokens_cached_total as f64 / seen as f64,
                totals.tokens_predicted_total
            ),
        ));
    }
    if let Some(perf) = &engine.perf {
        summary.push(datum(
            "Step",
            format!("{:.1} ms · {:.1} compute", perf.total_ms, perf.compute_ms),
        ));
    }
    if speed <= 0.0 && active.is_empty() {
        summary.push(Line::from(Span::styled(
            if engine.up {
                "Idle"
            } else {
                "Waiting for engine"
            },
            theme::muted(),
        )));
        frame.render_widget(Paragraph::new(summary), inner);
        return;
    }

    // One row per active slot, then the velocity line + gauge.
    let mut constraints = Vec::with_capacity(active.len() + 3);
    constraints.push(Constraint::Length(summary.len() as u16));
    constraints.extend(
        active
            .iter()
            .map(|slot| Constraint::Length(if slot.is_prompt_eval() { 2 } else { 1 })),
    );
    constraints.push(Constraint::Length(1));
    constraints.push(Constraint::Min(1));
    let rows = Layout::vertical(constraints).split(inner);
    frame.render_widget(Paragraph::new(summary), rows[0]);

    for (i, slot) in active.iter().enumerate() {
        render_slot_progress_row(frame, rows[i + 1], slot);
    }

    let vel_line = rows[active.len() + 1];
    let bar_area = rows[active.len() + 2];

    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(
                format!("{speed:.1} t/s   "),
                theme::live().add_modifier(Modifier::BOLD),
            ),
            Span::styled(format!("peak {peak:.1}"), theme::muted()),
        ])),
        vel_line,
    );

    // Fill and color the gauge against the session peak: slow fills red, a
    // full bar toward the peak glows green.
    let ratio = if peak > 0.0 { speed / peak } else { 0.0 };
    render_braille_bar(frame, bar_area, ratio, theme::BrailleRamp::Velocity);
}

/// One active-slot progress row: task id, braille fill of decoded/total, and
/// the token counts. 2026-09-01: slots still in prompt-eval (processing but
/// zero tokens decoded) show a phase label instead of a meaningless 0% bar.
fn render_slot_progress_row(frame: &mut Frame, area: Rect, slot: &crate::model::SlotSnapshot) {
    let cols = Layout::horizontal([
        Constraint::Length(12),
        Constraint::Min(0),
        Constraint::Length(14),
    ])
    .split(area);
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            format!("task {:<7}", slot.id_task.unwrap_or(slot.id).to_string()),
            theme::muted(),
        ))),
        cols[0],
    );
    if slot.is_prompt_eval() {
        let percent = slot
            .prefill_percent()
            .map_or_else(String::new, |p| format!("{:.0}% · ", 100.0 * p));
        let progress = match (slot.prompt_processed, slot.prompt_cached) {
            (Some(processed), Some(cached)) => {
                format!("{percent}prefill {processed} new · {cached} cached")
            }
            _ => "prefill · cache unknown".into(),
        };
        frame.render_widget(
            Paragraph::new(vec![
                Line::from(Span::styled(
                    format!(
                        "slot {} · task {}",
                        slot.id,
                        slot.id_task.map_or_else(|| "—".into(), |id| id.to_string())
                    ),
                    theme::muted(),
                )),
                Line::from(Span::styled(progress, theme::info())),
            ]),
            area,
        );
        return;
    }
    let total = slot.total_tokens();
    let progress = slot.progress().unwrap_or(0.0);
    render_braille_bar(frame, cols[1], progress, theme::BrailleRamp::Velocity);
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            format!("{}/{} tok", slot.n_decoded, total),
            theme::gauge_value_style(theme::BrailleRamp::Velocity, progress),
        ))),
        cols[2],
    );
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

fn render_logs(frame: &mut Frame, area: Rect, app: &mut App, compact: bool) {
    let scope = if app.log_source.is_slot_scoped() {
        app.log_slot
            .map_or_else(|| " · All slots".into(), |id| format!(" · Slot {id}"))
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
    use crate::model::{DraftSnapshot, GpuProcess, GpuSnapshot, SlotSnapshot};
    use ratatui::{backend::TestBackend, Terminal};

    #[test]
    fn decode_card_labels_native_mean_and_checkpoint_operation() {
        let mut app = App::new(Config::from_env());
        app.snapshot.gen.up = true;
        app.snapshot.gen.totals.ttft_seconds_sum = Some(0.5);
        app.snapshot.gen.totals.ttft_count = Some(2);
        app.snapshot.gen.checkpoint_io = Some(crate::request_metrics::CheckpointIo {
            operation: "restore".into(),
            slot: 0,
            bytes: 1048576,
            milliseconds: 120.0,
        });
        let mut terminal = Terminal::new(TestBackend::new(60, 16)).unwrap();
        terminal
            .draw(|frame| render_decode_card(frame, frame.area(), &app))
            .unwrap();
        let text = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(text.contains("TTFT mean"));
        assert!(text.contains("0.250s · since boot"));
        assert!(text.contains("restore s0 · 1.0MiB · 0.12s"));
    }

    #[test]
    fn completed_request_card_keeps_unknown_cache_distinct_from_zero() {
        for cached in [None, Some(0), Some(200000)] {
            let mut app = App::new(Config::from_env());
            app.snapshot.gen.up = true;
            app.snapshot
                .gen
                .completed_requests
                .push(crate::request_metrics::CompletedRequest {
                    slot: 2,
                    task: 17,
                    prompt_tokens: Some(32),
                    cached_tokens: cached,
                    prompt_ms: Some(1200.0),
                    decode_ms: Some(250.0),
                    draft_accepted: Some(6),
                    draft_proposed: Some(8),
                    ..Default::default()
                });
            let mut terminal = Terminal::new(TestBackend::new(60, 16)).unwrap();
            terminal
                .draw(|frame| render_decode_card(frame, frame.area(), &app))
                .unwrap();
            let text = terminal
                .backend()
                .buffer()
                .content
                .iter()
                .map(|cell| cell.symbol())
                .collect::<String>();
            assert!(text.contains("slot 2 · 17"));
            assert!(text.contains("1.20s prefill · 0.25s decode"));
            assert!(text.contains("6/8 accepted"));
            let expected = cached.map_or_else(|| "—".into(), |value| value.to_string());
            assert!(text.contains(&format!("32 new · {expected} cached")));
            assert!(text.contains("TTFT mean"));
            assert!(text.contains("KV I/O"));
            assert!(text.contains("unavailable"));
        }
    }

    #[test]
    fn prefill_row_exposes_slot_task_and_exact_prefix_counts() {
        for width in [80, 125] {
            let mut terminal = Terminal::new(TestBackend::new(width, 2)).unwrap();
            let slot = SlotSnapshot {
                id: 2,
                id_task: Some(17),
                is_processing: true,
                prompt_processed: Some(64),
                prompt_cached: Some(201000),
                ..Default::default()
            };
            terminal
                .draw(|frame| render_slot_progress_row(frame, frame.area(), &slot))
                .unwrap();
            let text = terminal
                .backend()
                .buffer()
                .content
                .iter()
                .map(|cell| cell.symbol())
                .collect::<String>();
            assert!(text.contains("slot 2 · task 17"));
            assert!(text.contains("64 new · 201000 cached"));
        }
    }

    #[test]
    fn caduceus_dashboard_row_opens_route_details_and_filtered_logs() {
        use serde_json::json;

        let mut app = App::new(Config::from_env());
        app.snapshot.caduceus = crate::caduceus::status(&json!({
            "ok": true,
            "lastRequested": "a/glm",
            "fallbacks": ["b/glm"],
            "parked": [{"model":"a/glm","seconds":30,"reason":"HTTP 429"}]
        }))
        .unwrap();
        app.snapshot.logs.caduceus = vec![
            r#"{"model":"a/glm","status":429}"#.into(),
            r#"{"model":"b/glm","served":true}"#.into(),
            r#"{"model":"b/glm-flash","status":429}"#.into(),
        ];
        assert!(render_caduceus_fixture(&mut app)
            .contains("a/glm · 1/2 eligible · next cooldown ends in 30s"));
        assert!(!app.caduceus_hit.is_empty());
        app.click(app.caduceus_hit.x, app.caduceus_hit.y);
        let pane = render_caduceus_fixture(&mut app);
        assert!(pane.contains("a/glm  Parked 30s · HTTP 429"));
        assert!(pane.contains("b/glm  Eligible"));
        app.cycle_caduceus(1);
        let (tx, rx) = std::sync::mpsc::channel();
        app.unpark_selected(&tx);
        assert!(!app.action_running);
        assert!(rx.try_recv().is_err());
        app.open_caduceus_logs();
        assert_eq!(app.tab, Tab::Logs);
        assert_eq!(app.log_route.as_deref(), Some("b/glm"));
        let logs = render_caduceus_fixture(&mut app);
        assert!(logs.contains("b/glm · served after reroute"));
        assert!(!logs.contains("a/glm"));
        assert!(!logs.contains("b/glm-flash"));
    }

    fn render_caduceus_fixture(app: &mut App) -> String {
        let mut terminal = Terminal::new(TestBackend::new(90, 24)).unwrap();
        terminal.draw(|frame| draw(frame, app)).unwrap();
        terminal
            .backend()
            .buffer()
            .content
            .chunks(90)
            .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn caduceus_catalog_search_finds_models_outside_the_visible_rows() {
        use crate::caduceus::Lane;
        use crossterm::event::KeyCode;

        let mut app = App::new(Config::from_env());
        app.snapshot.caduceus.catalog_count = Some(40);
        app.snapshot.caduceus.lanes = (0..40)
            .map(|number| Lane {
                model: format!("provider/model-{number:02}"),
                in_route: false,
                remaining: None,
                reason: None,
            })
            .collect();
        app.open_caduceus();
        let pane = render_caduceus_fixture(&mut app);
        assert!(pane.contains("40 catalog models"));
        assert!(!pane.contains("model-39"));
        let Some(Menu::Caduceus(menu)) = app.menu.as_mut() else {
            panic!("Caduceus pane")
        };
        menu.editing = true;
        for key in "MODEL-39".chars() {
            assert!(app.update_caduceus_search(KeyCode::Char(key)));
        }
        assert!(app.update_caduceus_search(KeyCode::Enter));
        let pane = render_caduceus_fixture(&mut app);
        assert!(pane.contains("1 match"));
        assert!(pane.contains("provider/model-39  Catalog"));
        let (tx, _rx) = std::sync::mpsc::channel();
        app.unpark_selected(&tx);
        assert!(!app.action_running);
        app.open_caduceus_logs();
        assert_eq!(app.log_route.as_deref(), Some("provider/model-39"));
    }

    #[test]
    fn aether_paints_panel_and_full_track_and_shows_live_engine_identity() {
        let previous = theme::current().name;
        theme::set("aether").unwrap();
        let mut app = App::new(Config::from_env());
        app.snapshot.configured_profile = Some("kintsugi-gpu1".into());
        app.snapshot.service_state = "active".into();
        app.snapshot.gen.up = true;
        app.snapshot.gen.model = Some("Lapis Occultus".into());
        app.snapshot.gen.model_path = Some("Kintsugi-27B-12G.gguf".into());
        app.snapshot.gen.model_pid = Some(812);
        app.snapshot.gen.draft = Some(DraftSnapshot {
            n_total: 10,
            n_accepted: 8,
        });
        app.snapshot.gen.slots.push(SlotSnapshot {
            filled: Some(4118),
            n_ctx: Some(65536),
            ..Default::default()
        });
        app.snapshot.gpus = (0..2)
            .map(|index| GpuSnapshot {
                index,
                name: "NVIDIA GeForce RTX 3060".into(),
                vram_total_mib: 12288,
                vram_used_mib: if index == 1 { 11008 } else { 1536 },
                ..Default::default()
            })
            .collect();
        app.snapshot.gpu_processes.push(GpuProcess {
            pid: 812,
            name: "vitriol-server".into(),
            vram_mib: 10960,
            gpu_index: Some(1),
        });
        let mut terminal = Terminal::new(TestBackend::new(100, 25)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let text = buffer
            .content
            .chunks(100)
            .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("Kintsugi-27B-12G.gguf"));
        assert!(text.contains("Lapis Occultus"));
        assert!(text.contains("kintsugi-gpu1"));
        assert!(text.contains("GPU1 · 10.70 GiB"));
        assert!(text.contains("4118/65536"));
        assert!(text.contains("Draft acc. 80%"));
        assert!(buffer
            .content
            .iter()
            .all(|cell| cell.bg == theme::AETHERSHIP.bg || cell.bg == theme::AETHERSHIP.panel));
        let track = buffer
            .content
            .iter()
            .filter(|cell| cell.symbol() == "⠀")
            .collect::<Vec<_>>();
        assert!(!track.is_empty());
        assert!(track.iter().all(|cell| cell.bg == theme::AETHERSHIP.panel));
        assert!(buffer
            .content
            .iter()
            .any(|cell| cell.symbol() == "⠿" && cell.bg == theme::AETHERSHIP.panel));
        app.toggle_log_sidebar();
        app.set_log_source(LogSource::Slots);
        app.snapshot.logs.slot_tails.insert(
            0,
            vec!["I slot release: id  0 | task 1 | stop processing".into()],
        );
        app.cycle_log_slot(1);
        for width in [80, 132] {
            let mut terminal = Terminal::new(TestBackend::new(width, 25)).unwrap();
            terminal.draw(|frame| draw(frame, &mut app)).unwrap();
            let buffer = terminal.backend().buffer();
            let text = buffer
                .content
                .chunks(width as usize)
                .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
                .collect::<Vec<_>>()
                .join("\n");
            assert!(text.contains("Logs · Slots · Slot 0"));
            assert!(text.contains("#0 stop processing"));
            assert!(buffer.content.iter().all(|cell| {
                cell.bg == theme::AETHERSHIP.bg || cell.bg == theme::AETHERSHIP.panel
            }));
        }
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
