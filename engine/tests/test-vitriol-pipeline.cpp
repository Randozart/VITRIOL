// CPU-only truth table for the pure pipeline-parallel decision helper.
#include "vitriol-pipeline.h"

#include <iostream>

using namespace vitriol_runtime;

static int failures = 0;
static void check(bool cond, const char * what) {
    if (!cond) {
        std::cerr << "FAIL: " << what << "\n";
        ++failures;
    }
}

int main() {
    PipelineInputs split;
    split.env_enabled = true;
    split.n_devices = 2;
    split.n_gpu_layers = 99;
    split.n_layer_all = 24;
    split.layer_split = true;
    split.offload_kqv = true;
    split.tensor_overrides = false;
    split.backend_async_events = true;
    auto d = decide_pipeline(split);
    check(d.enabled && d.reason == PipelineReason::Enabled, "split default enabled");

    PipelineInputs single = split;
    single.n_devices = 1;
    d = decide_pipeline(single);
    check(!d.enabled && d.reason == PipelineReason::SingleDevice, "per-card single device disabled");

    PipelineInputs env_off = split;
    env_off.env_enabled = false;
    d = decide_pipeline(env_off);
    check(!d.enabled && d.reason == PipelineReason::EnvDisabled, "env 0 disables");

    PipelineInputs not_layer = split;
    not_layer.layer_split = false;
    d = decide_pipeline(not_layer);
    check(!d.enabled && d.reason == PipelineReason::NotLayerSplit, "row split disables");

    PipelineInputs partial = split;
    partial.n_gpu_layers = 12;
    d = decide_pipeline(partial);
    check(!d.enabled && d.reason == PipelineReason::NotAllLayersOffloaded, "partial offload disables");

    PipelineInputs cpu_kv = split;
    cpu_kv.offload_kqv = false;
    d = decide_pipeline(cpu_kv);
    check(!d.enabled && d.reason == PipelineReason::KvOffloadDisabled, "kv cpu disables");

    PipelineInputs overrides = split;
    overrides.tensor_overrides = true;
    d = decide_pipeline(overrides);
    check(!d.enabled && d.reason == PipelineReason::TensorOverrides, "tensor overrides disable");

    PipelineInputs no_async = split;
    no_async.backend_async_events = false;
    d = decide_pipeline(no_async);
    check(!d.enabled && d.reason == PipelineReason::BackendNoAsyncEvents, "missing async/events disables");

    check(std::string(pipeline_reason_name(PipelineReason::SingleDevice)) == "single_device",
          "reason string stable");
    if (failures) {
        std::cerr << failures << " failure(s)\n";
        return 1;
    }
    std::cout << "test-vitriol-pipeline: PASS\n";
    return 0;
}
