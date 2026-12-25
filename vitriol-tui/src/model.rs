//! Telemetry snapshots published by the poller to the UI thread.
//!
//! Every field is a plain value or `Option` — the poller never panics on a
//! down service, it just records `up: false`. The UI renders from whatever the
//! latest snapshot carries.

/// Live gen-server state.
#[derive(Debug, Clone, Default)]
pub struct GenSnapshot {
    /// Completed timing groups for this engine generation, latest per slot.
    pub completed_requests: Vec<crate::request_metrics::CompletedRequest>,
    pub restores: Vec<crate::request_metrics::SlotRestore>,
    pub checkpoint_io: Option<crate::request_metrics::CheckpointIo>,
    /// Whether `/health` answered within the poll timeout.
    pub up: bool,
    /// Model id reported by `/v1/models`.
    pub model: Option<String>,
    pub model_path: Option<String>,
    pub model_pid: Option<u32>,
    /// Model context length, when the server reports it.
    pub n_ctx: Option<u64>,
    /// Number of parallel slots, when the server reports it.
    #[allow(dead_code)] // retained contract field for future topology display
    pub n_parallel: Option<u64>,
    /// Latest decode throughput parsed from the gen log (`eval time` line).
    pub decode_t_s: f64,
    /// Live decode throughput from the in-progress heartbeat line, or 0.0 when
    /// no slot is actively decoding. Unlike `decode_t_s` (sticky last
    /// completion), this falls to 0.0 as soon as generation stops.
    pub decode_speed: f64,
    /// Latest `[PERF]` decode breakdown line from the gen log, when present.
    pub perf: Option<PerfSnapshot>,
    /// Per-slot state from `/slots` (empty when the endpoint is disabled).
    pub slots: Vec<SlotSnapshot>,
    /// Speculative-draft aggregates from `/props`, when reported.
    pub draft: Option<DraftSnapshot>,
    /// Split topology + SM cap status from `/props` (`split` object).
    pub split: Option<SplitSnapshot>,
    /// Server-wide counters from `/metrics` (prometheus text), when enabled.
    pub totals: MetricsTotals,
    /// Port the poller actually talks to (differs from config when the port
    /// was auto-discovered via `/proc`).
    pub effective_port: Option<u16>,
}

/// One slot row from `GET /slots`.
#[derive(Debug, Clone, Default)]
pub struct SlotSnapshot {
    /// Slot index.
    pub id: u64,
    /// Task id currently assigned to the slot.
    pub id_task: Option<u64>,
    /// Whether the slot is mid-generation.
    pub is_processing: bool,
    /// Tokens decoded for the current task.
    pub n_decoded: u64,
    /// Tokens remaining until the current task finishes.
    #[allow(dead_code)] // retained contract field for future progress display
    pub n_remain: u64,
    /// The slot's context window (2026-09-01 spring cleaning: previously
    /// dropped by the parser). Lets the UI show filled-vs-window per slot —
    /// the AGENTS.md "window ≠ depth" distinction.
    pub n_ctx: Option<u64>,
    /// Current filled positions from the server's prompt state.
    pub filled: Option<u64>,
    /// Full prompt token count for the active task (`n_prompt_tokens_total`).
    pub prompt_total: Option<u64>,
    /// Newly evaluated prompt tokens for the active request. Idle counters
    /// may be reset by the server and are therefore unavailable here.
    pub prompt_processed: Option<u64>,
    /// Exact prefix tokens reused by the active request.
    pub prompt_cached: Option<u64>,
    /// Live prompt throughput for the active request, when reported.
    pub prompt_tps: Option<f64>,
    /// Live generation throughput for the active request, when reported.
    pub decode_tps: Option<f64>,
}

impl SlotSnapshot {
    /// Decode progress fraction 0..1; `None` when nothing to show.
    #[allow(dead_code)] // retained slot progress helper
    pub fn progress(&self) -> Option<f64> {
        if !self.is_processing {
            return None;
        }
        let total = self.n_decoded + self.n_remain;
        if total == 0 {
            return None;
        }
        Some(self.n_decoded as f64 / total as f64)
    }

    /// True while the slot holds a task but has not decoded its first token
    /// yet — the prompt-eval phase (prefill), which the progress bar cannot
    /// represent.
    pub fn is_prompt_eval(&self) -> bool {
        self.is_processing && self.n_decoded == 0
    }

    #[allow(dead_code)] // retained slot total helper
    pub fn total_tokens(&self) -> u64 {
        self.n_decoded + self.n_remain
    }

    /// Prompt-evaluation completion fraction 0..1 while prefilling.
    /// Uses the authoritative `/slots` fields: done = cached + processed,
    /// total = prompt total (`n_prompt_tokens_total`), falling back to the
    /// prefix-sized `n_prompt_tokens` for older servers.
    pub fn prefill_percent(&self) -> Option<f64> {
        if !self.is_prompt_eval() {
            return None;
        }
        let total = self
            .prompt_total
            .or(self.filled)
            .filter(|total| *total > 0)?;
        let done = self
            .prompt_processed
            .unwrap_or(0)
            .saturating_add(self.prompt_cached.unwrap_or(0));
        Some((done as f64 / total as f64).clamp(0.0, 1.0))
    }

    /// Filled context window fraction 0..1 (filled tokens / window).
    pub fn context_percent(&self) -> Option<f64> {
        let window = self.n_ctx.filter(|window| *window > 0)?;
        let filled = self.filled?;
        Some((filled as f64 / window as f64).clamp(0.0, 1.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn total_tokens_sums() {
        let snapshot = SlotSnapshot {
            n_decoded: 123,
            n_remain: 389,
            ..Default::default()
        };
        assert_eq!(snapshot.total_tokens(), 512);
    }

    #[test]
    fn prefill_and_context_percent_from_slots() {
        let prefill = SlotSnapshot {
            is_processing: true,
            filled: Some(2000),
            prompt_processed: Some(400),
            prompt_cached: Some(600),
            ..Default::default()
        };
        assert_eq!(prefill.prefill_percent(), Some(0.5));
        let decode = SlotSnapshot {
            is_processing: true,
            n_decoded: 10,
            n_remain: 20,
            filled: Some(1000),
            n_ctx: Some(2000),
            ..Default::default()
        };
        assert_eq!(decode.prefill_percent(), None);
        assert_eq!(decode.context_percent(), Some(0.5));
        let clamped = SlotSnapshot {
            is_processing: true,
            filled: Some(100),
            prompt_processed: Some(150),
            ..Default::default()
        };
        assert_eq!(clamped.prefill_percent(), Some(1.0));
        let partial = SlotSnapshot {
            is_processing: true,
            filled: Some(49_946),
            prompt_total: Some(116_000),
            prompt_processed: Some(49_690),
            prompt_cached: None,
            ..Default::default()
        };
        assert!((partial.prefill_percent().unwrap() - 49_690.0 / 116_000.0).abs() < 1e-9);
    }
}

/// Speculative-decoding counters from `/props` (`draft` object).
#[derive(Debug, Clone, Copy, Default)]
pub struct DraftSnapshot {
    /// Draft tokens generated (server-wide).
    pub n_total: u64,
    /// Draft tokens accepted (server-wide).
    pub n_accepted: u64,
}

impl DraftSnapshot {
    /// Acceptance rate 0..1, or `None` before any draft token.
    pub fn acceptance_rate(&self) -> Option<f64> {
        if self.n_total == 0 {
            return None;
        }
        Some(self.n_accepted as f64 / self.n_total as f64)
    }
}

/// Server-wide counters parsed from the `/metrics` prometheus text.
#[derive(Debug, Clone, Copy, Default)]
pub struct MetricsTotals {
    pub ttft_seconds_sum: Option<f64>,
    pub ttft_count: Option<u64>,
    /// Total prompt tokens processed since start.
    pub prompt_tokens_total: u64,
    /// Total predicted tokens since start.
    pub tokens_predicted_total: u64,
    /// Average generation t/s gauge (current window).
    pub predicted_tokens_seconds: f64,
    /// Average prompt t/s gauge (current window).
    pub prompt_tokens_seconds: f64,
    /// Slots currently processing.
    pub requests_processing: u64,
    /// Prompt tokens processed in the active/unflushed prompt window.
    pub prompt_tokens_inflight: u64,
    /// Live prompt throughput in the active/unflushed prompt window.
    pub prompt_live_tps: f64,
    /// Aggregate generation throughput of currently generating slots.
    pub decode_live_tps: f64,
    /// Prompt tokens reused from the prompt cache (prefix matches).
    pub prompt_tokens_cached_total: u64,
    /// Speculative decoding: draft tokens generated.
    pub spec_draft_total: u64,
    /// Speculative decoding: draft tokens accepted by the target.
    pub spec_accepted_total: u64,
    /// Speculative decoding: verification steps taken (mean accepted/step).
    pub spec_draft_steps_total: u64,
    /// Sparse-KV tokens ejected by probe-scored eviction + eager sweeps.
    pub kv_ejected_total: u64,
}

impl MetricsTotals {
    /// Engine-wide task-post to first-token mean since process start.
    pub fn ttft_mean_seconds(&self) -> Option<f64> {
        let count = self.ttft_count.filter(|count| *count > 0)?;
        Some(self.ttft_seconds_sum? / count as f64)
    }
}

/// One decoded `[PERF]` line emitted by the VITRIOL server (`GGML_CUDA_GDN_PROFILE=1`).
/// Breaks a single `llama_decode` into graph-build / graph-compute / post,
/// plus the CUDA-graph capture-vs-replay tally and the MTP-hook sync stalls.
#[derive(Debug, Clone, Default)]
pub struct PerfSnapshot {
    /// Whole-decode wall time in ms.
    pub total_ms: f64,
    /// Graph build + alloc + set_inputs in ms.
    pub build_ms: f64,
    /// `graph_compute` (synchronous CUDA work) in ms.
    pub compute_ms: f64,
    /// Extraction + MTP hook (ctx_mtp decode + sync) in ms.
    pub post_ms: f64,
    /// CUDA graph captures this decode.
    pub n_capture: u64,
    /// CUDA graph replays this decode.
    pub n_replay: u64,
    /// Synchronize() stalls in the MTP hook.
    pub n_sync: u64,
    /// Accumulated sync stall time in ms.
    pub sync_ms: f64,
    /// Top-4 op classes by node count: (op name, count).
    pub top_ops: Vec<(String, u64)>,
}

/// One row of `nvidia-smi --query-compute-apps`.
#[derive(Debug, Clone)]
pub struct GpuProcess {
    /// Process id.
    pub pid: u32,
    /// Process name.
    pub name: String,
    /// GPU memory in MiB.
    pub vram_mib: u64,
    /// GPU index the process runs on, when attributable via uuid.
    pub gpu_index: Option<u8>,
}

/// GPU telemetry from `nvidia-smi` (one entry per physical GPU).
#[derive(Debug, Clone, Default)]
pub struct GpuSnapshot {
    /// Zero-based GPU index (`--query-gpu=index`).
    pub index: u8,
    /// GPU product name.
    pub name: String,
    /// Used GPU memory in MiB.
    pub vram_used_mib: u64,
    /// Total GPU memory in MiB.
    pub vram_total_mib: u64,
    /// Utilisation in percent.
    pub util_pct: u8,
    /// Temperature in Celsius.
    pub temp_c: u8,
    /// Power draw in watts (0.0 when not reported).
    pub power_w: f64,
    /// Power limit in watts (0.0 when not reported).
    pub power_limit_w: f64,
    /// SM clock in MHz.
    pub sm_clock_mhz: u16,
    /// Memory clock in MHz.
    pub mem_clock_mhz: u16,
    /// GPU uuid, used to attribute compute processes.
    pub uuid: String,
    /// PCIe link generation currently negotiated.
    pub pcie_gen_current: u8,
    /// Maximum supported PCIe link generation.
    pub pcie_gen_max: u8,
    /// PCIe link width currently negotiated.
    pub pcie_width_current: u8,
    /// Maximum supported PCIe link width.
    pub pcie_width_max: u8,
}

/// One device row from `/props` `split.devices`.
#[derive(Debug, Clone, Default)]
pub struct SplitDeviceSnapshot {
    pub device: u64,
    pub name: String,
    pub physical_layers: u64,
    pub visits: u64,
    pub full_attn_visits: u64,
    pub weights_mib: f64,
    #[allow(dead_code)] // retained split contract field
    pub output_head: bool,
    pub sm_cap_requested: f64,
    #[allow(dead_code)] // retained split contract field
    pub sm_cap_effective: f64,
    pub sm_cap_applied: bool,
    pub sm_cap_target_sms: u64,
    pub sm_cap_total_sms: u64,
}

/// Split topology summary reported by the engine (`/props.split`).
#[derive(Debug, Clone, Default)]
pub struct SplitSnapshot {
    #[allow(dead_code)] // retained split contract field
    pub n_phys_layers: u64,
    #[allow(dead_code)] // retained split contract field
    pub n_visits: u64,
    #[allow(dead_code)] // retained split contract field
    pub hops: u64,
    #[allow(dead_code)] // retained split contract field
    pub output_device: Option<u64>,
    pub devices: Vec<SplitDeviceSnapshot>,
}

impl SplitSnapshot {
    /// Look up the split row for GPU telemetry index `gpu_index`.
    pub fn device_for(&self, gpu_index: u8) -> Option<&SplitDeviceSnapshot> {
        self.devices
            .iter()
            .find(|device| device.device == gpu_index as u64)
    }
}

/// Bounded log views. Journal access errors are displayed in the corresponding source.
#[derive(Debug, Clone, Default)]
pub struct LogsSnapshot {
    /// Per-engine log tails keyed by upstream name.
    pub engines: std::collections::BTreeMap<String, Vec<String>>,
    /// All slot-tagged lines (prefixed with `[upstream]`).
    pub slot_entries: Vec<String>,
    /// Per-slot tails keyed by `"upstream:local_slot"`.
    pub slot_tails: std::collections::BTreeMap<String, Vec<String>>,
    pub journal: Vec<String>,
    pub autosave: Vec<String>,
    /// Journal lines from each engine's discovered autosave sidecar unit.
    pub autosave_by_engine: std::collections::BTreeMap<String, Vec<String>>,
    pub caduceus: Vec<String>,
}

/// One engine process behind the front door (or the direct fallback).
#[derive(Debug, Clone, Default)]
pub struct EngineSnapshot {
    /// Router upstream name (`gpu1`, `gpu0`, `split`), or `direct` in fallback.
    pub upstream: String,
    /// Base URL polled for this engine.
    pub base_url: String,
    /// Router priority (0 = preferred).
    #[allow(dead_code)] // retained router priority for future placement display
    pub priority: u8,
    /// Autosave sidecar unit discovered from the engine process cgroup.
    pub autosave_unit: Option<String>,
    pub gen: GenSnapshot,
}

/// Host memory facts shown by the situation strip.
#[derive(Debug, Clone, Copy, Default)]
pub struct HostSnapshot {
    pub mem_available_mib: u64,
    pub mem_total_mib: u64,
}

#[derive(Debug, Clone, Default)]
pub struct Snapshot {
    pub engines: Vec<EngineSnapshot>,
    pub router: Option<crate::router::RouterSnapshot>,
    pub host: HostSnapshot,
    #[allow(dead_code)] // retained for service-state diagnostics
    pub service_state: String,
    pub configured_profile: Option<String>,
    pub mismatch: bool,
    pub gpus: Vec<GpuSnapshot>,
    pub gpu_processes: Vec<GpuProcess>,
    pub logs: LogsSnapshot,
    pub caduceus: crate::caduceus::Status,
}
