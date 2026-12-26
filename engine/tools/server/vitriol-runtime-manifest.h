#pragma once

// Pure builder for the additive GET /runtime contract (schema 1).
// Kept header-only so CPU unit tests can exercise it without a loaded model.

#include "json.h"
#include "vitriol-runtime.h"

#include <algorithm>
#include <cstdint>
#include <string>
#include <vector>

namespace vitriol_runtime {

using json = common_json;

struct ManifestInput {
    std::string build_info;
    std::string model_file;
    std::string model_desc;
    std::string model_ftype;
    int32_t     model_n_ctx_train   = 0;
    int32_t     model_n_embd_inp    = 0;
    uint64_t    model_n_params      = 0;
    uint64_t    model_size          = 0;
    int32_t     n_ctx               = 0;
    int32_t     n_parallel          = 1;
    int32_t     slot_window         = 0;
    bool        kv_unified          = false;
    int32_t     kv_unified_per_slot = 0;
    std::string cache_type_k;
    std::string cache_type_v;
    bool        flash_attn          = false;
    int32_t     n_ubatch            = 0;
    int32_t     n_ctx_checkpoints   = 0;
    int32_t     checkpoint_min_step = 0;
    int32_t     cache_ram_mib       = 0;
    json        split;
    bool        pipeline_enabled = false;
    std::string pipeline_reason  = "unknown";
};

struct Check {
    std::string id;
    bool        ok = true;
    std::string detail;
};

inline std::string basename_of(const std::string & path) {
    const size_t slash = path.find_last_of("/\\");
    return slash == std::string::npos ? path : path.substr(slash + 1);
}

inline void push_check(std::vector<Check> & out, const std::string & id, bool ok, const std::string & detail = "") {
    out.push_back(Check{ id, ok, ok ? "" : detail });
}

inline void check_pool_and_window(const ManifestInput & in, std::vector<Check> & out) {
    bool        ok = in.n_ctx > 0 && in.slot_window > 0;
    std::string detail;
    if (in.kv_unified_per_slot > 0 && in.n_parallel > 1) {
        const int64_t need = (int64_t) in.n_parallel * in.kv_unified_per_slot;
        if ((int64_t) in.n_ctx < need) {
            ok = false;
            detail =
                "n_ctx " + std::to_string(in.n_ctx) + " < n_parallel * kv_unified_per_slot " + std::to_string(need);
        }
    }
    push_check(out, "pool_cells", ok, detail.empty() ? "n_ctx " + std::to_string(in.n_ctx) : detail);
    push_check(out, "slot_window", in.slot_window > 0, "slot_window " + std::to_string(in.slot_window));
}

inline void check_knobs(const ManifestInput & in, const Knobs & k, std::vector<Check> & out) {
    bool vram_ok = k.kv_vram_cells == 0 || in.n_ctx <= 0 || (int64_t) k.kv_vram_cells <= (int64_t) in.n_ctx;
    push_check(out, "vram_cells", vram_ok, "kv_vram_cells exceeds n_ctx pool");
    push_check(out, "namespace_budget", k.responses_namespace_budget_bytes <= 64 * 1024 * 1024,
               "namespace budget too large");
    push_check(out, "ckpt_ring", !k.ckpt_ring_persist || (k.ckpt_ring_max_mib > 0 && k.ckpt_ring_max_mib <= 16384),
               "ckpt ring persist enabled with invalid max_mib");
    push_check(out, "kv_cache_max_gb_env", k.kv_cache_max_gb_invalid.empty(),
               "invalid VITRIOL_KV_CACHE_MAX_GB=" + k.kv_cache_max_gb_invalid);
    push_check(out, "kv_disk_trim_x_env", k.kv_disk_trim_x_invalid.empty(),
               "invalid VITRIOL_KV_DISK_TRIM_X=" + k.kv_disk_trim_x_invalid);
    push_check(out, "prefill_chunk_when_decode_env", k.prefill_chunk_when_decode_invalid.empty(),
               "invalid VITRIOL_PREFILL_CHUNK_WHEN_DECODE=" + k.prefill_chunk_when_decode_invalid);
    push_check(out, "prefill_iter_target_ms_env", k.prefill_iter_target_ms_invalid.empty(),
               "invalid VITRIOL_PREFILL_ITER_TARGET_MS=" + k.prefill_iter_target_ms_invalid);
    push_check(out, "adaptive_thermal_guard_c_env", k.adaptive_thermal_guard_c_invalid.empty(),
               "invalid VITRIOL_ADAPTIVE_THERMAL_GUARD_C=" + k.adaptive_thermal_guard_c_invalid);
}

inline void check_sm_cap(const json & split, std::vector<Check> & out) {
    json        caps = json::array();
    std::string bad;
    int         n_bad = 0;
    if (split.is_object() && split.contains("devices") && split["devices"].is_array()) {
        for (const auto & d : split["devices"]) {
            const double req = d.value("sm_cap_requested", 1.0);
            const bool   app = d.value("sm_cap_applied", false);
            caps.push_back(json{
                { "device", d.value("device", 0) },
                { "requested", req },
                { "effective", d.value("sm_cap_effective", req) },
                { "applied", app },
                { "target_sms", d.value("sm_cap_target_sms", 0) },
                { "total_sms", d.value("sm_cap_total_sms", 0) },
            });
            if (req < 1.0 && !app) {
                ++n_bad;
                if (bad.empty()) {
                    bad = "requested cap " + std::to_string(req) + " not applied on device " +
                          std::to_string(d.value("device", 0));
                }
            }
        }
    }
    push_check(out, "sm_cap", n_bad == 0, bad);
}

inline std::vector<Check> manifest_checks(const ManifestInput & in, const Knobs & k) {
    std::vector<Check> out;
    check_pool_and_window(in, out);
    check_knobs(in, k, out);
    check_sm_cap(in.split, out);
    return out;
}

inline json checks_json(const std::vector<Check> & checks) {
    json arr = json::array();
    for (const auto & c : checks) {
        json item = json{
            { "id", c.id },
            { "ok", c.ok }
        };
        if (!c.ok && !c.detail.empty()) {
            item["detail"] = c.detail;
        }
        arr.push_back(std::move(item));
    }
    return arr;
}

inline json sm_cap_json(const json & split) {
    json caps = json::array();
    if (split.is_object() && split.contains("devices") && split["devices"].is_array()) {
        for (const auto & d : split["devices"]) {
            const double req = d.value("sm_cap_requested", 1.0);
            caps.push_back(json{
                { "device", d.value("device", 0) },
                { "requested", req },
                { "effective", d.value("sm_cap_effective", req) },
                { "applied", d.value("sm_cap_applied", false) },
                { "target_sms", d.value("sm_cap_target_sms", 0) },
                { "total_sms", d.value("sm_cap_total_sms", 0) },
            });
        }
    }
    return caps;
}

inline json runtime_manifest(const ManifestInput & in, const Knobs & k) {
    const std::vector<Check> checks = manifest_checks(in, k);
    const bool               all_ok = std::all_of(checks.begin(), checks.end(), [](const Check & c) { return c.ok; });
    const size_t n_devices = in.split.is_object() && in.split.contains("devices") && in.split["devices"].is_array() ?
                                 in.split["devices"].size() :
                                 0;

    json runtime = {
        { "n_ctx",                            in.n_ctx                           },
        { "n_parallel",                       in.n_parallel                      },
        { "slot_window",                      in.slot_window                     },
        { "kv_unified",                       in.kv_unified                      },
        { "kv_unified_per_slot",              in.kv_unified_per_slot             },
        { "cache_type_k",                     in.cache_type_k                    },
        { "cache_type_v",                     in.cache_type_v                    },
        { "flash_attn",                       in.flash_attn                      },
        { "n_ubatch",                         in.n_ubatch                        },
        { "n_ctx_checkpoints",                in.n_ctx_checkpoints               },
        { "checkpoint_min_step",              in.checkpoint_min_step             },
        { "cache_ram_mib",                    in.cache_ram_mib                   },
        { "ctx_resize",                       k.ctx_resize                       },
        { "kv_vram_cells",                    k.kv_vram_cells                    },
        { "ckpt_ring_persist",                k.ckpt_ring_persist                },
        { "ckpt_ring_max_mib",                k.ckpt_ring_max_mib                },
        { "responses_namespace_budget_bytes", k.responses_namespace_budget_bytes },
        { "kv_disk_trim_x",                   k.kv_disk_trim_x                   },
        { "pipeline_parallel_env",            k.pipeline_parallel                },
        { "prefill_chunk_when_decode",        k.prefill_chunk_when_decode        },
        { "prefill_iter_target_ms",           k.prefill_iter_target_ms           },
        { "adaptive_thermal_guard_c",         k.adaptive_thermal_guard_c         },
        { "perf_trace",                       k.perf_trace                       },
    };
    if (k.kv_cache_max_gb.has_value()) {
        runtime["kv_cache_max_gb"] = *k.kv_cache_max_gb;
    } else {
        runtime["kv_cache_max_gb"] = nullptr;
    }

    return json{
        { "schema",   1                                                                        },
        { "ok",       all_ok                                                                   },
        { "build",    { { "info", in.build_info } }                                            },
        { "model",
         {
              { "file", basename_of(in.model_file) },
              { "desc", in.model_desc },
              { "ftype", in.model_ftype },
              { "n_ctx_train", in.model_n_ctx_train },
              { "n_embd_inp", in.model_n_embd_inp },
              { "n_params", in.model_n_params },
              { "size_bytes", in.model_size },
          }                                                                                    },
        { "runtime",  runtime                                                                  },
        { "topology", { { "n_devices", n_devices }, { "split", in.split } }                    },
        { "sm_cap",   sm_cap_json(in.split)                                                    },
        { "pipeline", { { "enabled", in.pipeline_enabled }, { "reason", in.pipeline_reason } } },
        { "checks",   checks_json(checks)                                                      },
    };
}

}  // namespace vitriol_runtime
