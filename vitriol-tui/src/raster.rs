//! Standard 8-dot braille vertical time-series raster.
//!
//! One terminal cell holds 2 dot-columns × 4 dot-rows:
//! left column (top→bottom) = bits 0x01, 0x02, 0x04, 0x40;
//! right column (top→bottom) = bits 0x08, 0x10, 0x20, 0x80.
//! A `cells × rows` raster therefore holds `2*cells` time samples and
//! `4*rows` vertical levels. Samples fill from the bottom up; zero samples
//! leave the bottom-row baseline dots (`⣀`) visible rather than vanishing.

use std::collections::VecDeque;

/// Left-column dot bits, top to bottom (Unicode braille dots 1,2,3,7).
pub const LEFT_BITS: [u8; 4] = [0x01, 0x02, 0x04, 0x40];
/// Right-column dot bits, top to bottom (Unicode braille dots 4,5,6,8).
pub const RIGHT_BITS: [u8; 4] = [0x08, 0x10, 0x20, 0x80];

/// Scale used to map values onto the raster height.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum RasterScale {
    /// Auto-scale to the visible maximum with a non-negative floor.
    Auto { floor: f64 },
    /// Fixed range (e.g. 0..1 for ratios, 0..100 for temperature).
    Fixed { min: f64, max: f64 },
}

/// One rendered terminal cell.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RasterCell {
    /// Braille glyph for this cell.
    pub ch: char,
    /// Normalized sample strength 0..1 for theme coloring.
    pub level: f64,
    /// True when at least one of the two samples in this cell is positive.
    pub filled: bool,
}

impl RasterCell {
    fn blank() -> Self {
        Self {
            ch: glyph(0xC0), // bottom baseline dots
            level: 0.0,
            filled: false,
        }
    }
}

/// Braille glyph for an 8-dot mask (0..=0xFF).
pub fn glyph(mask: u8) -> char {
    char::from_u32(0x2800 + mask as u32).unwrap_or('\u{2800}')
}

fn sanitize(value: f64) -> f64 {
    if value.is_finite() && value > 0.0 {
        value
    } else {
        0.0
    }
}

fn scale_max(values: &[f64], scale: RasterScale) -> (f64, f64) {
    match scale {
        RasterScale::Fixed { min, max } => {
            let min = if min.is_finite() { min } else { 0.0 };
            let max = if max.is_finite() { max } else { min + 1.0 };
            if max <= min {
                (min, min + 1.0)
            } else {
                (min, max)
            }
        }
        RasterScale::Auto { floor } => {
            let floor = if floor.is_finite() {
                floor.max(0.0)
            } else {
                0.0
            };
            let max = values.iter().copied().map(sanitize).fold(floor, f64::max);
            let max = if max > 0.0 { max } else { 1.0 };
            (0.0, max)
        }
    }
}

fn normalized(value: f64, min: f64, max: f64) -> f64 {
    if value <= 0.0 && min >= 0.0 {
        0.0
    } else {
        ((value - min) / (max - min)).clamp(0.0, 1.0)
    }
}

fn sample_height(ratio: f64, total_dots: usize) -> usize {
    if ratio <= 0.0 {
        1 // baseline dot (bottom of the raster)
    } else {
        ((ratio * total_dots as f64).round() as usize).clamp(2, total_dots)
    }
}

fn dot_lit(global_row: usize, total_dots: usize, height: usize) -> bool {
    // global_row counts from the top; height counts lit dots from the bottom
    global_row + height >= total_dots
}

/// Build a `rows × cells` vertical braille raster from the latest values.
///
/// Missing history on the left is padded with zero/baseline samples; values
/// beyond `2*cells` are clipped (latest at the right edge). `level` uses the
/// stronger of the two samples in each cell for theme coloring.
pub fn raster(
    values: &[f64],
    cells: usize,
    rows: usize,
    scale: RasterScale,
) -> Vec<Vec<RasterCell>> {
    if rows == 0 {
        return Vec::new();
    }
    if cells == 0 {
        return vec![Vec::new(); rows];
    }
    let columns = cells * 2;
    let total_dots = rows * 4;
    let start = values.len().saturating_sub(columns);
    let visible = values[start..]
        .iter()
        .copied()
        .map(sanitize)
        .collect::<Vec<_>>();
    let (min, max) = scale_max(&visible, scale);
    let mut padded = vec![0.0; columns - visible.len()];
    padded.extend(visible.iter().copied());
    let ratios = padded
        .iter()
        .map(|v| normalized(*v, min, max))
        .collect::<Vec<_>>();
    let positive = padded.iter().map(|v| *v > 0.0).collect::<Vec<_>>();
    let heights = ratios
        .iter()
        .map(|r| sample_height(*r, total_dots))
        .collect::<Vec<_>>();

    (0..rows)
        .map(|row| {
            (0..cells)
                .map(|cell| {
                    let left = cell * 2;
                    let right = left + 1;
                    let mut mask = 0u8;
                    for local in 0..4 {
                        let global_row = row * 4 + local;
                        if dot_lit(global_row, total_dots, heights[left]) {
                            mask |= LEFT_BITS[local];
                        }
                        if dot_lit(global_row, total_dots, heights[right]) {
                            mask |= RIGHT_BITS[local];
                        }
                    }
                    let filled = positive[left] || positive[right];
                    let level = if filled {
                        ratios[left].max(ratios[right])
                    } else {
                        0.0
                    };
                    let ch = if mask == 0 && !filled {
                        RasterCell::blank().ch
                    } else {
                        glyph(mask)
                    };
                    RasterCell { ch, level, filled }
                })
                .collect()
        })
        .collect()
}

/// Convenience text for tests/diagnostics: one string per terminal row.
#[allow(dead_code)] // retained raster diagnostic/test helper
pub fn raster_text(values: &[f64], cells: usize, rows: usize, scale: RasterScale) -> Vec<String> {
    raster(values, cells, rows, scale)
        .into_iter()
        .map(|row| row.into_iter().map(|cell| cell.ch).collect())
        .collect()
}

/// Convert a slice into a bounded deque (useful for callers/tests).
#[allow(dead_code)] // retained helper for bounded-history callers/tests
pub fn bounded(values: &[f64]) -> VecDeque<f64> {
    values.iter().copied().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eight_dot_masks_and_glyphs() {
        assert_eq!(glyph(0x00), '\u{2800}');
        assert_eq!(glyph(0xC0), '\u{28C0}'); // baseline bottom dots
        assert_eq!(glyph(0xFF), '\u{28FF}'); // full cell
        assert_eq!(LEFT_BITS, [0x01, 0x02, 0x04, 0x40]);
        assert_eq!(RIGHT_BITS, [0x08, 0x10, 0x20, 0x80]);
    }

    #[test]
    fn zero_values_leave_baseline_dots() {
        let rows = raster(&[], 2, 1, RasterScale::Auto { floor: 1.0 });
        assert_eq!(rows.len(), 1);
        assert!(rows[0].iter().all(|c| !c.filled && c.ch == '\u{28C0}'));
        let row = raster_text(&[0.0, 0.0], 2, 1, RasterScale::Auto { floor: 1.0 });
        assert_eq!(row, vec!["⣀⣀"]);
    }

    #[test]
    fn full_value_fills_all_dots() {
        let row = raster_text(&[1.0, 1.0], 1, 1, RasterScale::Fixed { min: 0.0, max: 1.0 });
        assert_eq!(row, vec!["⣿"]);
        let cells = raster(&[1.0], 1, 1, RasterScale::Fixed { min: 0.0, max: 1.0 });
        assert!(cells[0][0].filled && (cells[0][0].level - 1.0).abs() < 1e-9);
    }

    #[test]
    fn two_rows_add_eight_vertical_levels() {
        let low = raster_text(&[0.5, 0.5], 1, 2, RasterScale::Fixed { min: 0.0, max: 1.0 });
        assert_eq!(low.len(), 2);
        assert_eq!(low[0], "\u{2800}"); // top half empty
        assert_eq!(low[1], "⣿"); // bottom four dots full
        let high = raster_text(&[1.0, 1.0], 1, 2, RasterScale::Fixed { min: 0.0, max: 1.0 });
        assert_eq!(high, vec!["⣿", "⣿"]);
    }

    #[test]
    fn latest_values_are_right_aligned_and_history_padded_left() {
        let row = raster_text(&[1.0], 2, 1, RasterScale::Fixed { min: 0.0, max: 1.0 });
        // 2 cells = 4 sample columns: [0, 0, 0, 1.0]; baseline in first cells, full right
        // first cell both zero baseline = ⣀; second cell left zero/baseline, right full
        let cells = raster(&[1.0], 2, 1, RasterScale::Fixed { min: 0.0, max: 1.0 });
        assert_eq!(cells[0][0].ch, '\u{28C0}');
        assert_eq!(cells[0][1].ch, '\u{28F8}');
        assert_eq!(row[0].chars().count(), 2);
    }

    #[test]
    fn long_history_keeps_latest_width_samples() {
        let rows = raster(
            &[0.0, 1.0, 1.0, 1.0],
            1,
            1,
            RasterScale::Fixed { min: 0.0, max: 1.0 },
        );
        assert_eq!(rows[0][0].ch, '⣿');
        let rows = raster(
            &[1.0, 0.0, 0.0, 0.0],
            1,
            1,
            RasterScale::Fixed { min: 0.0, max: 1.0 },
        );
        assert_eq!(rows[0][0].ch, '\u{28C0}');
    }

    #[test]
    fn auto_scale_uses_visible_max_with_floor() {
        let rows = raster(
            &[1.0, 2.0, 4.0, 8.0],
            2,
            1,
            RasterScale::Auto { floor: 1.0 },
        );
        assert!(rows[0].iter().any(|c| c.filled));
        // steady tiny values still produce active cells above the baseline
        let cells = raster(&[0.01, 0.01], 1, 1, RasterScale::Auto { floor: 1.0 });
        assert!(cells[0][0].filled);
        assert!(cells[0][0].ch != '\u{28C0}');
    }

    #[test]
    fn non_finite_and_negative_values_are_zero() {
        let row = raster_text(
            &[f64::NAN, -1.0, f64::INFINITY],
            2,
            1,
            RasterScale::Auto { floor: 1.0 },
        );
        assert_eq!(row, vec!["⣀⣀"]);
    }

    #[test]
    fn zero_dimensions_are_safe() {
        assert!(raster(&[1.0], 0, 1, RasterScale::Auto { floor: 1.0 }).len() == 1);
        assert!(raster(&[1.0], 2, 0, RasterScale::Auto { floor: 1.0 }).is_empty());
        assert!(raster(&[], 0, 0, RasterScale::Auto { floor: 1.0 }).is_empty());
    }
}
