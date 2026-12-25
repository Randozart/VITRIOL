//! Recognition of slot-tagged engine log messages and terminal text cleanup.

use std::borrow::Cow;
use std::collections::HashMap;

/// Accept only the engine's SLT prefix, optionally wrapped by its logger.
pub fn slot_id(line: &str) -> Option<u64> {
    if !line.contains("slot ") {
        return None;
    }
    let clean = strip_ansi(line);
    let message = unwrap_message(&clean)?;
    let (prefix, message) = message.split_once("slot ")?;
    if !prefix.split_whitespace().all(|word| {
        matches!(word, "I" | "W" | "E" | "D")
            || (word.starts_with(|c: char| c.is_ascii_digit())
                && word
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || byte == b'.'))
    }) {
        return None;
    }
    slot_body(message).map(|(id, _)| id)
}

/// The sidebar has room for the slot and message before the log prefix.
pub fn compact_slot(line: &str) -> Option<String> {
    let line = unwrap_message(line)?;
    let (_, body) = line.split_once("slot ")?;
    let (id, message) = slot_body(body)?;
    Some(format!("#{id} {}", message.trim()))
}

fn unwrap_message(line: &str) -> Option<Cow<'_, str>> {
    if !line.starts_with('{') {
        return Some(Cow::Borrowed(line));
    }
    let event: serde_json::Value = serde_json::from_str(line).ok()?;
    if event["type"] != "log" {
        return None;
    }
    Some(Cow::Owned(event["msg"].as_str()?.to_owned()))
}

fn slot_body(body: &str) -> Option<(u64, &str)> {
    let (function, rest) = body.split_once(": id ")?;
    if function.trim().is_empty()
        || !function
            .trim()
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        return None;
    }
    let (id, task) = rest.split_once(" | task ")?;
    let (task_id, message) = task.split_once(" | ")?;
    task_id.parse::<i64>().ok()?;
    Some((id.trim().parse().ok()?, message))
}

/// Parse an engine slot-tagged line into `(slot, task, message)`.
fn slot_fields(line: &str) -> Option<(u64, i64, String)> {
    let clean = strip_ansi(line);
    let message = unwrap_message(&clean)?;
    let (_, body) = message.split_once("slot ")?;
    let (function, rest) = body.split_once(": id ")?;
    if function.trim().is_empty()
        || !function
            .trim()
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        return None;
    }
    let (id, task) = rest.split_once(" | task ")?;
    let (task_id, text) = task.split_once(" | ")?;
    Some((
        id.trim().parse().ok()?,
        task_id.parse::<i64>().ok()?,
        text.to_string(),
    ))
}

/// Engine per-slot progress lines that are emitted repeatedly (throttled).
fn is_progress_timing(message: &str) -> bool {
    message.starts_with("prompt processing, n_tokens =") || message.starts_with("n_gen =")
}

/// Collapse repeated per-slot progress lines (`prompt processing`, `n_gen`) to
/// the latest one per `(slot, task)`, keeping every other line untouched and in
/// order. A release line ends the row; the next task starts a new one.
/// `enabled == false` returns the input unchanged (Detail view).
pub fn collapse_slot_timings(lines: &[String], enabled: bool) -> Vec<String> {
    if !enabled {
        return lines.to_vec();
    }
    let mut epochs: HashMap<u64, u64> = HashMap::new();
    let mut keys: Vec<Option<(u64, i64, u64)>> = Vec::with_capacity(lines.len());
    let mut last_of: HashMap<(u64, i64, u64), usize> = HashMap::new();
    for (i, line) in lines.iter().enumerate() {
        let Some((slot, task, message)) = slot_fields(line) else {
            keys.push(None);
            continue;
        };
        if is_progress_timing(&message) {
            let epoch = *epochs.get(&slot).unwrap_or(&0);
            let key = (slot, task, epoch);
            keys.push(Some(key));
            last_of.insert(key, i);
            continue;
        }
        if message.starts_with("stop processing") {
            *epochs.entry(slot).or_insert(0) += 1;
        }
        keys.push(None);
    }
    lines
        .iter()
        .enumerate()
        .filter_map(|(i, line)| match keys[i] {
            Some(key) => (last_of.get(&key) == Some(&i)).then(|| line.clone()),
            None => Some(line.clone()),
        })
        .collect()
}

pub fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            skip_escape(&mut chars);
        } else {
            out.push(c);
        }
    }
    out
}

/// Consume the remainder of a CSI/OSC escape sequence from the iterator.
fn skip_escape(chars: &mut std::str::Chars<'_>) {
    for n in chars {
        if n == '\u{7}' || n == '~' || n.is_ascii_alphabetic() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_real_prefix_color_and_json_without_guessing_slot_ids() {
        assert_eq!(
            slot_id("0.31.288.992 I slot print_timing: id  0 | task 0 | draft acceptance = 0.14"),
            Some(0)
        );
        assert_eq!(
            slot_id("\x1b[31mE \x1b[0mslot      release: id 12 | task -1 | stopped"),
            Some(12)
        );
        assert_eq!(
            slot_id(
                r#"{"type":"log","msg":"slot launch_slot_: id  1 | task 7 | processing task\n"}"#
            ),
            Some(1)
        );
        assert_eq!(
            slot_id("srv notice: request mentions slot release: id  1 | task 3 | message"),
            None
        );
        assert_eq!(slot_id("slot release: id  1 | task bad | invalid"), None);
        assert_eq!(slot_id("slot release: id  1 | task 3"), None);
    }

    fn prompt_line(slot: u64, task: i64, n: u64) -> String {
        format!(
            "I slot print_timing: id {slot:>2} | task {task} | prompt processing, n_tokens = {n:>6}, progress = 0.50, t = 4.00 s / 200.00 tokens per second"
        )
    }

    fn gen_line(slot: u64, task: i64, n: u64) -> String {
        format!(
            "I slot print_timing: id {slot:>2} | task {task} | n_gen = {n:>6}, tg =  20.00 t/s, tg_3s =  20.00 t/s"
        )
    }

    #[test]
    fn collapses_repeated_progress_lines_to_latest_per_slot_task() {
        let mut lines: Vec<String> = (0..200).map(|i| prompt_line(0, 7, 128 * i)).collect();
        assert_eq!(collapse_slot_timings(&lines, true).len(), 1);
        assert!(collapse_slot_timings(&lines, true)[0].contains("n_tokens =  25472"));
        assert_eq!(collapse_slot_timings(&lines, false), lines);

        // prefill -> decode in the same task keeps one live row
        lines.push(gen_line(0, 7, 100));
        lines.push(gen_line(0, 7, 107));
        let collapsed = collapse_slot_timings(&lines, true);
        assert_eq!(collapsed.len(), 1);
        assert!(collapsed[0].contains("n_gen =    107"));
    }

    #[test]
    fn release_ends_row_and_next_task_starts_new_one() {
        let lines = vec![
            prompt_line(0, 7, 100),
            "W srv operator: kept warning".into(),
            prompt_line(0, 7, 200),
            "I slot      release: id  0 | task 7 | stop processing: n_tokens = 12, truncated = 0"
                .into(),
            prompt_line(0, 8, 100),
            prompt_line(0, 8, 200),
        ];
        let collapsed = collapse_slot_timings(&lines, true);
        assert_eq!(collapsed.len(), 4);
        assert_eq!(collapsed[0], lines[1]);
        assert!(collapsed[1].contains(&format!("n_tokens = {:>6}", 200)));
        assert!(collapsed[2].contains("stop processing"));
        assert!(collapsed[3].contains("task 8"));

        // interleaved slots stay independent
        let mixed = vec![
            prompt_line(0, 7, 100),
            prompt_line(1, 9, 100),
            prompt_line(0, 7, 200),
            prompt_line(1, 9, 200),
        ];
        let collapsed = collapse_slot_timings(&mixed, true);
        assert_eq!(collapsed.len(), 2);
        assert!(collapsed[0].contains("id  0"));
        assert!(collapsed[1].contains("id  1"));
    }
}
