#pragma once

// Shared parser for VITRIOL server/runtime safety knobs (header-only so both
// llama core and server can include it without a link dependency).
//
// Precedence and defaults mirror the historical getenv() sites exactly:
// empty/unset env -> previous default; invalid numeric env -> previous
// fallback (and the manifest reports the ignored raw value via *_invalid).

#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <optional>
#include <string>

namespace vitriol_runtime {

struct Knobs {
    /// VITRIOL_KV_VRAM_CELLS (0/unset = all VRAM; rounded to 256 by cache code).
    uint32_t              kv_vram_cells                    = 0;
    /// VITRIOL_CKPT_RING_PERSIST (default on; "0" disables).
    bool                  ckpt_ring_persist                = true;
    /// VITRIOL_CKPT_RING_MAX_MIB (default 512; <=0 disables sidecar writes).
    int64_t               ckpt_ring_max_mib                = 512;
    /// VITRIOL_CACHE_KEEP ("1" consumes restored prompt state resident).
    bool                  cache_keep                       = false;
    /// VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES (default 32768).
    size_t                responses_namespace_budget_bytes = 32 * 1024;
    /// VITRIOL_CTX_RESIZE ("1" allows /ctx/resize).
    bool                  ctx_resize                       = false;
    /// VITRIOL_KV_CACHE_MAX_GB (valid positive GiB value when provided).
    std::optional<double> kv_cache_max_gb;
    std::string           kv_cache_max_gb_invalid;
    /// VITRIOL_KV_DISK_TRIM_X (1..1024, default 12).
    int                   kv_disk_trim_x = 12;
    std::string           kv_disk_trim_x_invalid;
    /// VITRIOL_PIPELINE_PARALLEL (default on; "0" disables split pipeline).
    bool                  pipeline_parallel         = true;
    /// VITRIOL_PREFILL_CHUNK_WHEN_DECODE (0/unset = off; >0 caps a prefilling
    /// slot's tokens per iteration while another slot is generating).
    uint32_t              prefill_chunk_when_decode = 0;
    std::string           prefill_chunk_when_decode_invalid;
    /// VITRIOL_PREFILL_ITER_TARGET_MS (0/unset = off; >0 enables
    /// completion-timed adaptive prefill chunking while a decode slot runs).
    uint32_t              prefill_iter_target_ms = 0;
    std::string           prefill_iter_target_ms_invalid;
    /// VITRIOL_ADAPTIVE_THERMAL_GUARD_C (0 = off/default; 1..90 = when the
    /// sampled GPU temperature reaches the guard, clamp the adaptive chunk to
    /// the fixed prefill_chunk_when_decode quantum).
    int32_t               adaptive_thermal_guard_c = 0;
    std::string           adaptive_thermal_guard_c_invalid;
    /// VITRIOL_PERF_TRACE (default off; nonzero emits aggregate phase timing
    /// lines for scratch profiles only).
    bool                  perf_trace = false;

    static Knobs from_env() {
        Knobs k;
        if (const char * e = std::getenv("VITRIOL_KV_VRAM_CELLS")) {
            k.kv_vram_cells = (uint32_t) std::max(0, std::atoi(e));
        }
        if (const char * e = std::getenv("VITRIOL_CKPT_RING_PERSIST")) {
            if (std::atoi(e) == 0) {
                k.ckpt_ring_persist = false;
            }
        }
        if (const char * e = std::getenv("VITRIOL_CKPT_RING_MAX_MIB")) {
            if (e[0] != '\0') {
                const long mib      = std::atol(e);
                k.ckpt_ring_max_mib = mib > 0 ? (int64_t) mib : 0;
            }
        }
        if (const char * e = std::getenv("VITRIOL_CACHE_KEEP")) {
            k.cache_keep = e[0] == '1';
        }
        if (const char * e = std::getenv("VITRIOL_RESPONSES_NAMESPACE_BUDGET_BYTES")) {
            if (e[0] != '\0') {
                try {
                    const long long v                  = std::stoll(e);
                    k.responses_namespace_budget_bytes = v < 0 ? 0 : (size_t) v;
                } catch (...) {
                    k.responses_namespace_budget_bytes = 32 * 1024;
                }
            }
        }
        if (const char * e = std::getenv("VITRIOL_CTX_RESIZE")) {
            k.ctx_resize = e[0] == '1';
        }
        if (const char * e = std::getenv("VITRIOL_KV_CACHE_MAX_GB")) {
            if (e[0] != '\0') {
                const double parsed = std::atof(e);
                if (parsed > 0.0 && parsed <= 1024.0 * 1024.0) {
                    k.kv_cache_max_gb = parsed;
                } else {
                    k.kv_cache_max_gb_invalid = e;
                }
            }
        }
        if (const char * e = std::getenv("VITRIOL_KV_DISK_TRIM_X")) {
            if (e[0] != '\0') {
                const int parsed = std::atoi(e);
                if (parsed >= 1 && parsed <= 1024) {
                    k.kv_disk_trim_x = parsed;
                } else {
                    k.kv_disk_trim_x_invalid = e;
                }
            }
        }
        if (const char * e = std::getenv("VITRIOL_PIPELINE_PARALLEL")) {
            if (e[0] != '\0') {
                k.pipeline_parallel = std::atoi(e) != 0;
            }
        }
        if (const char * e = std::getenv("VITRIOL_PREFILL_CHUNK_WHEN_DECODE")) {
            if (e[0] != '\0') {
                try {
                    const long long parsed = std::stoll(e);
                    if (parsed >= 0 && parsed <= 65536) {
                        k.prefill_chunk_when_decode = (uint32_t) parsed;
                    } else {
                        k.prefill_chunk_when_decode_invalid = e;
                    }
                } catch (...) {
                    k.prefill_chunk_when_decode_invalid = e;
                }
            }
        }
        if (const char * e = std::getenv("VITRIOL_PREFILL_ITER_TARGET_MS")) {
            if (e[0] != '\0') {
                try {
                    const long long parsed = std::stoll(e);
                    if (parsed >= 0 && parsed <= 60000) {
                        k.prefill_iter_target_ms = (uint32_t) parsed;
                    } else {
                        k.prefill_iter_target_ms_invalid = e;
                    }
                } catch (...) {
                    k.prefill_iter_target_ms_invalid = e;
                }
            }
        }
        if (const char * e = std::getenv("VITRIOL_ADAPTIVE_THERMAL_GUARD_C")) {
            if (e[0] != '\0') {
                try {
                    const long long parsed = std::stoll(e);
                    if (parsed >= 0 && parsed <= 90) {
                        k.adaptive_thermal_guard_c = (int32_t) parsed;
                    } else {
                        k.adaptive_thermal_guard_c_invalid = e;
                    }
                } catch (...) {
                    k.adaptive_thermal_guard_c_invalid = e;
                }
            }
        }
        if (const char * e = std::getenv("VITRIOL_PERF_TRACE")) {
            k.perf_trace = e[0] != '\0' && std::atoi(e) != 0;
        }
        return k;
    }
};

/// Cap a prefilling slot's chunk for one iteration.
/// 0 knob or no decoding slot = unchanged n_ubatch; otherwise min(n_ubatch, knob).
inline uint32_t prefill_quantum(int32_t n_ubatch, bool has_decoding_slot, uint32_t knob) {
    if (n_ubatch <= 0) {
        return 0;
    }
    const uint32_t ub = (uint32_t) n_ubatch;
    if (!has_decoding_slot || knob == 0) {
        return ub;
    }
    return std::min(ub, knob);
}

/// Completion-timed adaptive prefill chunk selection (pure, deterministic).
///
/// Disabled target or no decoding slot: unchanged full n_ubatch. max_chunk 0
/// means cap at n_ubatch (legacy fixed knob absent). While decoding, shrink
/// proportionally when the completed iteration exceeded target, grow by 25%
/// when it is at least 10% under target, and always leave at least 1 prefill
/// token so a continuous decode stream cannot starve prefill.
inline uint32_t adaptive_prefill_chunk(int32_t  n_ubatch,
                                       bool     has_decoding_slot,
                                       uint32_t target_ms,
                                       uint64_t measured_iter_us,
                                       uint32_t prev_chunk,
                                       uint32_t max_chunk) {
    if (n_ubatch <= 0) {
        return 0;
    }
    const uint32_t ub  = (uint32_t) n_ubatch;
    const uint32_t cap = max_chunk == 0 || max_chunk > ub ? ub : max_chunk;
    if (!has_decoding_slot || target_ms == 0) {
        return ub;
    }
    if (cap == 0) {
        return 0;
    }
    if (measured_iter_us == 0 || prev_chunk == 0) {
        return std::min(cap, std::min(ub, 32u));
    }
    const uint64_t target_us = (uint64_t) target_ms * 1000ULL;
    const uint32_t cur       = std::min(prev_chunk, cap);
    if (measured_iter_us > target_us) {
        const uint64_t scaled = (uint64_t) cur * target_us / measured_iter_us;
        const uint32_t next   = (uint32_t) std::min<uint64_t>(cap, scaled);
        return std::max(1u, next);
    }
    if (measured_iter_us * 10ULL <= target_us * 9ULL) {
        const uint32_t inc = std::max(1u, cur / 4u);
        return std::min(cap, cur + inc);
    }
    return cur;
}

/// Fixed per-slot chunk quantum used when the thermal guard is engaged.
/// With a fixed quantum knob set: min(n_ubatch, knob) — the fixed-knob
/// operating point. When the fixed knob is 0, fall back to a documented floor
/// of 32 tokens (the pre-adaptive GPU0 steady-state quantum, matching the
/// adaptive seed) instead of the full n_ubatch, which is the ungated maximum.
inline uint32_t thermal_guard_fallback(uint32_t pq, int32_t n_ubatch) {
    if (n_ubatch <= 0) {
        return 0;
    }
    const uint32_t ub = (uint32_t) n_ubatch;
    if (pq > 0) {
        return std::min(ub, pq);
    }
    return std::min(ub, 32u);
}

/// Thermal guard: when the guard is armed and the sampled temperature is at
/// or above it, fall back to the fixed per-slot chunk quantum (the
/// known-safe static operating point) instead of the adaptive chunk. Unknown
/// temperature (<0) never trips the guard.
inline uint32_t apply_thermal_guard(uint32_t chunk, uint32_t fallback, int32_t temp_c, int32_t guard_c) {
    if (guard_c > 0 && temp_c >= guard_c) {
        return fallback;
    }
    return chunk;
}

/// Process-wide snapshot of the critical runtime knobs (read once).
inline const Knobs & process_knobs() {
    static const Knobs k = Knobs::from_env();
    return k;
}

/// VITRIOL dream engine (2026-12-27, gc-split plan): per-thread workload class
/// for green-context SM partitioning (VITRIOL_PREFILL_GC_SM). The CUDA
/// backend switches the active stream/context when the class is Prefill so a
/// prefill ubatch runs in the prefill green-context SM partition; Decode
/// (the default) keeps the legacy behaviour (full context, or the SM-cap
/// green context when VITRIOL_GPU_SM_CAP < 1.0).
enum class WorkloadClass : int {
    Decode  = 0,
    Prefill = 1,
};

/// Per-thread current workload class (default Decode). Set by
/// llama_context::graph_compute() around the scheduler compute call.
inline WorkloadClass & workload_class() {
    static thread_local WorkloadClass c = WorkloadClass::Decode;
    return c;
}

inline void set_workload_class(WorkloadClass c) {
    workload_class() = c;
}

inline bool is_prefill_class() {
    return workload_class() == WorkloadClass::Prefill;
}

/// RAII guard: set the thread workload class for the scoped region, restore
/// on destruction.
class workload_class_guard {
  public:
    explicit workload_class_guard(WorkloadClass c) : saved_(workload_class()) { workload_class() = c; }

    ~workload_class_guard() { workload_class() = saved_; }

    workload_class_guard(const workload_class_guard &)             = delete;
    workload_class_guard & operator=(const workload_class_guard &) = delete;

  private:
    WorkloadClass saved_;
};

}  // namespace vitriol_runtime
