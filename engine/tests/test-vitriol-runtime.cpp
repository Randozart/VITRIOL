// CPU-only tests for the additive GET /runtime manifest builder (schema 1).
#include "vitriol-runtime-manifest.h"

#include <cstdlib>
#include <iostream>

using vitriol_runtime::json;
using vitriol_runtime::Knobs;
using vitriol_runtime::ManifestInput;

static int failures = 0;
#define CHECK(cond)                                                   \
    do {                                                              \
        if (!(cond)) {                                                \
            std::cerr << "FAIL line " << __LINE__ << ": " #cond "\n"; \
            ++failures;                                               \
        }                                                             \
    } while (0)

static ManifestInput valid_input() {
    ManifestInput in;
    in.build_info          = "b1-test";
    in.model_file          = "/models/secret-dir/model.gguf";
    in.model_desc          = "test model";
    in.model_ftype         = "Q4_0";
    in.model_n_ctx_train   = 8192;
    in.model_n_embd_inp    = 2048;
    in.model_n_params      = 123;
    in.model_size          = 456;
    in.n_ctx               = 368640;
    in.n_parallel          = 2;
    in.slot_window         = 184320;
    in.kv_unified          = true;
    in.kv_unified_per_slot = 184320;
    in.cache_type_k        = "q4_0";
    in.cache_type_v        = "q4_0";
    in.flash_attn          = true;
    in.n_ubatch            = 256;
    in.n_ctx_checkpoints   = 8;
    in.checkpoint_min_step = 8192;
    in.cache_ram_mib       = 2048;
    in.split               = json{
        { "n_phys_layers", 24                 },
        { "devices",       json::array({ json{
                         { "device", 0 },
                         { "sm_cap_requested", 0.65 },
                         { "sm_cap_effective", 0.65 },
                         { "sm_cap_applied", true },
                         { "sm_cap_target_sms", 18 },
                         { "sm_cap_total_sms", 28 },
                     } }) },
    };
    in.pipeline_enabled = false;
    in.pipeline_reason  = "single_device";
    return in;
}

int main() {
    Knobs         k;
    ManifestInput in = valid_input();
    const json    m  = vitriol_runtime::runtime_manifest(in, k);
    CHECK(m["schema"] == 1);
    CHECK(m["ok"] == true);
    CHECK(m["model"]["file"] == "model.gguf");
    CHECK(m["model"]["file"].get<std::string>().find("secret") == std::string::npos);
    CHECK(m["runtime"]["n_ctx"] == 368640);
    CHECK(m["runtime"]["slot_window"] == 184320);
    CHECK(m["runtime"]["cache_type_k"] == "q4_0");
    CHECK(m["runtime"]["kv_vram_cells"] == 0);
    CHECK(m["runtime"]["ckpt_ring_persist"] == true);
    CHECK(m["runtime"]["ckpt_ring_max_mib"] == 512);
    CHECK(m["runtime"]["responses_namespace_budget_bytes"] == 32768);
    CHECK(m["topology"]["n_devices"] == 1);
    CHECK(m["sm_cap"].size() == 1);
    CHECK(m["sm_cap"][0]["applied"] == true);
    CHECK(m["pipeline"]["enabled"] == false);
    CHECK(m["pipeline"]["reason"] == "single_device");
    CHECK(m["runtime"]["prefill_chunk_when_decode"] == 0);
    CHECK(m["runtime"]["prefill_iter_target_ms"] == 0);
    CHECK(m["runtime"]["adaptive_thermal_guard_c"] == 0);
    CHECK(m["runtime"]["perf_trace"] == false);

    // Stage 3 helper: default off, cap only when another slot decodes.
    CHECK(vitriol_runtime::prefill_quantum(256, false, 64) == 256);
    CHECK(vitriol_runtime::prefill_quantum(256, true, 0) == 256);
    CHECK(vitriol_runtime::prefill_quantum(256, true, 64) == 64);
    CHECK(vitriol_runtime::prefill_quantum(64, true, 128) == 64);
    CHECK(vitriol_runtime::prefill_quantum(256, true, 1) == 1);
    CHECK(vitriol_runtime::prefill_quantum(0, true, 64) == 0);

    // Adaptive completion-timed helper: disabled/no-decode unchanged; seed 32;
    // shrink > target; grow only in the >=10% slack band; cap respected.
    CHECK(vitriol_runtime::adaptive_prefill_chunk(256, false, 120, 200000, 32, 0) == 256);
    CHECK(vitriol_runtime::adaptive_prefill_chunk(256, true, 0, 200000, 32, 0) == 256);
    CHECK(vitriol_runtime::adaptive_prefill_chunk(256, true, 120, 0, 0, 0) == 32);
    CHECK(vitriol_runtime::adaptive_prefill_chunk(256, true, 120, 200000, 32, 0) == 19);
    CHECK(vitriol_runtime::adaptive_prefill_chunk(256, true, 120, 100000, 32, 0) == 40);
    CHECK(vitriol_runtime::adaptive_prefill_chunk(256, true, 120, 115000, 32, 0) == 32);
    CHECK(vitriol_runtime::adaptive_prefill_chunk(256, true, 120, 100000, 32, 16) == 16);
    CHECK(vitriol_runtime::adaptive_prefill_chunk(64, true, 120, 200000, 32, 128) == 19);
    CHECK(vitriol_runtime::adaptive_prefill_chunk(0, true, 120, 100000, 32, 0) == 0);

    // Thermal-guard fallback floor: with the fixed quantum knob set, the
    // fallback is min(ub, pq); with pq == 0 it is 32 (never the full ubatch).
    CHECK(vitriol_runtime::thermal_guard_fallback(0, 256) == 32);
    CHECK(vitriol_runtime::thermal_guard_fallback(0, 16) == 16);
    CHECK(vitriol_runtime::thermal_guard_fallback(0, 0) == 0);
    CHECK(vitriol_runtime::thermal_guard_fallback(64, 256) == 64);
    CHECK(vitriol_runtime::thermal_guard_fallback(64, 64) == 64);
    CHECK(vitriol_runtime::thermal_guard_fallback(128, 64) == 64);

    // Thermal guard helper: default off / cold / unknown temp keep adaptive;
    // at or above the guard fall back to the fixed-knob quantum.
    CHECK(vitriol_runtime::apply_thermal_guard(120, 32, 70, 0) == 120);
    CHECK(vitriol_runtime::apply_thermal_guard(120, 32, 84, 85) == 120);
    CHECK(vitriol_runtime::apply_thermal_guard(120, 32, 85, 85) == 32);
    CHECK(vitriol_runtime::apply_thermal_guard(120, 32, 90, 85) == 32);
    CHECK(vitriol_runtime::apply_thermal_guard(120, 32, -1, 85) == 120);

    // Env parsing contract (shared knob, default off, invalid reported).
    unsetenv("VITRIOL_PREFILL_CHUNK_WHEN_DECODE");
    CHECK(Knobs::from_env().prefill_chunk_when_decode == 0);
    setenv("VITRIOL_PREFILL_CHUNK_WHEN_DECODE", "64", 1);
    CHECK(Knobs::from_env().prefill_chunk_when_decode == 64);
    CHECK(Knobs::from_env().prefill_chunk_when_decode_invalid.empty());
    setenv("VITRIOL_PREFILL_CHUNK_WHEN_DECODE", "-5", 1);
    CHECK(Knobs::from_env().prefill_chunk_when_decode == 0);
    CHECK(Knobs::from_env().prefill_chunk_when_decode_invalid == "-5");
    unsetenv("VITRIOL_PREFILL_CHUNK_WHEN_DECODE");

    unsetenv("VITRIOL_PREFILL_ITER_TARGET_MS");
    CHECK(Knobs::from_env().prefill_iter_target_ms == 0);
    setenv("VITRIOL_PREFILL_ITER_TARGET_MS", "200", 1);
    CHECK(Knobs::from_env().prefill_iter_target_ms == 200);
    CHECK(Knobs::from_env().prefill_iter_target_ms_invalid.empty());
    setenv("VITRIOL_PREFILL_ITER_TARGET_MS", "60001", 1);
    CHECK(Knobs::from_env().prefill_iter_target_ms == 0);
    CHECK(Knobs::from_env().prefill_iter_target_ms_invalid == "60001");
    unsetenv("VITRIOL_PREFILL_ITER_TARGET_MS");

    unsetenv("VITRIOL_ADAPTIVE_THERMAL_GUARD_C");
    CHECK(Knobs::from_env().adaptive_thermal_guard_c == 0);
    setenv("VITRIOL_ADAPTIVE_THERMAL_GUARD_C", "85", 1);
    CHECK(Knobs::from_env().adaptive_thermal_guard_c == 85);
    CHECK(Knobs::from_env().adaptive_thermal_guard_c_invalid.empty());
    setenv("VITRIOL_ADAPTIVE_THERMAL_GUARD_C", "91", 1);
    CHECK(Knobs::from_env().adaptive_thermal_guard_c == 0);
    CHECK(Knobs::from_env().adaptive_thermal_guard_c_invalid == "91");
    setenv("VITRIOL_ADAPTIVE_THERMAL_GUARD_C", "abc", 1);
    CHECK(Knobs::from_env().adaptive_thermal_guard_c_invalid == "abc");
    unsetenv("VITRIOL_ADAPTIVE_THERMAL_GUARD_C");

    unsetenv("VITRIOL_PERF_TRACE");
    CHECK(Knobs::from_env().perf_trace == false);
    setenv("VITRIOL_PERF_TRACE", "1", 1);
    CHECK(Knobs::from_env().perf_trace == true);
    setenv("VITRIOL_PERF_TRACE", "0", 1);
    CHECK(Knobs::from_env().perf_trace == false);
    unsetenv("VITRIOL_PERF_TRACE");

    in.n_ctx                                 = 100000;  // < 2 * 184320
    k.ckpt_ring_max_mib                      = 0;
    k.responses_namespace_budget_bytes       = 128 * 1024 * 1024;
    in.split["devices"][0]["sm_cap_applied"] = false;
    const json bad                           = vitriol_runtime::runtime_manifest(in, k);
    CHECK(bad["ok"] == false);
    bool saw_pool = false, saw_ring = false, saw_ns = false, saw_cap = false;
    for (const auto & c : bad["checks"]) {
        const std::string id = c["id"].get<std::string>();
        if (id == "pool_cells" && c["ok"] == false) {
            saw_pool = true;
        }
        if (id == "ckpt_ring" && c["ok"] == false) {
            saw_ring = true;
        }
        if (id == "namespace_budget" && c["ok"] == false) {
            saw_ns = true;
        }
        if (id == "sm_cap" && c["ok"] == false) {
            saw_cap = true;
        }
    }
    CHECK(saw_pool && saw_ring && saw_ns && saw_cap);
    k.prefill_chunk_when_decode         = 64;
    k.prefill_chunk_when_decode_invalid = "bad";
    k.prefill_iter_target_ms            = 200;
    k.prefill_iter_target_ms_invalid    = "bad";
    k.adaptive_thermal_guard_c          = 85;
    k.adaptive_thermal_guard_c_invalid  = "bad";
    k.perf_trace                        = true;
    const json bad_knob                 = vitriol_runtime::runtime_manifest(valid_input(), k);
    CHECK(bad_knob["runtime"]["perf_trace"] == true);
    bool saw_knob = false, saw_target = false, saw_guard = false;
    for (const auto & c : bad_knob["checks"]) {
        if (c["id"] == "prefill_chunk_when_decode_env" && c["ok"] == false) {
            saw_knob = true;
        }
        if (c["id"] == "prefill_iter_target_ms_env" && c["ok"] == false) {
            saw_target = true;
        }
        if (c["id"] == "adaptive_thermal_guard_c_env" && c["ok"] == false) {
            saw_guard = true;
        }
    }
    CHECK(saw_knob);
    CHECK(saw_target);
    CHECK(saw_guard);
    CHECK(bad_knob["runtime"]["adaptive_thermal_guard_c"] == 85);

    if (failures) {
        std::cerr << failures << " failure(s)\n";
        return 1;
    }
    std::cout << "test-vitriol-runtime: PASS\n";
    return 0;
}
