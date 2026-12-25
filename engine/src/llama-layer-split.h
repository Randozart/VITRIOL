// Looped-arch layer split helpers (plan 1450 R1).
//
// Pure, header-only functions so the device mapping can be unit-tested without
// loading a model. `llama_model_base::load_tensors` uses them for both the
// physical weight slots and the logical execution/KV visit slots.

#pragma once

#include <algorithm>
#include <cstddef>

// Device index for a split slot in [0, n_slots).
// split_bounds are cumulative fractions in (0, 1] (as built in load_tensors);
// the mapping matches the historical `upper_bound(splits, slot / n_slots)`.
static inline int llama_layer_split_device(int slot, int n_slots, const float * split_bounds, size_t n_devices) {
    if (n_devices == 0 || n_slots <= 0 || split_bounds == nullptr) {
        return 0;
    }
    const int     clamped = std::clamp(slot, 0, n_slots - 1);
    const float   frac    = float(clamped) / float(n_slots);
    const float * it      = std::upper_bound(split_bounds, split_bounds + n_devices, frac);
    return std::min(int(it - split_bounds), int(n_devices) - 1);
}

// Slot of a logical visit: its physical layer index. Mirrors
// llama_hparams::loop_layer (identity when not looped) and clamps to the
// physical weight table so phantom repeat slots never index past it.
static inline int llama_layer_split_visit_slot(int visit,
                                               int n_layer_all,
                                               int n_layer_phys,
                                               int loop_n_pass,
                                               int loop_core_start,
                                               int loop_core_end) {
    int       phys   = visit;
    const int n_core = loop_core_end - loop_core_start;
    if (loop_n_pass > 1 && n_core > 0) {
        const int extra = (loop_n_pass - 1) * n_core;
        if (visit < loop_core_start) {
            phys = visit;
        } else if (visit < loop_core_start + loop_n_pass * n_core) {
            phys = loop_core_start + (visit - loop_core_start) % n_core;
        } else {
            phys = visit - extra;
        }
    }
    const int max_slot = std::max(0, std::min(n_layer_all, n_layer_phys) - 1);
    return std::clamp(phys, 0, max_slot);
}
