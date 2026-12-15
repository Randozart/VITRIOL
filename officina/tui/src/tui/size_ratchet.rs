// File-size ratchet (2026-11-18).
//
// The TUI's three biggest files hold 63 % of the crate (state.rs 9.6k, mod.rs
// 5.8k, layout.rs 5.6k). Splitting them is a multi-stage job; what must not
// happen in the meantime is them GROWING. This test freezes the current size of
// every source file and fails in both directions:
//
//   - a file above its budget  -> new behaviour landed in a monolith;
//   - a file below its budget  -> the budget is stale and must be lowered, or the
//                                 ratchet silently re-opens the room that was won.
//
// When you genuinely must add lines to a budgeted file, raise its number in the
// same commit and say why in the message — that is the review moment.

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::{Path, PathBuf};

    /// Frozen line counts, 2026-11-18. Lowering these over time is the point.
    const BUDGETS: &[(&str, usize)] = &[
        // +261 (2026-11-19): NEW module — TAB mode-popup logic (load/fallback/
        // selection/command); render lives in layout.rs. Under the 1000-line
        // unbudgeted cap today; budget it if it grows.
        // 378 (2026-11-21): per-mode chip colours (mtime-cached facts read).
        // +7 (2026-12-02): the PERPETUAL fallback entry (9 modes). Data row.
        ("src/tui/mode_popup.rs", 397),
        // 113 (2026-11-21): band content hold (new module).
        // +21 (2026-12-12): the partial-shrink fill (fresh lines + held extras)
        // and its test — the doc promised it and the code returned `fresh`
        // alone, so a 3→1 line change painted two bare reserved rows.
        ("src/tui/band_hold.rs", 134),
        // +2 (2026-11-19): aethership rename in theme help + repaint test.
        // +6 (2026-11-19): mode_popup state field.
        // +5 (2026-11-20): watchdog countdown test tolerance widened 18..=21
        // (now_ms sampled twice; wall-clock drift under loaded runner).
        // -225 (2026-12-02): composer ghost-text feature removed (field, type,
        // refresh/accept/dismiss/log, path helpers, two tests).
        // +12 (2026-12-12): one `band: BandStore` field, its init, the
        // officina-band payload branch and reset_band's reset. The model itself
        // lives in band_model.rs (new module) — the field is the only growth.
        // +3 (2026-12-15): one composer::Scroll field + init; the composer
        // geometry/scroll model lives in composer.rs.
        // -230 (2026-12-15): local /model picker removed — model-catalog owns
        // the single /model command.
        // +49 (2026-12-15): ChatEntry::Image variant, image hitboxes/suspend
        // field, and push/preview helpers (rendering lives in image_view.rs).
        ("src/tui/state.rs", 9_233),
        // +2 (2026-11-19): reasoning_guard registration and its one-line call in agent_end.
        // +63 (2026-11-19): TAB mode-popup dispatch (open/guard/keys/submit).
        // +1 (2026-11-20): base module registration (paint-first underlay).
        // +12 (2026-11-21): R3 RouterPolicy recovery arm (notice-only).
        // -74 (2026-12-02): ghost-text key paths, Tab guard and two tests removed.
        // +1 (2026-12-12): band_model module registration.
        // +5 (2026-12-15): composer module registration and wheel/key-reset hook.
        // -113 (2026-12-15): local /model modal removed; extension-command
        // streaming routing and handled-prompt state refresh added.
        // +63 (2026-12-15): image tool details → ChatEntry::Image, click overlay,
        // suspend_external hook, /image-preview command and integration test.
        ("src/tui/mod.rs", 5_741),
        // +77 (2026-11-19): /-menu fill (+8) and render_mode_popup (+69) —
        // the popup widget; the popup LOGIC lives in mode_popup.rs (new file).
        // +21 (2026-11-20): per-column ignition_spans (rule gradient).
        // +59 (2026-11-20): BaseFill paint-first + 13 Clear→ClearBase + INV-1 gate.
        // 5802 (2026-11-21): mode_chip consults declared colours first.
        // +27 (2026-12-02): PERPETUAL glyph + declared-colour fallback arm and
        // its chip test. Table + one test, not new behaviour in the monolith.
        // +39 (2026-12-02): flame_rows is total-1 (no forced body row) and the
        // taper test covers the three regimes differentially.
        // -30 (2026-12-02): the ghost render arm is gone; the composer falls straight
        // through to the motto placeholder.
        // -44 (2026-12-12): the tier-blind indicator_blocks/take(3) assembly, the
        // widget-level draft filter, the `_ => 9` sort and the echo-test alias are
        // gone; the model and its tests live in band_model.rs.
        // -135 (2026-12-15): composer geometry/wrap/scroll helpers+tests moved to
        // composer.rs (new unbudgeted module).
        // -238 (2026-12-15): local /model modal removed.
        // +4 (2026-12-15): image transcript hitboxes alongside thinking/tool.
        ("src/tui/layout.rs", 5_428),
        ("src/session_guard.rs", 1_324),
        ("src/tui/caduceus.rs", 1_253),
        // +12 (2026-11-19): monokai + catppuccin embedded-theme resolution.
        ("src/markdown.rs", 1_263),
        // +143 (2026-11-19): three new theme statics (monokai/catppuccin/kombat)
        // + the logo-contrast gate test — palette data rows + one gate, not
        // behaviour; splitting a palette table buys nothing.
        // +76 (2026-11-20): base_bg derivation + BASE_BG accessor + the
        // off-by-one/derived-not-stored gates (kitty background_opacity fix,
        // plan 2026-11-20-tui-opaque-base-bg).
        ("src/theme.rs", 1_168),
        // +77 (2026-11-19): cell_heat (inward→outward) + glow_bend (hot-core
        // white bend) + their pinning tests.
        // +63 (2026-11-20): rule_column_color (per-column fire-mass gradient),
        // edge_t hoist fix, gradient pinning tests.
        // +46 (2026-12-02): one height contract — rows_for counts the ignition
        // row, body_rows_for(), the floor guard, and the mask/noise envelope.
        // The geometry TESTS moved to src/fire_geometry_tests.rs instead of
        // growing this file.
        ("src/fire.rs", 1_253),
        // New test module (2026-12-02): strip geometry, rule-only small fire,
        // field/mask agreement. Under the 1000-line unbudgeted cap.
        ("src/fire_geometry_tests.rs", 156),
    ];

    /// Files smaller than this are not budgeted: below it, a new file cannot be
    /// the monolith problem.
    const UNBUDGETED_MAX: usize = 1_000;

    fn source_root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src")
    }

    fn count_lines(path: &Path) -> std::io::Result<usize> {
        Ok(fs::read_to_string(path)?.lines().count())
    }

    /// Every `.rs` file under `src`, relative to the crate root, with its line count.
    fn walk(dir: &Path, root: &Path, out: &mut BTreeMap<String, usize>) {
        let Ok(read) = fs::read_dir(dir) else {
            return;
        };
        for entry in read.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, root, out);
                continue;
            }
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let rel = format!("src/{rel}");
            if let Ok(lines) = count_lines(&path) {
                out.insert(rel, lines);
            }
        }
    }

    #[test]
    fn no_source_file_outgrows_its_budget() {
        let root = source_root();
        let mut sizes = BTreeMap::new();
        walk(&root, &root, &mut sizes);
        assert!(
            sizes.len() > 20,
            "the walk found {} files — it must see the tree, or this gate is vacuous",
            sizes.len()
        );
        let budgets: BTreeMap<&str, usize> = BUDGETS.iter().copied().collect();
        let mut over = Vec::new();
        for (file, lines) in &sizes {
            if let Some(budget) = budgets.get(file.as_str()) {
                if lines > budget {
                    over.push(format!("{file}: {lines} > {budget}"));
                }
            } else if *lines > UNBUDGETED_MAX {
                over.push(format!(
                    "{file}: {lines} lines but not budgeted (add a BUDGETS entry)"
                ));
            }
        }
        assert!(
            over.is_empty(),
            "file-size ratchet tripped — move the new behaviour into a module:\n{}",
            over.join("\n")
        );
    }

    #[test]
    fn budgets_are_not_stale() {
        let root = source_root();
        let mut sizes = BTreeMap::new();
        walk(&root, &root, &mut sizes);
        // A file that shrank must have its budget lowered in the same breath;
        // otherwise the ratchet silently hands the room back.
        let stale: Vec<String> = BUDGETS
            .iter()
            .filter_map(|(file, budget)| {
                let lines = sizes.get(*file)?;
                (*lines < *budget).then(|| format!("{file}: {lines} < {budget} — lower the budget"))
            })
            .collect();
        assert!(stale.is_empty(), "stale budgets:\n{}", stale.join("\n"));
    }
}
