#pragma once

// Pure decision helper for VITRIOL split pipeline-parallel scheduling.
// Keeps the llama-context constructor branch logic testable and exposes a
// single reason string for logs and the /runtime contract.

namespace vitriol_runtime {

enum class PipelineReason {
    Enabled,
    EnvDisabled,
    SingleDevice,
    NotAllLayersOffloaded,
    NotLayerSplit,
    KvOffloadDisabled,
    TensorOverrides,
    BackendNoAsyncEvents,
};

struct PipelineInputs {
    bool env_enabled         = true;
    int  n_devices           = 1;
    int  n_gpu_layers        = 0;
    int  n_layer_all         = 0;
    bool layer_split         = false;
    bool offload_kqv         = true;
    bool tensor_overrides    = false;
    bool backend_async_events = true;
};

struct PipelineDecision {
    bool           enabled = false;
    PipelineReason reason  = PipelineReason::SingleDevice;
};

inline const char * pipeline_reason_name(PipelineReason reason) {
    switch (reason) {
        case PipelineReason::Enabled:                return "enabled";
        case PipelineReason::EnvDisabled:            return "env_disabled";
        case PipelineReason::SingleDevice:           return "single_device";
        case PipelineReason::NotAllLayersOffloaded:  return "not_all_layers_offloaded";
        case PipelineReason::NotLayerSplit:          return "not_layer_split";
        case PipelineReason::KvOffloadDisabled:      return "kv_offload_disabled";
        case PipelineReason::TensorOverrides:        return "tensor_overrides";
        case PipelineReason::BackendNoAsyncEvents:   return "backend_no_async_events";
    }
    return "unknown";
}

inline PipelineDecision decide_pipeline(const PipelineInputs & in) {
    if (!in.env_enabled) {
        return { false, PipelineReason::EnvDisabled };
    }
    if (in.n_devices <= 1) {
        return { false, PipelineReason::SingleDevice };
    }
    if (in.n_gpu_layers <= in.n_layer_all) {
        return { false, PipelineReason::NotAllLayersOffloaded };
    }
    if (!in.layer_split) {
        return { false, PipelineReason::NotLayerSplit };
    }
    if (!in.offload_kqv) {
        return { false, PipelineReason::KvOffloadDisabled };
    }
    if (in.tensor_overrides) {
        return { false, PipelineReason::TensorOverrides };
    }
    if (!in.backend_async_events) {
        return { false, PipelineReason::BackendNoAsyncEvents };
    }
    return { true, PipelineReason::Enabled };
}

}  // namespace vitriol_runtime
