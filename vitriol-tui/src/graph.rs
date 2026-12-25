//! Pure one-row sparkline cells for compact visual rate histories.
//!
//! Uses the eight-level block family (`▁▂▃▄▅▆▇█`) so a single terminal row can
//! carry a recent trend next to an exact numeric value. Rendering lives in the
//! UI; this module only maps samples to glyphs and intensity fractions.

/// Eight block levels from lowest to highest.
pub const BLOCKS: [char; 8] = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

/// One sparkline cell.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SparkCell {
    /// Rendered block glyph (`' '` for a padded/empty cell).
    pub ch: char,
    /// Normalized intensity `0..1` used by theme coloring.
    pub level: f64,
    /// Whether the cell carries a positive sample.
    pub active: bool,
}

impl SparkCell {
    fn blank() -> Self {
        Self {
            ch: ' ',
            level: 0.0,
            active: false,
        }
    }
}

/// Build `width` sparkline cells from the latest values in `values`.
///
/// Values are sanitized (negative/non-finite → 0), scaled against the maximum
/// of the visible window with a floor of `1.0`, and left-padded with blanks
/// when fewer samples than cells exist. Zero samples render as inactive blank
/// cells; positive samples map into `BLOCKS` with at least the lowest block.
pub fn sparkline(values: &[f64], width: usize) -> Vec<SparkCell> {
    if width == 0 {
        return Vec::new();
    }
    let start = values.len().saturating_sub(width);
    let window = &values[start..];
    let sanitized = window
        .iter()
        .map(|v| if v.is_finite() && *v > 0.0 { *v } else { 0.0 })
        .collect::<Vec<_>>();
    let max = sanitized.iter().copied().fold(1.0_f64, f64::max);
    let mut cells = vec![SparkCell::blank(); width - sanitized.len()];
    cells.extend(sanitized.iter().map(|value| cell_for(*value, max)));
    cells
}

fn cell_for(value: f64, max: f64) -> SparkCell {
    if value <= 0.0 {
        return SparkCell::blank();
    }
    let ratio = (value / max).clamp(0.0, 1.0);
    let index = ((ratio * 7.0).floor() as usize).min(7);
    SparkCell {
        ch: BLOCKS[index],
        level: index as f64 / 7.0,
        active: true,
    }
}

/// Convenience text form for tests/dump-like consumers.
pub fn sparkline_text(values: &[f64], width: usize) -> String {
    sparkline(values, width)
        .into_iter()
        .map(|cell| cell.ch)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_and_zero_values_render_blank_cells() {
        let cells = sparkline(&[], 4);
        assert_eq!(cells.len(), 4);
        assert!(cells.iter().all(|c| !c.active && c.ch == ' '));
        let zeros = sparkline(&[0.0, 0.0, 0.0], 3);
        assert!(zeros.iter().all(|c| !c.active && c.ch == ' '));
    }

    #[test]
    fn rising_values_use_increasing_blocks() {
        let text = sparkline_text(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0], 8);
        assert_eq!(text, "▁▂▃▄▅▆▇█");
    }

    #[test]
    fn auto_scale_and_floor_prevent_zero_division() {
        let tiny = sparkline(&[0.001, 0.001, 0.001], 3);
        assert!(tiny.iter().all(|c| c.active && c.ch == BLOCKS[0]));
        let steady = sparkline(&[5.0, 5.0, 5.0], 3);
        assert!(steady.iter().all(|c| c.active && c.ch == '█'));
        assert!((steady[0].level - 1.0).abs() < 1e-9);
    }

    #[test]
    fn long_input_keeps_latest_width_values() {
        let cells = sparkline(&[1.0, 8.0, 4.0, 4.0], 2);
        assert_eq!(cells.len(), 2);
        assert_eq!(cells[0].ch, BLOCKS[7]);
        assert_eq!(cells[1].ch, BLOCKS[7]);
    }

    #[test]
    fn short_input_is_left_padded_with_blank_cells() {
        let cells = sparkline(&[5.0], 3);
        assert_eq!(cells[0].ch, ' ');
        assert_eq!(cells[1].ch, ' ');
        assert_eq!(cells[2].ch, '█');
    }

    #[test]
    fn non_finite_and_negative_values_are_ignored() {
        let text = sparkline_text(&[f64::NAN, -2.0, f64::INFINITY, 1.0], 4);
        assert_eq!(text, "   █");
    }

    #[test]
    fn zero_width_returns_empty() {
        assert!(sparkline(&[1.0, 2.0], 0).is_empty());
    }
}
