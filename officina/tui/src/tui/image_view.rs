//! Image transcript entries: details parsing, terminal preview (ttyimg) and
//! the fullscreen overlay command (mediapane tty / preview-image).

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};

use crate::theme;

pub const MAX_IMAGE_BYTES: u64 = 25 * 1024 * 1024;
pub const PREVIEW_ROWS: u16 = 18;
const PREVIEW_COLS_CAP: u16 = 80;

#[derive(Debug, Clone)]
pub struct ImageInfo {
    pub path: PathBuf,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub provider: String,
    pub model: String,
}

pub type PreviewCache = Option<(u16, u64, Vec<Line<'static>>)>;

fn as_str<'a>(value: Option<&'a serde_json::Value>, key: &str) -> Option<&'a str> {
    value?
        .get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
}

/// Extract `details.image` from an imagegen tool result.
pub fn parse_details(details: Option<&serde_json::Value>) -> Option<ImageInfo> {
    let image = details?.get("image")?;
    let path = as_str(Some(image), "path")?;
    Some(ImageInfo {
        path: PathBuf::from(path),
        mime: as_str(Some(image), "mime")
            .unwrap_or("image/png")
            .to_string(),
        width: image.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        height: image.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        provider: as_str(Some(image), "provider")
            .unwrap_or("image")
            .to_string(),
        model: as_str(Some(image), "model").unwrap_or("").to_string(),
    })
}

pub fn validate_path(raw: &str, cwd: &Path) -> Result<PathBuf, String> {
    if raw.trim().is_empty() {
        return Err("usage: /image-preview <path>".to_string());
    }
    let candidate = PathBuf::from(raw.trim());
    let path = if candidate.is_absolute() {
        candidate
    } else {
        cwd.join(candidate)
    };
    let meta = std::fs::metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a file", path.display()));
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return Err(format!(
            "{} exceeds {} MiB cap",
            path.display(),
            MAX_IMAGE_BYTES / (1024 * 1024)
        ));
    }
    Ok(path)
}

fn has_executable(name: &str, path_env: Option<&OsStr>) -> bool {
    let Some(path_env) = path_env else {
        return false;
    };
    std::env::split_paths(path_env).any(|dir| {
        let candidate = dir.join(name);
        candidate.is_file()
    })
}

/// Pick the overlay viewer argv for this host (pure for tests).
pub fn preview_argv_for(path: &Path, path_env: Option<&OsStr>) -> Option<Vec<String>> {
    let path = path.to_string_lossy().to_string();
    if has_executable("mediapane", path_env) {
        return Some(vec!["mediapane".into(), "tty".into(), path]);
    }
    if has_executable("preview-image", path_env) {
        return Some(vec!["preview-image".into(), path]);
    }
    None
}

pub fn preview_argv(path: &Path) -> Option<Vec<String>> {
    let env = std::env::var_os("PATH");
    preview_argv_for(path, env.as_deref())
}

fn file_stamp(path: &Path) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    if let Ok(meta) = std::fs::metadata(path) {
        meta.len().hash(&mut h);
        if let Ok(modified) = meta.modified() {
            if let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH) {
                dur.as_secs().hash(&mut h);
                dur.subsec_nanos().hash(&mut h);
            }
        }
    }
    h.finish()
}

fn trunc_line(line: String, width: usize) -> String {
    crate::tui::width::trunc_cols(&line, width)
}

fn header_and_footer(info: &ImageInfo, width: usize) -> (Line<'static>, Line<'static>) {
    let name = info
        .path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| info.path.display().to_string());
    let model_part = if info.model.is_empty() {
        info.provider.clone()
    } else {
        format!("{}/{}", info.provider, info.model)
    };
    let header = format!(
        "  [image] {name} · {}x{} · {model_part} · {}",
        info.width, info.height, info.mime
    );
    let footer = format!("  open: click or /image-preview {}", info.path.display());
    (
        Line::from(Span::styled(
            trunc_line(header, width),
            Style::new()
                .fg(theme::GOLD())
                .bg(theme::BG())
                .add_modifier(Modifier::BOLD),
        )),
        Line::from(Span::styled(
            trunc_line(footer, width),
            Style::new().fg(theme::MUTED()).bg(theme::BG()),
        )),
    )
}

fn run_ttyimg(path: &Path, cols: u16) -> Option<Vec<Line<'static>>> {
    let output = std::process::Command::new("ttyimg")
        .arg("--cols")
        .arg(cols.to_string())
        .arg("--rows")
        .arg(PREVIEW_ROWS.to_string())
        .arg("--mode")
        .arg("half")
        .arg(path)
        .output()
        .ok()?;
    if !output.status.success() || output.stdout.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut lines: Vec<Line<'static>> = Vec::new();
    for raw in text.lines().take(PREVIEW_ROWS as usize) {
        let parsed = crate::tui::ansi::parse_line(raw);
        let mut spans = vec![Span::raw("  ")];
        spans.extend(parsed.spans);
        lines.push(Line::from(spans));
    }
    if lines.is_empty() {
        return None;
    }
    Some(lines)
}

/// Render an image transcript block, caching the ttyimg preview by width+stamp.
pub fn render_lines(
    info: &ImageInfo,
    width: usize,
    cache: &mut PreviewCache,
) -> Vec<Line<'static>> {
    let stamp = file_stamp(&info.path);
    if let Some((cached_w, cached_stamp, cached)) = cache.as_ref() {
        if *cached_w as usize == width && *cached_stamp == stamp {
            return cached.clone();
        }
    }
    let (header, footer) = header_and_footer(info, width);
    let mut out = vec![header];
    let cols = (width.saturating_sub(2)).clamp(10, PREVIEW_COLS_CAP as usize) as u16;
    if info.path.is_file() {
        if let Some(preview) = run_ttyimg(&info.path, cols) {
            out.extend(preview);
            out.push(footer);
            *cache = Some((width as u16, stamp, out.clone()));
            return out;
        }
    }
    out.push(Line::from(Span::styled(
        trunc_line(format!("  {}", info.path.display()), width),
        Style::new().fg(theme::TEXT()).bg(theme::BG()),
    )));
    out.push(footer);
    *cache = Some((width as u16, stamp, out.clone()));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::os::unix::fs::PermissionsExt;

    fn bin(dir: &Path, name: &str) {
        std::fs::create_dir_all(dir).unwrap();
        let p = dir.join(name);
        std::fs::write(&p, "#!/bin/sh\nexit 0\n").unwrap();
        let mut perms = std::fs::metadata(&p).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&p, perms).unwrap();
    }

    #[test]
    fn parses_image_details_and_ignores_other_tools() {
        let details = serde_json::json!({
            "image": {
                "path": "/tmp/a.png", "mime": "image/png",
                "width": 64, "height": 32, "provider": "gpt", "model": "gpt-image-2"
            }
        });
        let info = parse_details(Some(&details)).unwrap();
        expect_info(&info);
        assert!(parse_details(Some(&serde_json::json!({"diff": "x"}))).is_none());
        assert!(parse_details(None).is_none());
    }

    fn expect_info(info: &ImageInfo) {
        assert_eq!(info.path, PathBuf::from("/tmp/a.png"));
        assert_eq!(info.width, 64);
        assert_eq!(info.height, 32);
        assert_eq!(info.provider, "gpt");
    }

    #[test]
    fn prefers_mediapane_then_preview_image() {
        let dir = std::env::temp_dir().join(format!("officina-imgview-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        bin(&dir, "preview-image");
        let env = dir.clone().into_os_string();
        let argv = preview_argv_for(Path::new("/tmp/x.png"), Some(&env)).unwrap();
        assert_eq!(argv, vec!["preview-image", "/tmp/x.png"]);
        bin(&dir, "mediapane");
        let argv = preview_argv_for(Path::new("/tmp/x.png"), Some(&env)).unwrap();
        assert_eq!(argv, vec!["mediapane", "tty", "/tmp/x.png"]);
        assert!(preview_argv_for(
            Path::new("/tmp/x.png"),
            Some(&OsString::from("/nonexistent"))
        )
        .is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn falls_back_to_card_when_preview_cannot_run() {
        let dir = std::env::temp_dir().join(format!("officina-imgcard-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let missing = dir.join("missing.png");
        let mut cache = None;
        let info = ImageInfo {
            path: missing,
            mime: "image/png".into(),
            width: 10,
            height: 20,
            provider: "gpt".into(),
            model: "m1".into(),
        };
        let lines = render_lines(&info, 80, &mut cache);
        let text = lines
            .iter()
            .flat_map(|l| l.spans.iter().map(|s| s.content.as_ref()))
            .collect::<String>();
        assert!(text.contains("[image] missing.png"));
        assert!(text.contains("/image-preview"));
        assert!(cache.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validates_preview_paths() {
        let dir = std::env::temp_dir().join(format!("officina-imgval-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("ok.png");
        std::fs::write(&file, [1u8]).unwrap();
        assert!(validate_path("ok.png", &dir).is_ok());
        assert!(validate_path("missing.png", &dir)
            .unwrap_err()
            .contains("missing"));
        assert!(validate_path("", &dir).unwrap_err().contains("usage"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
