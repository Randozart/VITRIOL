// CPU-only tests for the additive GET /runtime manifest builder (schema 1).
#include "vitriol-runtime-manifest.h"

#include <iostream>

using vitriol_runtime::json;
using vitriol_runtime::Knobs;
using vitriol_runtime::ManifestInput;

static int failures = 0;
#define CHECK(cond) do { if (!(cond)) { std::cerr << "FAIL line " << __LINE__ << ": " #cond "\n"; ++failures; } } while (0)

static ManifestInput valid_input() {
    ManifestInput in;
    in.build_info = "b1-test";
    in.model_file = "/models/secret-dir/model.gguf";
    in.model_desc = "test model";
    in.model_ftype = "Q4_0";
    in.model_n_ctx_train = 8192;
    in.model_n_embd_inp = 2048;
    in.model_n_params = 123;
    in.model_size = 456;
    in.n_ctx = 368640;
    in.n_parallel = 2;
    in.slot_window = 184320;
    in.kv_unified = true;
    in.kv_unified_per_slot = 184320;
    in.cache_type_k = "q4_0";
    in.cache_type_v = "q4_0";
    in.flash_attn = true;
    in.n_ubatch = 256;
    in.n_ctx_checkpoints = 8;
    in.checkpoint_min_step = 8192;
    in.cache_ram_mib = 2048;
    in.split = json{
        { "n_phys_layers", 24 },
        { "devices", json::array({ json{
            { "device", 0 }, { "sm_cap_requested", 0.65 }, { "sm_cap_effective", 0.65 },
            { "sm_cap_applied", true }, { "sm_cap_target_sms", 18 }, { "sm_cap_total_sms", 28 },
        } }) },
    };
    in.pipeline_enabled = false;
    in.pipeline_reason = "single_device";
    return in;
}

int main() {
    Knobs k;
    ManifestInput in = valid_input();
    const json m = vitriol_runtime::runtime_manifest(in, k);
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

    in.n_ctx = 100000;  // < 2 * 184320
    k.ckpt_ring_max_mib = 0;
    k.responses_namespace_budget_bytes = 128 * 1024 * 1024;
    in.split["devices"][0]["sm_cap_applied"] = false;
    const json bad = vitriol_runtime::runtime_manifest(in, k);
    CHECK(bad["ok"] == false);
    bool saw_pool = false, saw_ring = false, saw_ns = false, saw_cap = false;
    for (const auto & c : bad["checks"]) {
        const std::string id = c["id"].get<std::string>();
        if (id == "pool_cells" && c["ok"] == false) saw_pool = true;
        if (id == "ckpt_ring" && c["ok"] == false) saw_ring = true;
        if (id == "namespace_budget" && c["ok"] == false) saw_ns = true;
        if (id == "sm_cap" && c["ok"] == false) saw_cap = true;
    }
    CHECK(saw_pool && saw_ring && saw_ns && saw_cap);

    if (failures) {
        std::cerr << failures << " failure(s)\n";
        return 1;
    }
    std::cout << "test-vitriol-runtime: PASS\n";
    return 0;
}
