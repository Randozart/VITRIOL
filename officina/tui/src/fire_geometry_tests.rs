// Geometry of the strip itself (2026-12-02): the height contract, the
// rule-only small fire, and the invariant that the drawn field never claims a
// cell the tint mask denies. Split out of fire.rs (a budgeted file) because
// these pin a CONTRACT, not a rendering detail.
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;

    /// Draw the field at a given height and read the resulting cells back.
    fn draw(rows: u16, width: u16, level: f64, phase: u128) -> (Vec<Vec<char>>, Vec<Vec<bool>>) {
        let mut term = Terminal::new(TestBackend::new(width, rows)).unwrap();
        let mut mask: Vec<Vec<bool>> = Vec::new();
        term.draw(|f| {
            let area = ratatui::layout::Rect::new(0, 0, width, rows);
            mask = render(f, area, phase, level, FireStyle::Pulse, DEFAULT_TAPER)
                .iter()
                .map(|row| row.iter().map(Option::is_some).collect())
                .collect();
        })
        .unwrap();
        let buf = term.backend().buffer();
        let cells = (0..rows)
            .map(|y| (0..width).map(|x| buf[(x, y)].symbol().chars().next().unwrap_or(' ')).collect())
            .collect();
        (cells, mask)
    }

    #[test]
    fn rows_for_counts_the_ignition_row() {
        // Off, then the rule-only band, then a body row per 0.2 of level.
        assert_eq!(rows_for(0.0), 0);
        // Rule-only until a body row can actually light (first one needs
        // level ~0.334; the threshold is 0.40 for margin).
        for level in [0.04, 0.10, 0.20, 0.30, 0.39] {
            assert_eq!(rows_for(level), 1, "level {level} must be rule-only");
            assert_eq!(body_rows_for(level), 0);
        }
        for (level, total) in [(0.40, 2), (0.55, 3), (0.70, 4), (0.85, 5), (1.0, 6)] {
            assert_eq!(rows_for(level), total, "level {level}");
            assert_eq!(body_rows_for(level), total - 1);
        }
        // Monotone: the strip never shrinks as the load rises.
        let mut prev = 0;
        for step in 0..=100 {
            let rows = rows_for(step as f64 / 100.0);
            assert!(rows >= prev, "rows_for shrank at {}", step as f64 / 100.0);
            prev = rows;
        }
    }

    #[test]
    fn idle_fire_is_the_rule_only() {
        // The owner spec: on low fire nothing above the rule is touched.
        for level in [0.05, 0.10, 0.20, 0.35] {
            assert_eq!(body_rows_for(level), 0, "level {level} must draw no body row");
        }
    }

    #[test]
    fn rule_is_gapped_at_low_load_and_solid_at_working_load() {
        let w = 101;
        let low = line_cells(w, 1, 0, 0.10, DEFAULT_TAPER);
        let lit = low.iter().filter(|c| c.is_some()).count();
        assert!(lit > 0, "the low fire must claim some columns");
        assert!(lit < w / 2, "low fire must keep gaps between flamelets: {lit}/{w}");

        let high = line_cells(w, 1, 0, 0.6, DEFAULT_TAPER);
        // Every column with reach is claimed at working load (the base is
        // unbroken); only the dead middle band keeps its underscore.
        for (x, cell) in high.iter().enumerate() {
            let reach = column_light(column_edge(x, w), 0.6) > 0.0;
            assert_eq!(cell.is_some(), reach, "column {x} disagrees with its reach");
        }
    }

    #[test]
    fn no_body_row_is_a_flat_band() {
        // One body row is the shape-driven case (level where total == 2): the
        // row must not be lit across the whole envelope. Before the fix the
        // reach-the-rule clamp made base_frac == the row's own fraction, so
        // every column drew — the "full low fire" the owner reported.
        let (w, rows) = (101u16, 1u16);
        for level in [0.45, 0.50, 0.53] {
            let (cells, _) = draw(rows, w, level, 0);
            let envelope = (0..w as usize)
                .filter(|&x| inside_tongue(column_edge(x, w as usize), 0.5, DEFAULT_TAPER))
                .count();
            let lit = cells[0].iter().filter(|c| **c != ' ').count();
            assert!(
                lit * 2 < envelope.max(1),
                "level {level}: one body row drew {lit} of an {envelope}-cell envelope — that is a band"
            );
        }
    }

    #[test]
    fn field_never_exceeds_the_tint_mask() {
        // The field may dither a cell away, and embers (⠁) are decoration that
        // never tints text — but no DRAWN flame cell may sit outside the mask.
        for rows in [1u16, 2, 3, 5] {
            for level in [0.30, 0.55, 0.90] {
                let (cells, mask) = draw(rows, 81, level, 240);
                assert_eq!(mask.len(), rows as usize, "mask height must match the field");
                for (y, row) in cells.iter().enumerate() {
                    for (x, ch) in row.iter().enumerate() {
                        if *ch == ' ' || *ch == '\u{2801}' {
                            continue; // blank, or an ember above the flame
                        }
                        assert!(
                            mask[y][x],
                            "rows={rows} level={level}: field drew '{ch}' at ({x},{y}) outside the tint mask"
                        );
                    }
                }
            }
        }
    }

    /// Debugging aid, not an assertion: print the strip (body rows over the
    /// rule) for a few levels so the three regimes can be eyeballed.
    /// `cargo test --bin officina capture_strip -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn capture_strip_for_eyes() {
        for level in [0.10f64, 0.25, 0.45, 0.60, 0.95] {
            let total = rows_for(level);
            let body = body_rows_for(level);
            println!("\n-- level {level:.2}: total {total} row(s), body {body}, rule 1 --");
            if body > 0 {
                let (cells, _) = draw(body as u16, 78, level, 0);
                for row in cells {
                    println!("|{}|", row.into_iter().collect::<String>());
                }
            }
            let rule: String = line_cells(78, body.max(1), 0, level, DEFAULT_TAPER)
                .into_iter()
                .map(|c| c.unwrap_or('_'))
                .collect();
            println!("|{rule}|");
        }
    }
