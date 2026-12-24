# VITRIOL AGENTS history

Moved verbatim out of `AGENTS.md` on 2026-12-24 (commit before the split:
`3feb0b9`). These are historical ship notices, anchored summaries and
superseded configurations; the operating contract is `AGENTS.md`.

---

## webfetch: the web tool that was only advertised — 2026-12-02 13:05

`deep-research`, `skill-inject` and the RESEARCH mode all told models to use
`webfetch`/`websearch`/browser tools; nothing registered them, and research
children deliberately exclude `bash`, so a "research" sub-coder was local-only.
Now `officina/.pi/extensions/net-fetch/` ships a first-party `webfetch`: GET
only, http(s) only, max 3 redirects **each re-validated**, 20 s, 1 MB default
cap (4 MB hard), HTML→text with scripts/styles dropped, and an SSRF policy that
refuses loopback/RFC1918/link-local/ULA/metadata hosts plus public names that
RESOLVE into the LAN (DNS-rebinding is stated as the remaining limit).
Children load it via `subagent/spawn.ts`; `OFFICINA_NO_NET=1` is the kill
switch. Proved end to end: a sub-coder fetched example.com and reported its h1
and a real sentence with the URL. [Doc](officina/docs/webfetch.md).

## Fire strip: one height contract — 2026-12-02 12:10

The small flame painted a solid low band on the row above the rule. The strip
height had TWO owners (`fire::rows_for` 2..=6 and the layout's `fire_rows - 1`)
and `render` normalised against whatever height it was handed, so at one body
row the "reach the rule" clamp equalled the row's own fraction and lit every
column. Now `rows_for` counts the ignition row (`floor(1+(level-0.25)*7)`,
clamp 1..6, 0 below MIN_LEVEL), `body_rows_for()` is the only way to ask for
body rows, and `render` draws exactly `area.height`. Thresholds are uneven on
purpose: a body row is only added once the flame can reach its fraction (first
one needs level ≥ 0.334). The tint mask mirrors the field (noise max × 1.3 +
the same floor). Operator spec implemented: low fire = the rule alone, mixed
with empty spaces; then the blaze. Geometry tests live in
`tui/src/fire_geometry_tests.rs`; debug capture via
`cargo test --bin officina capture_strip -- --ignored --nocapture`.
[Plan](.opencode/plans/2026-12-02-1200-fire-height-contract-plan.md) ·
[Research](.opencode/plans/2026-12-02-1130-small-flame-flat-band-research.md).

## PERPETUAL mode + dispatch repair — 2026-12-02 09:20

New agent mode PERPETUAL (⟳): a work-order run that continues until the
operator stops it. `.officina/work-orders/<id>.md` front-matter is the contract
(scope, forbidden commands, guardrails with pinned tests, done criteria,
budget); the extension enforces scope at `tool_call`, records every
worktree-changing lap in an append-only `.decisions.jsonl`, and offers a
path-scoped rollback when the operator contradicts a decision (never automatic;
refused when the paths changed since the snapshot). Commands: `/eternal new
<objective>` (intake → draft → confirm → run), `/eternal <path|id>`, `/eternal
off`, `/wo`. Also fixed: dispatch sub-coders received an unresolvable virtual
model id (401 swallowed as an empty "success") — `subagent/model.ts` resolves
the engine model instead; PIPELINE's confirm gate is now enforced (its rules
module had no consumer); mode directives are deduped and re-injected after
compaction. [Doc](officina/docs/perpetual.md) ·
[Plan and deviations](.opencode/plans/2026-12-02-0900-perpetual-mode-plan.md).

## New-agent handoff — 2026-11-28 12:36

[Latest handoff](.opencode/plans/2026-11-28-123604-new-agent-handoff.md) records
the completed Rust port, historical verification limits, current warm-slot
cautions and a separate preserved untracked gateway proposal. Read it before
resuming old experiments or using their saved checkpoints.

## Inkling 2 200K upstream launcher — 2026-11-28 12:58

`vitriol config load inkling2-mini-200k-upstream` selects the Inkling 2
Mini profile served by upstream build b12774 on both 3060s: 212,992-token
window, 1,3 layer split, ub16, Q4_0 K/V KV, alias Lapis Occultus. The
launcher is additive; Kintsugi profiles are unchanged. Autosave follows
`~/.vitriol/checkpoints-inkling`. A load-and-short-reply check is still
required on the host; the 212,992 bracket is historical measurement, not
fresh verification.
`vitriol inkling` (alias `ink`) and `vitriol kintsugi` (alias `kt`) switch
profiles and restart; unique prefixes also resolve. `--no-restart` stages
only. The Inkling launch is pinned as the blessed operating point.
[Plan](.opencode/plans/2026-11-28-125558-inkling2-upstream-200k-launcher.md).

## Model-assisted Rust policy port — 2026-11-27 13:14

Kintsugi wrote five Caduceus policy helpers through the installed Officina TUI.
Reviewed code now lives in `vitriol-core::caduceus`; the live JS router and RPC
contract are unchanged. Independent JS vectors, all 36 Cargo tests, clippy and
the 30-test JS suite pass after recorded model repairs. The session reached
24,840 filled tokens at 35.02 tok/s median across 20 local model requests.
The original 1,512-token slot was restored on the unchanged engine PID.
[API and compatibility](vitriol-core/README.md#caduceus-policy) ·
[Trial and evidence](.opencode/plans/2026-11-27-125306-model-assisted-rust-caduceus-port.md).

## Latency and checkpoint I/O — 2026-11-27 12:27

Dashboard shows native since-boot TTFT means when supported and PID/port-scoped
checkpoint operation bytes/time. Autosave alone was reloaded and skipped restore;
the engine stayed PID 816552. Reference TTFT is measured by the new streaming
benchmark. Sixteen isolated small-model pairs had a +0.892% upper overhead bound;
display noise and model/depth differences prevent a Kintsugi-wide claim. Release
fixtures, 72 Rust tests and seven Python tests pass. Autosave retains 20 existing
lint findings. GPU DMA-only timing and 200K reconciliation remain open.
[Metric definitions and benchmark](docs/inference-telemetry.md) ·
[Plan](.opencode/plans/2026-11-27-092725-inference-dashboard-telemetry.md).

## Completed request telemetry — 2026-11-27 10:45

Dashboard retains the latest observed task's prefill/decode durations,
sampled cached tokens and draft acceptance after release. Records are
slot/task/PID scoped and cleared across log gaps or rotation. Sidecar
restore timing requires a matching baseline engine PID. Unknown cache,
first-token and transfer timings remain explicit. The installed release
passed 69 tests and Vitriolum/Aether terminal fixtures. Production stayed
on the same PID. Throughput overhead remains unmeasured.
[Plan](.opencode/plans/2026-11-27-092725-inference-dashboard-telemetry.md).

## Dashboard prefill telemetry — 2026-11-27

Active slot rows expose processed and exact cached prompt counts. Idle
and unsupported counters stay unavailable. Last-decode parsing accepts
timestamped reference slot logs. The release passed Vitriolum 125-column
and Aether 100-column fixture checks and 62 tests.
[Plan](.opencode/plans/2026-11-27-092725-inference-dashboard-telemetry.md).

## Inference research plans — 2026-11-27 09:27

Five planned experiments cover dashboard telemetry, cache continuity,
full-attention KV streaming, adaptive speculation and selective historical
KV. Start with telemetry definitions, then cache continuity and streaming.
Each plan records invariants, baseline, acceptance criteria and rollback.
[Telemetry](.opencode/plans/2026-11-27-092725-inference-dashboard-telemetry.md) ·
[Cache](.opencode/plans/2026-11-27-092725-cache-continuity.md) ·
[Streaming](.opencode/plans/2026-11-27-092725-streamed-kv-attention.md) ·
[Speculation](.opencode/plans/2026-11-27-092725-adaptive-speculation.md) ·
[Selective KV](.opencode/plans/2026-11-27-092725-selective-historical-kv.md).

## Kintsugi 224K daily driver — 2026-11-27 08:27 (superseded 2026-12-23)

The selected `kintsugi-reference-gpu1` profile served Lapis on GPU1 with 229,376
tokens, MTP and separate autosave state. Superseded by the in-tree Inkling 2 Mini
profile (see below). Production Lapis routed a request locally and new Officina
sessions defaulted to it; the 65K DFlash2 profile is `kintsugi-gpu1`.
[Plan](.opencode/plans/2026-11-27-081932-kintsugi-224k-daily-driver.md).

## Inkling 2 Mini daily driver — 2026-12-23 19:30

The selected `kintsugi-inkling2-mini` profile serves Lapis on GPU1 with 204,800
tokens, q4_0 KV, `vram_cells=131072`, `ubatch=256`, host 204,800-token tiered KV
and in-tree `engine/build/bin/vitriol-server`. Prefill ≈545 tok/s (fresh
1676-token prompt), decode ≈33-39 t/s. Production is live on GPU1 (MainPID
1416586); autosave follows with `/scratch/kvtier-inkling2`. New Officina sessions
still default to `officina/lapis` (unchanged) — no alias changes. Profile is a
user profile (not bundled); rollback copy:
`~/.vitriol/config.bak-pre-band256-20261223`. Profile meta and blessed fingerprint
re-pinned to the in-tree operating point.
[Verification](.opencode/plans/2026-12-23-1823-inkling2-perf-parity-verification.md) ·
[Research](.opencode/plans/2026-12-23-1924-default-vitriol-profile-research.md).

## Inkling context ceiling — 2026-11-26 22:53

The stock b12774 IQ4_NL setup opened 229,376 tokens with GPU Q4_0 KV
and 401,408 with host Q4_0 KV. Both larger arms passed 4K recall and
then crossed the GPU reserve. The 212,992 GPU profile completed 65,605
filled-token recall at 12.35 tok/s and reused 65,601 tokens on the follow-up.
[Plan](.opencode/plans/2026-11-26-223028-inkling-context-ceiling-z440.md).

## Inkling upstream setup — 2026-11-26 22:07

Official llama.cpp b12774 ran the existing IQ4_NL at 32K on both 3060s
with a 1:3 layer split. Native tool calls and post-tool replies worked.
Inkling edited the Rust prototype in Officina and passed all 11 tests
on the first compile. The harness rejected two undeclared shell calls.
It recalled the exact marker at 24,055 filled tokens. Production was
untouched and the test endpoint was stopped.
[Plan](.opencode/plans/2026-11-26-215926-inkling-officina-parser-qualification.md).

## Officina Rust port comparison — 2026-11-26 21:53

The installed Officina TUI drove Kintsugi and Inkling on a scratch port of
Caduceus lane ordering and retry policy. Kintsugi repaired a compiler
error in a second turn and passed 11 Rust tests. Inkling returned native
tool syntax as text. Its assisted code-only result passed the same tests.
[Plan](.opencode/plans/2026-11-26-214613-officina-rust-port-model-comparison.md).

## Kintsugi 200K Rust coding session — 2026-11-26 21:23

The reference engine made a structured tool call above 200K, wrote a Rust
Lapis routing prototype, and revised it after a failing protected-local
test. The complete revision passed seven cases and ran at 39.64 tok/s
with 203,288 prompt tokens. Restart restored 203,976 tokens and the next
turn evaluated 64 new tokens. The crate is a separate scratch artifact.
[Plan](.opencode/plans/2026-11-26-210332-kintsugi-rust-control-plane-session.md).

## Kintsugi 224K GPU1 qualification — 2026-11-26 20:59

The reference MTP build on GPU1 recalled the marker at 202,000 filled
tokens and decoded a 256-token Rust sample at 20.66 tok/s. A warm edit
reused 201,562 tokens and decoded at 20.45 tok/s. Both generated functions
passed independent Rust tests. Dual-GPU DFlash2 failed to become ready at
this window. The 65,536-token production profile remains selected, with
its system services still stopped.
[Plan](.opencode/plans/2026-11-26-192713-kintsugi-200k-daily.md).

## Lapis local admission — 2026-11-26 19:20

New Lapis turns use a freshly idle local slot when the estimated context
fits. The router records the actual slot window and fallback reason in
`/route-why`. The live 65,536-token Kintsugi slot served a short Pi RPC
smoke. [Plan](.opencode/plans/2026-11-26-191539-lapis-local-first.md).

## GPU0 decision serving and Kintsugi slots — 2026-11-26 17:47

The local 0.5B decision endpoint runs on GPU0. The 0.5B and 1B candidates
scored 2/8 and 4/8 on synthetic routing cases, so live Caduceus stays
deterministic. Router reports distinguish proposed, reordered and served
lanes. Two no-draft Kintsugi slots on GPU0 decoded 128 tokens each at 13.05
tok/s per slot. The all-GPU DFlash2 variant failed draft allocation.
[Plan and experiment notes](.opencode/plans/2026-11-26-173848-gpu0-decision-kintsugi-slots.md).

## README theme screenshots — 2026-11-26 16:39

The README shows the VITRIOL dashboard in Aethership, the Caduceus pane
in Vitriolum, and Officina in Monokai and Aethership. The release binaries
rendered fixture telemetry and a demo workspace. Officina's images also
resolve from its standalone README source.
[Plan](.opencode/plans/2026-11-26-163533-readme-theme-screenshots.md).

The README now leads with the normal Vitriolum dashboard from a fresh
release launch. [Plan](.opencode/plans/2026-11-26-164642-readme-default-vitriolum.md).

## Caduceus catalog — 2026-11-26 16:03

The Dashboard pane merges the shared Caduceus catalog with live router
status. `/` searches model IDs and `r` runs the canonical catalog sync.
The release displayed all 416 cached IDs and found a model beyond the
initial viewport. [Plan](.opencode/plans/2026-11-26-155827-caduceus-full-catalog.md).

## Caduceus dashboard — 2026-11-26 15:49

`vitriol tui` shows the last Caduceus router request and cooldowns on Dashboard.
Open with `c`, select a route, use `l` for its router events or `u` to unpark.
Officina shows model-specific routing failures inline. Both release frontends
passed terminal fixtures, and the reloaded loopback router serves the new
health response. [Plan](.opencode/plans/2026-11-26-153957-caduceus-dashboard.md).

## Officina model discovery — 2026-11-26 15:09

`/models` and `/providers` use the live Pi catalog and local recent IDs.
Named Caduceus choices use the direct gateway, and Auto-route keeps the
advertised model ID fixed across eligible providers. Pi RPC fixture passed.
[Plan](.opencode/plans/2026-11-26-145644-officina-model-catalog.md).

## Slot log viewer — 2026-11-26 13:47

Dashboard can open the same log viewer as the Logs tab. Slots indexes
engine-tagged output and Events retains polling-derived transitions.
The release passed narrow and wide Aether terminal checks.
[Plan](.opencode/plans/2026-11-26-134128-tui-slot-log-sidebar.md).

## Operations TUI — 2026-11-26 13:30

`vitriol tui` now has Dashboard and Logs. Service actions go through the
system-scope CLI and the profile picker saves through config load. Live
model, GPU placement, and slot fill come from server and process telemetry.
Aether terminal captures verified dark gauge surfaces.
[Plan and evidence](.opencode/plans/2026-11-26-131628-vitriol-tui-two-tabs.md).

## Selectable Kintsugi daily driver — 2026-11-26 12:40

`kintsugi-gpu1` loads through `vitriol config` and uses the existing
systemd entry point. The local config selects it and preserves a rollback
profile. The detached profile passed GPU1 chat and isolated autosave.
Systemd denied the production restart without administrator authentication.
[Plan and evidence](.opencode/plans/2026-11-26-123509-selectable-kintsugi-gpu1.md).

## Provenance inventory — 2026-11-26 11:32

The README credits the main upstreams and links to the technique inventory.
The registry records Kintsugi and EXL3 reuse and the verified Pi example
origin. The little-coder intermediary attribution remains open.
[Plan](.opencode/plans/2026-11-26-112738-provenance-inventory.md).

## README cleanup — 2026-11-26 11:25

The author confirmed the opening and “Why VITRIOL?” as their own wording.
The README keeps that text verbatim and links to the detailed docs. The CUDA
example passed a launcher dry run. [Plan](.opencode/plans/2026-11-26-112416-readme-cleanup.md).

## Kintsugi system launch — 2026-11-26 11:08

GPU1 daily-driver overrides are prepared for `vitriol-server.service` and
its autosave sidecar, with isolated state under `/var/lib/vitriol-kintsugi`.
The launcher passed GPU1 placement, chat, metrics and slot save/restore
on a temporary port. Administrator authentication controls activation.
[Install, verification and rollback](.opencode/plans/2026-11-26-110624-kintsugi-gpu1-daily-driver.md).

## Z440 Kintsugi and Inkling experiments — 2026-11-26 11:02

Fixed n7 led the local Kintsugi coding sweep at 39.45 tok/s median. Private
full draft-cache retention recovered a 33112-token checkpoint follow-up from
8.99 to 31.28 tok/s at a 332 MiB checkpoint. Separate GPU0 drafting worked with
a local projection and trailed the single-card control. GPU0 served a separate
small model alongside Kintsugi. Current Inkling IQ4_NL runs on both cards with
split 1,3, ctx 32768 and ubatch 32, including 2335 filled-token recall.
[Experiments and Inkling launch command](.opencode/plans/2026-11-26-104921-z440-kintsugi-inkling-experiments.md).

## Kintsugi readiness update — 2026-11-26 10:33

Run Kintsugi on the quiet RTX 3060 with `scripts/serve-kintsugi.sh`. The 65536-token
window uses DFlash2 n7, resident recurrent state, a 32768-cell GPU KV tier and
full draft cache retention. Measured 68.5 tok/s repeat, 42.3 code and 46.1 after a
fresh 33116-token prefill. A suffix-replacing follow-up restored a checkpoint
and fell back to 9.0 tok/s with target prefix reuse. Replay stays gated off after
a post-rejection checkpoint save hit a bounds failure. [Plan and placement evidence](.opencode/plans/2026-11-26-101857-kintsugi-replay-z440.md).

## CPU buffer research update — 2026-11-19 09:26

Private no-host/none selects CPU+CPU_REPACK weights,12.43GBanonymous/Swap0 survives
warmup. All5STTtexts/WAVs exact/all5playback gates pass, but CPU browser6.83–6.86s
vsreversehost6.12s: no promotion. Native repack23.6–23.9t/s vs20.7–21.5host;
no-repack20.95 isolates kernel benefit. Currentvoice T3tokens1.309s/HiFT.583s/
flow.406s(estimator.196 within),4profilePCMexact; nextsplitT3prefill/decode, no
newtraining. Originalv9/voice/20Bcommand/pins restored, generator intentionally
restarted/newPID, thread0–15/Performance/extraction/clientACKready verified09:22.
No exactPID/cachewarmth claim or runtime/homeprofile change. Avatar owns code/
evidence; .opencode/plans/ptl-cpu-buffers-2026-11-19.md.0autoemployeehours.

## Memory research update — 2026-11-18 16:30

Private late-prime placement passes matched speech/browser gates; first audio
5.34→4.48s, majorfaults14441→1233 in one paired observation. GPU-host allocation
must be separated from file cache/RSS; anonymous resident attempt unqualified,
no physical-residency claim. Publicv9/currentvoice/20B restored within the approved
window; no runtime/profile/home-PC changes. See .opencode/plans/ptl-memory-final-
prime-2026-11-18.md; Avatar owns tested private code/evidence.0auto employeehours.

## Anchored summary — 2026-12-24 20:24

Codex on `civilis-vitriol` unblocked after two failures:
(1) engine Responses conversion (`a399233`) now accepts Codex history items —
`agent_message` → user msg, `custom_tool_call`/`custom_tool_call_output` ↔
assistant tool call / tool msg (freeform `input` wrapped `{"input":...}`),
`local_shell_call` → tool call `local_shell`, `reasoning` with null content →
summary fallback (skip if empty), unknown item types warn+skip, tool outputs
accept string/parts arrays. Operator resuming a long session had hit 400
`Cannot determine type of 'item'`.
(2) router (`836f2cc`) proxy timeout was 3 s on reads too — prompt prefill
>3 s cut SSE before `response.completed` (Codex retried 5×); connect stays
3 s, reads 600 s; session key now prefers body `prompt_cache_key` (Codex
thread id) / `client_metadata.session_id|thread_id` before prefix hash
(Codex sessions previously collided on identical instructions). Router tests
26 OK incl. slow-prefill and body-key cases. Live: all item shapes 200 via
router+Civilis; resume-shaped stream ends `response.completed`; real Codex
CLI via operator config copy ran `echo hi-ok` → `DONE` (2 requests, `pck:`
key, affinity hit).
Found & fixed: main build tree `/scratch/builds/build-ku-cu12-native` was
configured with CUDA 12.9 (no `minSmPartitionSize` → green-ctx SM cap and
W1/W1b weren't in the live libs). Reconfigured to `/opt/cuda` nvcc 13.5,
`LLAMA_USE_PREBUILT_UI=OFF`, `LLAMA_UI_GZIP=OFF`, rebuilt llama-server; both
engines restarted via TERM MainPID and map the new `libggml-cuda.so`
(28-SM HW, SM cap 0.65 active, banded path, fail-closed galalloc, pool bound).
`vitriol-autosave.service` active on 8281 (operator installed
`router-port.conf` at 19:43), gpu0 autosave active, router active. Report:
`.opencode/plans/2026-12-24-2024-codex-vitriol-resume-fix-report.md`.

## Anchored summary — 2026-12-24 19:35

4-slot front-door router shipped: `scripts/vitriol-router.py` + 24 unit/integration
tests (`scripts/test_vitriol_router.py`), docs `docs/vitriol-router.md`.
Topology: router on `127.0.0.1:8279` (user unit `vitriol-router.service`,
`~/.vitriol/router.toml`) fronts GPU1 fast engine moved to `:8281` (priority 0)
and GPU0 capped engine `:8280` (priority 1). Completion requests get
llama-server `id_slot` injected from a session key (Codex session headers or
prompt-head hash): affinity keeps the same (upstream, slot); busy pinned slot
queues at the engine (KV untouched); new sessions prefer free fast slots;
spill to GPU0 only when fast slots full and prompt ≤ 16k est. Aggregated
`/health`, `/slots` (4 global ids), `/metrics` (sums/recomputed rates),
`/props`, `/v1/models`, `/router/status`, `~/.vitriol/router.log`.
Officina admission now pool-aware: `probeAdmission().busyCount`,
resilient-default contends only when all slots busy. Civilis wired:
`CADUCEUS_VITRIOL_URL=http://127.0.0.1:8279`, quoted
`CADUCEUS_VITRIOL_MODEL=Lapis Occultus` in its user unit → catalog shows
`civilis-vitriol` ("VITRIOL · Lapis Occultus"); verified 200 via
`/civilis/v1/responses`, sessions pinned (`selected slot by id` in engine log,
affinity hits). Commits: `df06f64` (R1), `ff89392` (chunked body + `/responses`
alias + proxy diagnostics). **Operator step pending (sudo):** install
`vitriol-autosave.service.d/router-port.conf` (`VITRIOL_PORT=8281`) via
`sudo bash scripts/install-dream-units.sh` + `systemctl daemon-reload` +
`systemctl start vitriol-autosave.service` (main sidecar is stopped since the
port move). Report:
`.opencode/plans/2026-12-24-1935-vitriol-slot-router-report.md`.

## Anchored summary — 2026-12-24 18:25

4-slot VITRIOL hardening landed on `main` (`41904ea` gallocr fail-closed + pool
bound, `e3783b2` launcher pool arithmetic, `bc232e1` banded attention any cell
layout, `e5623cd` W4 hygiene; dream branch fast-forwarded). Two crashes/OMEs
root-caused from cores: (1) `ggml_gallocr_alloc_graph` SEGV when a failed
re-reserve left `galloc->buffers[0] == NULL` while placements were already
written (ignored reserve return in `ggml_backend_sched_alloc_splits`) — now
fail-closed, regression `test_sched_reserve_failure_no_segv`; (2) deep prefill
OOM (3.3 GiB CUDA reserve at 66k) because unified-pool cell index != position
disabled the banded path and fell to dense `kq_b` — fixed via `cell_start`
offset + `pos_q`/`pos_kv` inputs (`scripts/test-banded-unified.sh` passes,
live 8279 prefilled 66,004 tokens at 288 t/s).

Live: GPU1 lane 8279 `c=368640 par=2 slots=184320 kvc=65536 ckpts=8` (10,722
MiB used / 1,210 free); GPU0 lane 8280 same window `kvc=32768 smcap=0.65`
(10,818 used / 1,115 free); MemAvailable ~23.7 GiB. Both blessed 18:20.
W4: per-HOME log, StartLimit 300s/3, gpu0 units point at main, Officina
background lane → 8280 (`VITRIOL_BG_BASE_URL`). Operator step pending: sudo
`scripts/install-dream-units.sh` + daemon-reload/restarts to install the new
units/StartLimit drop-in and drop `kv-per-slot.conf` (the launcher now emits
`--kv-unified-per-slot`). Plan:
`.opencode/plans/2026-12-24-1603-4slot-hardening-plan.md`; report
`.opencode/plans/2026-12-24-1830-4slot-hardening-report.md`.

## Anchored summary — 2026-12-24 15:07

Dream engine (branch `dream-inference-engine`, worktree `/home/randozart/Desktop/Projects/VITRIOL-dreams`,
build `/scratch/builds/dream-engine`): green-context SM cap for display-safe background inference.
`VITRIOL_GPU_SM_CAP` (0 < f < 1) caps the engine's CUDA context to a fraction of the device's SMs
via `cuDevSmResourceSplitByCount` + `cuGreenCtxCreate` (driver API, CUDA 13.5). Green contexts have
no per-thread default stream, so buffer ops use an explicit green stream
(`cuGreenCtxStreamCreate`, `CU_STREAM_NON_BLOCKING` is mandatory) and the green switch happens at
the top of `ggml_backend_cuda_init`, before per-device context/stream construction. Any creation
failure logs a WARN and falls back to the full device — never hard-fail.
Launcher key `[server] sm_cap`, fingerprint token `smcap=` (emitted only when ≠ 1.0), default
`1.0` = behaviour identical to before. Evidence: Kintsugi-Inkling-2-Mini on the display-owning
GPU0 at cap 0.65: model load OK, `/health` ok, engine-side 33.26 t/s decode (256 tokens,
283 graphs reused), e2e bench 8.34 t/s vs 11.11 t/s uncapped on the same card,
kwin (compositor) unaffected, no aborts.

## Anchored summary — 2026-12-22 13:19

Officina Caduceus records optional gateway rate-limit counters separately
from retry times. Preserve lease checks and unknown balances. See
[dispatch guidance](officina/skills/tools/dispatch.md) and the
[quota plan](.opencode/plans/2026-12-22-131703-dispatch-limit-evidence.md).

## Anchored summary — 2026-12-22 12:26

Cleared all 167 open Dependabot alerts (93 npm, 69 pip, 5 rust) without
dismissal or suppression: Rust lockfiles (rustls 0.23.46, cookie 0.18.3),
Officina Pi 1.11.0 (semver 7.8.6 override; npm audit 0), engine Python pins
(transformers 5.25.0, torch 2.13.0, pytest 9.0.3, urllib3 2.8.1, certifi
2026.10.18, idna 3.15), and engine UI on SvelteKit 3.6.0 / Vite 8.4.5 /
Storybook 10.6.11 (build, typecheck, 674 unit + 117 headless client tests,
npm audit 0). Local mapping confirms 167/167 resolved. Commits `c68dbaf`,
`da74f13`, `f2cbbdb`, `1f9060c`, `f244740`; not pushed.
[Plan and evidence](.opencode/plans/2026-12-22-105257-dependabot-remediation.md).

## Anchored summary — 2026-12-22 10:14

Live Caduceus dispatch is enabled with a dedicated restricted OmniRoute key and
ten approved routes. The registered Codex MCP adapter reports ten routes and
served a public brief through `agnes/agnes-3.0-flash`; a fresh MCP client saw
the persisted `served` observation, and an unlisted model received HTTP 403.
[Implementation plan](.opencode/plans/2026-12-22-094805-implement-caduceus-dispatch.md).

## Anchored summary — 2026-12-22 09:55

Officina dispatch accepts bounded cloud briefs through the Caduceus broker.
The same route inventory and brief tool are available to Civilis/Codex through
stdio MCP. A dedicated restricted gateway key and model allowlist enable
cloud use. [Implementation plan](.opencode/plans/2026-12-22-094805-implement-caduceus-dispatch.md).

## Anchored summary — 2026-12-22 09:44

Investigated Caduceus as the default broker for Officina dispatch. Proposed
route status and bounded dispatch over local stdio MCP for Civilis/Codex.
Codex custom agents inherit the parent provider. A native Civilis alias
depends on Responses tool-loop compatibility and stable child routing.
76 baseline router, catalog and child tests passed. Live qualification
remains open. [Research and rollout plan](.opencode/plans/2026-12-22-094413-caduceus-dispatch-civilis.md).

## Anchored summary — 2026-12-19 19:30

Step 2a GPU seam PARKED: the Briev thread gate is too conservative — it flags any pair of workers where one writes to a global and the other writes to a different global. The GPU dispatch (FFI calls to a4q.*) writes to opaque pointers that the thread gate can't prove disjoint from the rbd* writes. Issue #326 filed on Randozart/briev-lang. A4Q changes reverted; Rubedo (formerly briev-infer) at 4f247ce (Step 2b complete). Plan: .opencode/plans/2026-12-19-1930-step2a-gpu-seam-concurrency.md.

## Anchored summary — 2026-11-18 14:32

Optional generic client-prefix primer qualified against the current PTL20B and
private full-avatar playback. Native cache loss/reprime/resend/history/cancel and
fresh-generator restart pass; candidate server3/3 and both browser delivery gates
pass,40msmaxdrift/0skips. Three exported replies/WAVs exactly match controls.
No warm-browser speedup; memory pressure/residency remains a latency limit. Exact
livev9/original20B restored; no home-PC/default-profile change. Invariants and
configuration in .opencode/plans/client-prefix-primer-2026-11-18.md, CLI usage in
docs/client-prefix-primer.md. Nine primer tests/type/lint, cache-store15/native
ownership checks pass. Owned-cache atime fix carried, original dirty vendor
license preserved. Opt-in code integrated with current upstream main; no new
Officina work or binary install. Intel/WBSO evidence in Avatar research,0auto hours.

---

## Qwen3.8-27B Dual-GPU Config — HISTORICAL (previous GPU pair: RTX 3060 + GTX 1070 Ti)

> **Re-certify before loading any placement below on the current box.** The split values
> (`ts 27,21`, `24,12`, `27,9`), the "Lares must be stopped" precondition and the "n=4
> loads, dev1 440 MiB" note all describe the old **asymmetric** pair (12 GB + 8 GB). On
> 2×3060 the split is symmetric or absent, and `PHB` makes pooling pointless. What remains
> valid in this section is the **model** (BuffedMod IQ3_S + Q6_K `output.weight`), the MTP
> acceptance A/B, and the KV arithmetic — **not the placement**. See §"Host hardware".

**LIVE CONFIG (single-session, blessed 2026-09-28, ts 27,21)**:
`~/.vitriol/config` runs the 2026-09-28 single-session retarget — model
`~/Models/Qwen3.8-27B-GSQ-RCO-BuffedMod-IQ3_S_XL-mtp-Q6K.gguf` (tooltd; ISTA
RCO IQ3_S + `output.weight` Q4_K->Q6_K: -27.2% PPL-error, -17.5% median KLD),
**c 262144 (native)**, `parallel=1`, MTP `draft_n_max=3`, q4_0/q4_0 KV, sparse
probe, f16 draft KV. Report: `.opencode/plans/single-buffedmod-2026-09-28.md`.
The duo (2 slots / 393K) is SUPERSEDED/abandoned (`slot-scaling-2026-09-28.md`).
Historical ISTA `Qwen3.8-27B-GSQ-RCO-IQ3_S-mtp.gguf` (BLESSED 2026-09-22,
`gsq-rco-vendor-qual-2026-09-22.md`) stays on disk for rollback; lines below
describing MTP n=1 / ts 27,9 / 24,12 are historical.

**PRECONDITION (2026-09-28)**: native 262K + MTP n=3 only fits because
`lares-vision.service` (~1.85 GiB dev0) is **stopped and disabled** (it is
being moved off-box), which makes the asymmetric `tensor_split = 27,21` viable
and unloads dev1 (the engine lands ~3 GiB more there: MTP draft ctx + KV). If
any external GPU tenant returns, load `qwen38-buffedmod-208k` (ctx 212992,
ts 24,24) instead.

MTP `draft_n_max` note: **n=2 is the live daily driver** (A/B 2026-11-11 at
~70k filled depth: mtp2 acceptance 0.953 vs mtp3 0.735 — the 3rd draft token
is net negative on the BuffedMod-Q6K build; see
`.opencode/plans/mtp2-vs-mtp3-ab-2026-11-11.md`). Historical 2026-09-28 note:
n=3 (+17% at 42.7k vs n=1; n=2 +12%) — depth/build-sensitive, re-certify
after any model or MTP-engine change.
n=4 now also loads (ts 27,21, dev1 440 MiB) but is not faster (25.3 vs 25.7
t/s) so it is not used. The old "n_max MUST be 1" rule was Q3_K_M/Pascal-era.
**VRAM is NOT KV-bound**: KV at q4_0 is only ~19.1 KiB/token (hybrid arch, ~17
of 65 layers attend) = ~3.9 GiB at 208K; pressure is the ~11.5 GiB weights +
~2.3 GiB compute/misc + external tenants. Draft KV must stay **f16**: q4_0
draft KV breaks flash-attn for the MTP layer (pp buffers ~1.2 GiB -> load OOM).

Saved VITRIOL profiles (load with `vitriol config load <name>`):

| profile | ctx | ts | MTP | model | notes |
|---|---|---|---|---|---|
| `qwen38-buffedmod-262k-cache8-mtp2` | 262144 | 27,21 | n=2 | BuffedMod Q6K | **live daily driver** (2026-11-11 A/B); requires lares off |
| `qwen38-buffedmod-208k` | 212992 | 24,24 | n=3 | BuffedMod Q6K | fallback when external GPU tenants are resident; dev1 ~230 MiB |
| `qwen38-mtp-131k` | 49152 | 27,9 | n=1 | ISTA IQ3_S | SUPERSEDED; (26,10 on merged base), q4k/q4v |
| `qwen38-262k` | 262144 | 24,12 | off | ISTA IQ3_S | max native ctx, q4k/q4v |

Depth-filled reality (2026-08-24 certification, merged base, chunked/single-shot
prefill + 3×64 decode at depth — see `.opencode/plans/lull-phase0-report-2026-08-24.md`
Addenda 5–6):
- Q3_K_M + `tq3_0` KV, ts 26,10 ub64: **54,692 tok @ 9.21 t/s** (beats the historical
  45–61k OOM zone); 43,890 tok @ 9.47 t/s.
- UD-IQ3_S + `tq3_0` KV, ts 26,10 ub64: **96,836 tok @ 11.32 t/s**.
- IQ2_S @ 64,634 tok: 11.7–12.7 t/s.
- VRAM creep ~23 KiB/token on dev0 during long prefills is the depth wall
  (independent of KV bits; NOT fixed by GGML_CUDA_NO_VMM=1). Window ≠ usable
  depth: shallow-bench numbers do not certify filled-context operation.

Recommended working config (certified): `-ngl 99 -ts 24,12 --main-gpu 0 -ub 64
--cache-type-k tq3_0 --cache-type-v tq3_0` (TurboQuant KV = 3.5 bpw, −22% vs q4_0;
per-device overrides via `VITRIOL_KV_QUANT[_K|_V]_GPU<d>`). Add
`--spec-type mtp --spec-draft-n-max 1` for the 49k-window profile.
Master deep-context profile: `vitriol config load qwen38-master`
(IQ3_S, c131072 tq3_0, sparse+probe; export VITRIOL_KV_SCORE=probe and
VITRIOL_POOL_RESET=1 first — certified 96,836 tok @ 11.32 t/s).

Required flags (all wired into `scripts/vitriol` config now):
`-ngl 99 -ts 24,12 --main-gpu 0 -ub 64 --cache-type-k q4_0 --cache-type-v q4_0 --spec-type mtp --spec-draft-n-max 1` (the blessed live point; depth-certified 2026-09-04 under ts 22,14 — see the MTP CORRECTION below)

MTP draft depth: n_max must be **1** (re-confirmed 2026-08-24: n=2 → 12.71 vs n=1 → 14.05
t/s shallow-bench). Depth>=2 regresses because chained MTP-head drafts drift (acceptance
decays) and each costs ~8 ms.

**MTP CORRECTION (2026-09-03 A/B — supersedes the "zero benefit" note)**: the
"zero measurable benefit" doctrine (2026-05-25, 35B MoE + n≥2 sweeps) does NOT hold for
the 27B dense with n=1. Controlled A/B (same binary/model, shallow 3×64):
ts 22,14 no-MTP 11.79 → +MTP n=1 **16.46 t/s (+40%)**; era ts 27,9 +MTP 14.69. The
8-31 config retarget silently dropped `[spec]` from `~/.vitriol/config` (the exact
flag-drift the fingerprint doctrine warns about) and cost 40% for weeks. Restored;
live unit benches **16.49 t/s** — new operating point. `[spec] type=mtp draft_n_max=1`
is now load-bearing in the live config. **Depth re-certified 2026-09-04**
(see `.opencode/plans/depth-recert-report-2026-09-04.md`): MTP on, q4_0
KV, ts 22,14 — 12.66 / 11.16 / 10.45 t/s at 13K / 26K / 36K filled;
MTP-off arm at 26K = 8.54 → **+31% at depth**. Prefill 179→161 t/s
across the ladder. Wall not re-probed (Aug-24 wall 54,692 on tq3_0/26,10
remains the reference); one transient bare-serve SIGKILL during the cert
reinforces restart-via-unit.
Sweep: `.opencode/plans/qwen38-phase-d-bottleneck-2026-08-19.md`.
Deep-context certification: `.opencode/plans/lull-certification-report-2026-08-24.md`.

Key facts:
- Build must target BOTH archs: `cmake -B build -DCMAKE_CUDA_ARCHITECTURES="61;86"` (native-only default misses sm_86 → "no kernel image" crash).
- KV quantization: `--cache-type-k/v` accepts `tq3_0`/`tq3_1s`/`tq3_4s` (TurboQuant,
  2026-08-24 certified) in addition to f16/q8_0/q4_0/q4_1/iq4_nl. Per-device
  asymmetric overrides exist via `VITRIOL_KV_QUANT[_K|_V]_GPU<d>` (llama-kv-cache.cpp).
- MTP only works if `qwen35_mtp` arch string exists in `src/llama-arch.cpp` (fixed 2026-08-18). Symptom when broken: `unknown override architecture: 'qwen35_mtp'` + `speculative=none`.
- 262K + MTP does NOT fit (Pascal compute buffers). Drop MTP for 262K.
- opencode provider entries `qwen38-mtp`/`qwen38-262k` in `~/.config/opencode/opencode.jsonc`: VERIFIED 2026-09-04 as functional-but-stale — their description strings cite the pre-retarget config (ts 26,10, ctx 49152), but the model string is cosmetic (llama-server serves its loaded model regardless), so the entries work against the live engine. Refresh descriptions at leisure. Hermes-agent uses `~/.hermes/config.yaml` ("Lapis Occultus" → qwen38-master endpoint).
