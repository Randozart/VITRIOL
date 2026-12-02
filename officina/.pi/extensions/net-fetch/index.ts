// `webfetch` — the first-party web read tool (2026-12-02).
//
// WHY this exists: deep-research has advertised `webfetch`/`websearch`/browser
// tools since 2026-11-19 and NOTHING in this installation registered them, so a
// "research" sub-coder was a local-only agent wearing a web-research prompt
// (plan §2 D4b). The dispatch tool compensated with capabilityNote(); this tool
// removes the need for the apology.
//
// Shape: GET only, http(s) only, bounded redirects, bounded bytes, bounded time.
// No POST, no headers from the caller, no cookies — an agent gets READ access,
// not a client. Policy (SSRF, redirect re-validation) lives in url.ts, text
// extraction in extract.ts; this file is transport + tool surface.
//
// Kill switch: OFFICINA_NO_NET=1 (Rule 15 — the same flag discloses it).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { envFlag } from "../_shared/config.ts";
import { isHtml, htmlToText } from "./extract.ts";
import { checkResolved, checkUrl } from "./url.ts";

export const DEFAULT_MAX_BYTES = 1_000_000;
export const HARD_MAX_BYTES = 4_000_000;
export const MAX_REDIRECTS = 3;
export const TIMEOUT_MS = 20_000;

/** A readable, clearly-labelled user agent (no secrets, no version pinning). */
const USER_AGENT = "officina-webfetch/1 (+local agent; GET only)";

export interface WebfetchDeps {
  fetchImpl?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
}

export interface WebfetchResult {
  ok: boolean;
  /** Final URL after redirects ("" when the request never left). */
  url: string;
  status?: number;
  contentType?: string;
  bytes: number;
  truncated: boolean;
  redirects: number;
  text: string;
  error?: string;
}

function clampBytes(requested?: number): number {
  if (!requested || !Number.isFinite(requested) || requested <= 0)
    return DEFAULT_MAX_BYTES;
  return Math.min(Math.trunc(requested), HARD_MAX_BYTES);
}

/** Read at most `max` bytes, so a huge or endless body cannot blow the context. */
async function readCapped(
  response: Response,
  max: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const declared = Number(response.headers.get("content-length") ?? "");
  const body = response.body;
  if (!body) {
    const all = new Uint8Array(await response.arrayBuffer());
    return { bytes: all.slice(0, max), truncated: all.length > max };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = Number.isFinite(declared) && declared > max;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (total + value.length >= max) {
      chunks.push(value.slice(0, max - total));
      total = max;
      truncated = true;
      try {
        await reader.cancel();
      } catch {
        /* already closed */
      }
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return { bytes: out, truncated };
}

function decode(bytes: Uint8Array, contentType: string): string {
  const charset = /charset=([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase();
  const label =
    charset && charset !== "utf-8" && charset !== "utf8" ? charset : "utf-8";
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

/**
 * Fetch one URL under policy. Returns a result object — never throws, so the
 * tool can render an honest failure (a thrown error reaches the model as a
 * stack trace, which is noise).
 */
export async function runWebfetch(
  rawUrl: string,
  options: { maxBytes?: number } = {},
  deps: WebfetchDeps = {},
): Promise<WebfetchResult> {
  const max = clampBytes(options.maxBytes);
  const fetchImpl = deps.fetchImpl ?? fetch;
  let target = checkUrl(rawUrl);
  if (!target.ok) {
    return {
      ok: false,
      url: String(rawUrl ?? ""),
      bytes: 0,
      truncated: false,
      redirects: 0,
      text: "",
      error: target.reason,
    };
  }

  let redirects = 0;
  for (;;) {
    const policy = await checkResolved(target.url, deps.resolve);
    if (!policy.ok) {
      return {
        ok: false,
        url: target.url.toString(),
        bytes: 0,
        truncated: false,
        redirects,
        text: "",
        error: policy.reason,
      };
    }
    const response = await request(fetchImpl, target.url);
    if (typeof response === "string") {
      return {
        ok: false,
        url: target.url.toString(),
        bytes: 0,
        truncated: false,
        redirects,
        text: "",
        error: response,
      };
    }
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      if (redirects >= MAX_REDIRECTS) {
        return {
          ok: false,
          url: target.url.toString(),
          status: response.status,
          bytes: 0,
          truncated: false,
          redirects,
          text: "",
          error: `too many redirects (>${MAX_REDIRECTS})`,
        };
      }
      const next = checkUrl(new URL(location, target.url).toString());
      if (!next.ok) {
        return {
          ok: false,
          url: target.url.toString(),
          status: response.status,
          bytes: 0,
          truncated: false,
          redirects,
          text: "",
          error: `redirect refused: ${next.reason}`,
        };
      }
      target = next;
      redirects += 1;
      continue;
    }
    return finish(response, target.url, max, redirects, deps);
  }
}

/** One request; a transport error comes back as a message, not a throw. */
async function request(
  fetchImpl: typeof fetch,
  url: URL,
): Promise<Response | string> {
  try {
    return await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
        "user-agent": USER_AGENT,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `fetch failed: ${message}`;
  }
}

async function finish(
  response: Response,
  url: URL,
  max: number,
  redirects: number,
  deps: WebfetchDeps,
): Promise<WebfetchResult> {
  const contentType = response.headers.get("content-type") ?? "";
  void deps;
  if (!response.ok) {
    return {
      ok: false,
      url: url.toString(),
      status: response.status,
      contentType,
      bytes: 0,
      truncated: false,
      redirects,
      text: "",
      error: `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`,
    };
  }
  const { bytes, truncated } = await readCapped(response, max);
  const decoded = decode(bytes, contentType);
  const body = isHtml(contentType, decoded) ? htmlToText(decoded) : decoded;
  const text =
    body +
    (truncated ? `\n\n[truncated at ${max} bytes — the page continues]` : "");
  return {
    ok: true,
    url: url.toString(),
    status: response.status,
    contentType,
    bytes: bytes.length,
    truncated,
    redirects,
    text,
  };
}

export default function (pi: ExtensionAPI) {
  if (envFlag("OFFICINA_NO_NET")) return;

  pi.registerTool({
    name: "webfetch",
    label: "Fetch a web page",
    description: [
      "Fetch one http(s) URL and return its readable text (HTML is converted to text,",
      "scripts/styles removed). GET only, no cookies, no custom headers, 20 s timeout,",
      "1 MB default cap (max_bytes up to 4 MB), at most 3 redirects.",
      "Private/loopback/link-local hosts are refused, including via redirects —",
      "if you need an API on this machine, say so instead of guessing.",
    ].join(" "),
    parameters: Type.Object({
      url: Type.String({ description: "Absolute http(s) URL" }),
      max_bytes: Type.Optional(
        Type.Number({
          description: `Body cap in bytes (default 1000000, max 4000000)`,
        }),
      ),
    }),
    async execute(
      _id,
      params,
    ): Promise<{
      content: Array<{ type: "text"; text: string }>;
      details: {
        url: string;
        status?: number;
        contentType?: string;
        bytes?: number;
        truncated?: boolean;
        redirects?: number;
        error?: string;
      };
      isError?: boolean;
    }> {
      const result = await runWebfetch(params.url, {
        maxBytes: params.max_bytes,
      });
      if (!result.ok) {
        return {
          content: [
            {
              type: "text" as const,
              text: `webfetch ${params.url} failed: ${result.error}`,
            },
          ],
          details: {
            url: result.url,
            status: result.status,
            error: result.error,
          },
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `# ${result.url}\n(status ${result.status}, ${result.contentType || "unknown type"}, ${result.bytes} bytes${result.truncated ? ", truncated" : ""})\n\n${result.text}`,
          },
        ],
        details: {
          url: result.url,
          status: result.status,
          contentType: result.contentType,
          bytes: result.bytes,
          truncated: result.truncated,
          redirects: result.redirects,
        },
      };
    },
  });
}
