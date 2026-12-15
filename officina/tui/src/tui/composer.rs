//! Composer geometry, wrapping and scroll state.
//!
//! The composer grows with wrapped content up to `MAX_ROWS`, then scrolls
//! vertically while keeping the cursor row in view. Pure geometry lives here
//! so layout.rs only paints and the size ratchet stays flat.

use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::{Paragraph, Wrap};

use super::state::AppState;
use crate::theme;

/// Maximum composer content rows — beyond this the transcript would be
/// squeezed out, so the composer scrolls instead of growing forever.
pub const MAX_ROWS: u16 = 8;

/// Persistent composer scroll state (offset, clamp, manual wheel mode, box rect).
#[derive(Debug, Clone, Copy, Default)]
pub struct Scroll {
    pub offset: u16,
    pub max: u16,
    pub manual: bool,
    pub last_area: Option<Rect>,
}

impl Scroll {
    pub fn reset(&mut self) {
        self.offset = 0;
        self.max = 0;
        self.manual = false;
    }
}

/// Wheel over the composer scrolls its draft instead of the transcript.
/// Returns true when the pointer was inside the composer box (handled).
pub fn scroll_wheel(state: &mut AppState, up: bool, column: u16, row: u16) -> bool {
    let Some(a) = state.composer_scroll.last_area else {
        return false;
    };
    if column < a.x || column >= a.x + a.width || row < a.y || row >= a.y + a.height {
        return false;
    }
    if state.composer_scroll.max > 0 {
        state.composer_scroll.manual = true;
        if up {
            state.composer_scroll.offset = state.composer_scroll.offset.saturating_sub(3);
        } else {
            state.composer_scroll.offset = state
                .composer_scroll
                .offset
                .saturating_add(3)
                .min(state.composer_scroll.max);
        }
    }
    true
}

/// The composer's logical lines plus the renderer's wrapped geometry.
///
/// Logical lines split on `\n` (pasted multiline drafts keep newlines as
/// text). Wrapping is still delegated to the widget itself so the row math
/// cannot drift from the drawing (COMPOSER-1).
pub struct ComposerView {
    pub lines: Vec<Line<'static>>,
    pub total_rows: usize,
    pub cursor_row: usize,
}

pub fn view(input: &str, cursor: usize, width: u16) -> ComposerView {
    let width = width.max(1);
    let chars: Vec<char> = input.chars().collect();
    let cursor = cursor.min(chars.len());
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    let mut start = 0usize;
    for (i, ch) in chars.iter().enumerate() {
        if *ch == '\n' {
            ranges.push((start, i));
            start = i + 1;
        }
    }
    ranges.push((start, chars.len()));
    let cursor_line = ranges
        .iter()
        .position(|(lo, hi)| cursor >= *lo && cursor <= *hi)
        .unwrap_or(ranges.len().saturating_sub(1));

    let prompt = Span::styled("> ", Style::default().fg(theme::GREEN()).bg(theme::PANEL()));
    let cursor_style = Style::default()
        .bg(theme::PANEL())
        .add_modifier(Modifier::REVERSED);
    let make_line = |idx: usize, with_tail: bool| -> Line<'static> {
        let (lo, hi) = ranges[idx];
        let text: String = chars[lo..hi].iter().collect();
        let local = cursor.saturating_sub(lo).min(hi - lo);
        let (before, at, after) = split_at_char(&text, local);
        let mut spans: Vec<Span<'static>> = Vec::new();
        if idx == 0 {
            spans.push(prompt.clone());
        }
        spans.push(Span::raw(before));
        spans.push(Span::styled(at, cursor_style));
        if with_tail {
            spans.push(Span::raw(after));
        }
        Line::from(spans)
    };

    let lines: Vec<Line<'static>> = (0..ranges.len()).map(|i| make_line(i, true)).collect();
    let total_rows = Paragraph::new(Text::from(lines.clone()))
        .wrap(Wrap { trim: false })
        .line_count(width);
    let mut prefix: Vec<Line<'static>> = (0..cursor_line).map(|i| make_line(i, true)).collect();
    prefix.push(make_line(cursor_line, false));
    let cursor_rows = Paragraph::new(Text::from(prefix))
        .wrap(Wrap { trim: false })
        .line_count(width)
        .max(1);
    ComposerView {
        lines,
        total_rows: total_rows.max(1),
        cursor_row: cursor_rows - 1,
    }
}

/// Visual rows the composer content needs at `width` columns.
///
/// COMPOSER-1 (2026-11-17): this used to compute hard (character) wrapping
/// while the widget renders with `Wrap { trim: false }` (word wrapping), so a
/// prose prompt needing MORE rows than the estimate had its last line clipped —
/// precisely while the operator was writing it. Ask the widget itself instead:
/// `Paragraph::line_count(width)` is the renderer's own answer, so the estimate
/// cannot drift from the drawing again.
pub fn rows(input: &str, width: u16) -> u16 {
    let rows = view(input, input.chars().count(), width).total_rows;
    (rows.max(1).min(MAX_ROWS as usize)) as u16
}

/// Compact scroll readout shown on the composer's bottom border above the cap.
pub fn indicator(v: &ComposerView, visible: usize) -> Option<String> {
    if v.total_rows <= visible {
        return None;
    }
    Some(format!(" \u{2195} {}/{} ", v.cursor_row + 1, v.total_rows))
}

/// Total composer box height: wrapped content rows plus the rounded border.
pub fn box_height(input: &str, area_width: u16) -> u16 {
    // Left and right border consume one column each.
    let content_width = area_width.saturating_sub(2);
    rows(input, content_width) + 2
}

/// Styled composer line: the `"> "` prompt, text before the cursor, the
/// cursor cell (reversed), then the remainder. Pure, so the wrap behaviour
/// is testable without a Frame.
pub fn line(input: &str, cursor: usize) -> Line<'static> {
    let prompt = Span::styled("> ", Style::default().fg(theme::GREEN()).bg(theme::PANEL()));
    let (before, at, after) = split_at_char(input, cursor);
    Line::from(vec![
        prompt,
        Span::raw(before),
        Span::styled(
            at,
            Style::default()
                .bg(theme::PANEL())
                .add_modifier(Modifier::REVERSED),
        ),
        Span::raw(after),
    ])
}

fn split_at_char(s: &str, idx: usize) -> (String, String, String) {
    let mut before = String::new();
    let mut at = String::new();
    let mut after = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i < idx {
            before.push(ch);
        } else if i == idx {
            at.push(ch);
        } else {
            after.push(ch);
        }
    }
    if at.is_empty() {
        at.push(' ');
    }
    (before, at, after)
}

// ── Composer wrapping (bug 2026-11-11: box grew, text clipped) ────────────
//
// The composer used to grow its box from 3 to 5 rows on raw character count
// while rendering the content as a single Line — the box got taller and the
// text still ran off the right edge. These tests pin the fix: row count is
// derived from WRAPPED rows, and the rendered buffer proves the text
// actually lands on a second physical row.
#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::buffer::Buffer;
    use ratatui::widgets::Widget;

    /// The renderer's own row count for the composer's line, which is what
    /// `rows` must return for anything under `MAX_ROWS`.
    fn width_rows(input: &str, width: u16) -> usize {
        let line = line(input, input.chars().count());
        Paragraph::new(Text::from(vec![line]))
            .wrap(Wrap { trim: false })
            .line_count(width.max(1))
    }

    #[test]
    fn short_input_is_one_row() {
        assert_eq!(rows("hello", 60), 1);
        assert_eq!(rows("", 60), 1);
    }

    /// Relation, not a magic number (2026-11-17): the composer asks the
    /// RENDERER for its row count, so pinning exact counts here would encode
    /// one ratatui version instead of the property we care about — an unbroken
    /// token needs several rows, and those rows are what the box reserves.
    #[test]
    fn unbroken_token_counts_wrapped_rows() {
        let input = "x".repeat(200);
        let count = rows(&input, 60);
        assert!(
            (4..=6).contains(&count),
            "unbroken token at 60 cols gave {count} rows"
        );
        assert_eq!(width_rows(&input, 60), count as usize);
    }

    #[test]
    fn rows_follow_available_width_not_a_fixed_threshold() {
        let input = "y".repeat(100);
        let narrow = rows(&input, 40);
        let wide = rows(&input, 200);
        assert!(
            narrow > wide,
            "narrow box needs more rows: {narrow} vs {wide}"
        );
        assert_eq!(wide, 1, "100 chars fit in 200 columns");
        assert_eq!(width_rows(&input, 40), narrow as usize);
    }

    #[test]
    fn rows_are_clamped_so_the_transcript_keeps_its_space() {
        let huge = "z".repeat(10_000);
        assert_eq!(rows(&huge, 20), MAX_ROWS);
    }

    #[test]
    fn word_wrapped_text_is_never_underestimated() {
        let input = "word ".repeat(40); // 200 chars, wraps on spaces
        let count = rows(&input, 40);
        assert!(
            count >= 5,
            "under-reported rows for word-wrapped text: {count}"
        );
    }

    fn composer_window_rows(input: &str, cursor: usize, width: u16) -> Vec<String> {
        let view = view(input, cursor, width);
        let visible = view.total_rows.min(MAX_ROWS as usize);
        let offset = view
            .cursor_row
            .saturating_sub(visible.saturating_sub(1))
            .min(view.total_rows.saturating_sub(visible));
        let area = Rect::new(0, 0, width, visible.max(1) as u16);
        let mut buf = Buffer::empty(area);
        Paragraph::new(Text::from(view.lines))
            .wrap(Wrap { trim: false })
            .scroll((offset as u16, 0))
            .render(area, &mut buf);
        (0..area.height)
            .map(|y| (0..width).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect()
    }

    #[test]
    fn over_cap_window_follows_cursor_to_tail_and_start() {
        let mut input = String::from("START\n");
        for i in 0..12 {
            input.push_str(&format!("middle {i}\n"));
        }
        input.push_str("TAIL");
        let end = input.chars().count();
        let v = view(&input, end, 20);
        assert_eq!(v.total_rows, 14);
        assert_eq!(v.cursor_row, 13);
        assert!(indicator(&v, 8).unwrap().contains("14/14"));
        let tail_rows = composer_window_rows(&input, end, 20);
        assert!(!tail_rows.iter().any(|r| r.contains("START")));
        assert!(
            tail_rows.last().is_some_and(|r| r.contains("TAIL")),
            "cursor tail visible: {tail_rows:?}"
        );
        let head_rows = composer_window_rows(&input, 0, 20);
        assert!(
            head_rows.first().is_some_and(|r| r.contains("START")),
            "cursor head visible: {head_rows:?}"
        );
        assert!(!head_rows.iter().any(|r| r.contains("TAIL")));
    }

    #[test]
    fn over_cap_long_token_keeps_cursor_tail_visible_after_resize() {
        let input = "x".repeat(400);
        let end = input.chars().count();
        let wide = view(&input, end, 60);
        let narrow = view(&input, end, 20);
        assert!(narrow.total_rows > wide.total_rows);
        assert_eq!(wide.cursor_row, wide.total_rows - 1);
        assert_eq!(narrow.cursor_row, narrow.total_rows - 1);
        let rendered = composer_window_rows(&input, end, 20);
        assert!(rendered.iter().any(|r| r.contains('x')));
        assert!(
            rendered.last().is_some_and(|r| r.contains('x')),
            "wrapped tail visible: {rendered:?}"
        );
    }

    #[test]
    fn under_cap_has_no_scroll_indicator() {
        let v = view("short draft", 11, 80);
        assert_eq!(v.total_rows, 1);
        assert!(indicator(&v, 1).is_none());
    }

    #[test]
    fn long_token_lands_on_more_than_one_physical_row() {
        // The actual regression: render at width 20 and assert the tail is
        // VISIBLE on later rows instead of being clipped off the right edge.
        // (Ratatui's word wrap moves an over-long token to a fresh row, so
        // row 0 may legitimately hold only the "> " prompt.)
        let input = "x".repeat(40);
        let composed = line(&input, crate::tui::width::cols(&input));
        let area = Rect::new(0, 0, 20, 3);
        let mut buf = Buffer::empty(area);
        Paragraph::new(Text::from(vec![composed]))
            .wrap(Wrap { trim: false })
            .render(area, &mut buf);
        let out: Vec<String> = (0..3)
            .map(|y| (0..20).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect();
        assert!(out[0].starts_with('>'), "prompt on first row: {:?}", out[0]);
        assert!(
            out[1].contains('x'),
            "second physical row must carry the wrapped tail: {:?}",
            out
        );
        // Nothing is lost: every character is still on screen across rows.
        let rendered: String = out.concat();
        assert_eq!(
            rendered.matches('x').count(),
            40,
            "all 40 chars must remain visible after wrapping: {:?}",
            out
        );
    }
}
