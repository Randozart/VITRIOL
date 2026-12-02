// URL policy for the first-party `webfetch` tool (2026-12-02).
//
// WHY a policy at all: the tool exists so research sub-coders can read the web
// (deep-research has advertised webfetch since 2026-11-19 while no such tool
// existed). An agent that can fetch arbitrary URLs can also fetch the local
// engine (:8279), Caduceus (:20129), the LAN router, or a cloud metadata
// endpoint — the classic SSRF ladder. So: http(s) only, no credentials, no
// private/loopback/link-local addresses, and every REDIRECT hop is re-checked
// (a public URL that 302s to 169.254.169.254 is the usual bypass).
//
// HONEST LIMIT: the hostname is resolved and every address checked, but the
// transport resolves again when it connects, so a DNS server that answers
// differently between the two lookups (DNS rebinding) is not defeated here.
// That is proportionate for an operator-run local agent; it is stated in
// officina/docs/webfetch.md rather than implied away.

import { lookup } from "node:dns/promises";

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** Reserved/private IPv4 ranges (CIDR starts + prefix lengths). */
const V4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const RESERVED_NAMES = [
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "metadata.google.internal",
];

function v4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = (n << 8) | v;
  }
  return n >>> 0;
}

function v4Blocked(ip: string): string | null {
  const value = v4ToInt(ip);
  if (value === null) return null;
  for (const [base, bits] of V4_BLOCKED) {
    const baseInt = v4ToInt(base);
    if (baseInt === null) continue;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((value & mask) === (baseInt & mask)) return `${base}/${bits}`;
  }
  return null;
}

/** IPv6 literals: loopback, unspecified, ULA, link-local, and v4-mapped. */
function v6Blocked(ip: string): string | null {
  const t = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (t === "::" || t === "::1") return "IPv6 loopback/unspecified";
  if (/^f[cd][0-9a-f]{2}:/.test(t)) return "IPv6 ULA (fc00::/7)";
  if (/^fe[89ab][0-9a-f]:/.test(t)) return "IPv6 link-local (fe80::/10)";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(t);
  if (mapped) {
    const inner = v4Blocked(mapped[1]);
    return inner ? `IPv4-mapped ${inner}` : null;
  }
  return null;
}

/** Is this literal/hostname obviously off-limits? (no DNS involved) */
export function blockedHost(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return "empty host";
  if (RESERVED_NAMES.includes(host)) return `reserved name "${host}"`;
  if (/\.(localhost|local|internal|home\.arpa)$/.test(host))
    return `reserved suffix "${host}"`;
  if (host.startsWith("[")) return v6Blocked(host);
  const literalV6 = host.includes(":") ? v6Blocked(host) : null;
  if (literalV6) return literalV6;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const v4 = v4Blocked(host);
    return v4 ? `private/reserved IPv4 ${v4}` : null;
  }
  return null;
}

/** A whole `http(s)://` URL an agent may fetch, or the reason it may not. */
export function checkUrl(raw: string): UrlCheck {
  const text = String(raw ?? "").trim();
  if (!text) return { ok: false, reason: "empty URL" };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: `not a URL: ${text.slice(0, 120)}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `only http/https (got ${url.protocol})` };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "credentials in the URL are refused" };
  }
  const literal = blockedHost(url.hostname);
  if (literal)
    return { ok: false, reason: `${literal} is not reachable from webfetch` };
  return { ok: true, url };
}

/**
 * Resolve the hostname and refuse if ANY answer is private. Catches the
 * common misconfiguration (a public name pointing into the LAN) before the
 * request is made; see the DNS-rebinding note above for what it cannot catch.
 */
export async function checkResolved(
  url: URL,
  resolve: (host: string) => Promise<string[]> = defaultResolve,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const host = url.hostname;
  if (host.startsWith("[") || host.includes(":") || /^\d/.test(host))
    return { ok: true };
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    // Unresolvable is not a policy violation — let the fetch report it.
    return { ok: true };
  }
  for (const address of addresses) {
    const why = address.includes(":") ? v6Blocked(address) : v4Blocked(address);
    if (why) return { ok: false, reason: `${host} resolves into ${why}` };
  }
  return { ok: true };
}

async function defaultResolve(host: string): Promise<string[]> {
  const rows = await lookup(host, { all: true, verbatim: true });
  return rows.map((r) => r.address);
}
