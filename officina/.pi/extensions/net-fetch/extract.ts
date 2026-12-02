// HTML → readable text for `webfetch` (2026-12-02).
//
// Why not return raw HTML to the model: a modern article page is 90 % markup,
// and a research sub-coder spends its whole context on tags instead of facts.
// This is deliberately NOT a parser — no tree, no DOM, no entities table — just
// the four transforms that make a page legible to a language model, each one
// pinned by a test.

const BLOCK_END =
  /<\/(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre)\s*>/gi;
const BREAK = /<br\s*\/?>/gi;
const DROP_ELEMENTS =
  /<(script|style|noscript|template|svg|iframe)\b[\s\S]*?<\/\1\s*>/gi;
const TAG = /<[^>]+>/g;

/** The handful of entities that actually appear in prose. */
const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
};

/** Decode named + numeric entities we claim to support; leave the rest alone. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/**
 * Strip a page down to text: scripts/styles removed, block ends become line
 * breaks, tags dropped, entities decoded, runs of blank lines collapsed.
 * Keeps link text (that is the citation material) and drops link targets.
 */
export function htmlToText(html: string): string {
  const source = String(html ?? "");
  const BLOCK = "\u0000"; // sentinel: a real block break, not source whitespace
  const markup = /<[a-z!/]/i.test(source);
  const text = (markup ? source.replace(DROP_ELEMENTS, " ") : source)
    .replace(BREAK, BLOCK)
    .replace(BLOCK_END, BLOCK)
    // Source whitespace is NOT line structure in markup: it is wrapped for
    // humans, so a newline between two inline tags must read as a space (a
    // heading and its paragraph are separated by the sentinel, not the
    // newline). Plain text has no tags, so its newlines are the structure and
    // the collapse is skipped — that keeps the function idempotent on text.
    .replace(markup ? /\s+/g : /[^\S\n]+/g, " ")
    .replace(TAG, "")
    .replace(new RegExp(BLOCK, "g"), "\n");
  return decodeEntities(text)
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Should the body go through `htmlToText`? */
export function isHtml(contentType: string, body: string): boolean {
  if (/text\/html|application\/xhtml\+xml/i.test(contentType)) return true;
  if (contentType) return false;
  return /^\s*(<!doctype html|<html)/i.test(body);
}
