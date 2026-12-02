# webfetch

The first-party web read tool. Until 2026-12-02 nothing in Officina registered
`webfetch`, while `deep-research`, `skill-inject` and the RESEARCH agent mode all
told models to use it — so a "research" sub-coder was a local-only agent wearing
a web-research prompt, and dispatch had to apologise for it in the child's task
(`capabilityNote`).

```
webfetch(url, max_bytes?)   →  readable text of one page
```

## What it does

- `GET` only; `http`/`https` only; no cookies, no caller-supplied headers, no
  request body. The agent gets read access, not an HTTP client.
- Redirects are followed up to 3 hops **and every hop is re-checked** — a public
  URL that 302s to `169.254.169.254` is refused, which is the usual SSRF bypass.
- 20 s timeout, 1 MB default cap (4 MB hard cap, `max_bytes` may lower it).
- HTML is converted to text: `<script>/<style>/<template>/<svg>/<iframe>` dropped,
  block ends become line breaks, tags stripped, the common entities decoded.
  Link **text** is kept (it is the citation material), link targets are not.
- Failures come back as a labelled error (`HTTP 404`, `fetch failed: …`,
  `redirect refused: …`), never as a thrown stack trace.

## What it refuses

| target | why |
|---|---|
| `file:`, `ftp:`, `data:`, anything not http(s) | not web reads |
| credentials in the URL (`https://user:pass@…`) | they would leak into logs |
| `localhost`, `127.0.0.0/8`, `::1` | the local engine and router live there |
| `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `169.254/16` | LAN + metadata |
| `198.18/15`, `198.51.100/24`, `203.0.113/24`, multicast, reserved | not the internet |
| `fe80::/10`, `fc00::/7`, IPv4-mapped private | same, in IPv6 clothing |
| `*.local`, `*.internal`, `*.home.arpa`, `metadata.google.internal` | local names |

The hostname is also **resolved** before the request and refused if any answer is
private, so a public name pointing into the LAN does not get through.

**Honest limit:** the transport resolves again when it connects, so a DNS server
that answers differently between the two lookups (DNS rebinding) is *not*
defeated. That is proportionate for an operator-run local agent — but it is a
boundary, not a guarantee.

## Where it runs

- The TUI loads it with every other extension (`-e net-fetch`).
- Sub-coders load it explicitly (`subagent/spawn.ts`), which is what makes
  `deep-research`'s research children actually able to browse.
- `OFFICINA_NO_NET=1` disables it everywhere (kill switch; the same flag
  discloses it, per the repo's Rule 15).

## Cost and etiquette

A fetch is one round trip and up to 1 MB of context per page. Research children
are told to cite full URLs; the parent should fetch the two or three pages it
actually needs rather than crawler-sweeping a site.

## Tests

`url.test.ts` (policy: every blocked range, redirect re-check, DNS answer check),
`extract.test.ts` (entities, block structure, idempotence on plain text),
`index.test.ts` (transport with an injected `fetch` — hermetic, no network):
ok/404/transport-failure, redirect into the LAN refused, redirect loop capped,
byte cap enforced and announced.
