// A deliberately tiny YAML subset for work-order front-matter (2026-12-02).
//
// Why not a dependency: Officina ships to operators who read these files by
// hand, but the machine only needs a handful of shapes. A 700-line YAML
// implementation (anchors, multi-doc, block scalars, merge keys) buys nothing
// here and adds a supply-chain surface to a control-plane file.
//
// SUPPORTED (and nothing else — anything outside it is an error, never a guess):
//   key: scalar                 scalar = "quoted", 12, true, null, [a, b], {k: v}
//   key:                        a map follows (indented `k: v` lines)
//     child: scalar
//   key:                        a list of scalars follows
//     - one
//     - two
//   key:                        a list of flat maps follows
//     - id: I1
//       statement: "…"
// Indentation is two spaces per level; tabs are rejected (they are invisible
// and silently break YAML in the wild). Comments (`#`) and blank lines are
// ignored outside quotes.

export type Scalar = string | number | boolean | null | Scalar[];
export type FrontMatterValue =
  Scalar | { [key: string]: FrontMatterValue } | FrontMatterValue[];

export interface FrontMatterResult {
  data: Record<string, FrontMatterValue>;
  /** The document after the closing `---` (empty string when there is none). */
  body: string;
}

const INDENT = 2;

/** Strip a trailing ` # comment` that is not inside quotes. */
export function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1])))
      return line.slice(0, i);
  }
  return line;
}

/** Parse one scalar: JSON when it looks like JSON, else the raw trimmed text. */
export function parseScalar(raw: string): Scalar {
  const t = raw.trim();
  if (!t) return "";
  if (t.startsWith("[") || t.startsWith("{") || t.startsWith('"')) {
    try {
      return JSON.parse(t) as Scalar;
    } catch {
      throw new Error(`malformed JSON value: ${t}`);
    }
  }
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null" || t === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

interface Line {
  indent: number;
  text: string;
}

function splitLines(block: string): Line[] {
  const out: Line[] = [];
  for (const [i, raw] of block.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    if (/^\s*-?\s*$/.test(raw)) continue;
    const tabAt = raw.search(/\t/);
    if (tabAt >= 0)
      throw new Error(`line ${i + 1}: tabs are not allowed (use 2 spaces)`);
    const noComment = stripComment(raw);
    if (!noComment.trim()) continue;
    const indent = noComment.length - noComment.trimStart().length;
    if (indent % INDENT !== 0)
      throw new Error(
        `line ${i + 1}: indentation must be a multiple of ${INDENT}`,
      );
    out.push({ indent, text: noComment.trim() });
  }
  return out;
}

/** Split `key: value` — the key may not contain a colon. */
function splitKey(text: string): { key: string; rest: string } | null {
  const m = /^([A-Za-z0-9_.-]+):(.*)$/.exec(text);
  if (!m) return null;
  return { key: m[1], rest: m[2].trim() };
}

function isListItem(text: string): boolean {
  return text === "-" || text.startsWith("- ");
}

/**
 * Parse a block of dedented lines into a value. Recursive descent over
 * indentation: a block is either a map (key: …) or a list (- …), never both.
 */
function parseBlock(
  lines: Line[],
  start: number,
  indent: number,
): { value: FrontMatterValue; next: number } {
  const first = lines[start];
  if (!first) return { value: {}, next: start };
  if (isListItem(first.text)) return parseList(lines, start, indent);

  const map: Record<string, FrontMatterValue> = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent < indent) break;
    if (line.indent > indent)
      throw new Error(`unexpected indentation at "${line.text}"`);
    if (isListItem(line.text))
      throw new Error(`list item inside a map: "${line.text}"`);
    const kv = splitKey(line.text);
    if (!kv) throw new Error(`expected "key: value" — got "${line.text}"`);
    if (kv.rest) {
      map[kv.key] = parseScalar(kv.rest);
      i += 1;
      continue;
    }
    // Nested block: map or list, one level deeper.
    const child = lines[i + 1];
    if (!child || child.indent <= indent) {
      map[kv.key] = null;
      i += 1;
      continue;
    }
    const parsed = parseBlock(lines, i + 1, child.indent);
    map[kv.key] = parsed.value;
    i = parsed.next;
  }
  return { value: map, next: i };
}

function parseList(
  lines: Line[],
  start: number,
  indent: number,
): { value: FrontMatterValue; next: number } {
  const out: FrontMatterValue[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent < indent) break;
    if (line.indent > indent)
      throw new Error(`unexpected indentation at "${line.text}"`);
    if (!isListItem(line.text)) break;
    const item = line.text === "-" ? "" : line.text.slice(2).trim();
    if (item) {
      const kv = splitKey(item);
      if (!kv) {
        out.push(parseScalar(item));
        i += 1;
        continue;
      }
      // Flat map item: the first pair is inline, the rest are indented under it.
      const obj: Record<string, FrontMatterValue> = {};
      if (kv.rest) obj[kv.key] = parseScalar(kv.rest);
      i += 1;
      while (i < lines.length && lines[i].indent > indent) {
        const sub = lines[i];
        const subKv = splitKey(sub.text);
        if (!subKv)
          throw new Error(
            `expected "key: value" in list item — got "${sub.text}"`,
          );
        obj[subKv.key] = subKv.rest ? parseScalar(subKv.rest) : null;
        i += 1;
      }
      out.push(obj);
      continue;
    }
    // "- " alone: a nested block follows.
    const child = lines[i + 1];
    if (!child || child.indent <= indent) throw new Error("empty list item");
    const parsed = parseBlock(lines, i + 1, child.indent);
    out.push(parsed.value);
    i = parsed.next;
  }
  return { value: out, next: i };
}

/**
 * Parse a markdown document whose first line is `---` and whose front-matter
 * ends at the next `---`. Returns the data and the remaining body.
 */
export function parseFrontMatter(text: string): FrontMatterResult {
  const lines = String(text ?? "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    throw new Error("front-matter must start on line 1 with ---");
  }
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) throw new Error("front-matter is not closed with ---");
  const block = lines.slice(1, end).join("\n");
  const body = lines
    .slice(end + 1)
    .join("\n")
    .trim();
  const parsed = parseBlock(splitLines(block), 0, 0);
  if (Array.isArray(parsed.value))
    throw new Error("front-matter must be a mapping, not a list");
  return { data: parsed.value as Record<string, FrontMatterValue>, body };
}

/** Render a scalar the way `parseScalar` reads it back. */
export function formatScalar(value: Scalar): string {
  if (value === null) return "null";
  if (typeof value === "string") {
    if (
      /^[A-Za-z0-9_./ -*+()<>:]+$/.test(value) &&
      !/^\d+(\.\d+)?$/.test(value) &&
      value.trim() === value
    ) {
      return value;
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return JSON.stringify(value);
  return String(value);
}
