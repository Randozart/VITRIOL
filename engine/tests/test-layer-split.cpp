#include "../src/llama-layer-split.h"
#include "testing.h"

#include <vector>

static void test_split_device(testing & t) {
    t.test("inkling2_12_13_boundary", [&](testing & t) {
        // raw tensor_split 12,13 over 24 physical layers + 1 output slot = 25 slots
        const std::vector<float> bounds = { 12.0f / 25.0f, 1.0f };
        for (int slot = 0; slot < 25; ++slot) {
            const int expected = slot < 12 ? 0 : 1;
            t.assert_true("slot maps to expected device",
                          llama_layer_split_device(slot, 25, bounds.data(), bounds.size()) == expected);
        }
        t.assert_true("output slot on device 1", llama_layer_split_device(24, 25, bounds.data(), bounds.size()) == 1);
    });
    t.test("non_looped_identity", [&](testing & t) {
        // 48 layers + output = 49 slots, -ts 24,25 -> 24/49 boundary
        const std::vector<float> bounds = { 24.0f / 49.0f, 1.0f };
        for (int slot = 0; slot < 49; ++slot) {
            const int expected = slot < 24 ? 0 : 1;
            t.assert_true("identity slot device",
                          llama_layer_split_device(slot, 49, bounds.data(), bounds.size()) == expected);
        }
    });
    t.test("three_devices_and_clamps", [&](testing & t) {
        const std::vector<float> bounds = { 0.3f, 0.6f, 1.0f };
        t.assert_true("slot 0 dev0", llama_layer_split_device(0, 10, bounds.data(), 3) == 0);
        t.assert_true("slot 2 dev0", llama_layer_split_device(2, 10, bounds.data(), 3) == 0);
        t.assert_true("slot 3 dev1", llama_layer_split_device(3, 10, bounds.data(), 3) == 1);
        t.assert_true("slot 6 dev2", llama_layer_split_device(6, 10, bounds.data(), 3) == 2);
        t.assert_true("negative clamps to first", llama_layer_split_device(-5, 10, bounds.data(), 3) == 0);
        t.assert_true("too large clamps to last", llama_layer_split_device(99, 10, bounds.data(), 3) == 2);
        t.assert_true("no devices", llama_layer_split_device(1, 10, bounds.data(), 0) == 0);
        t.assert_true("single device", llama_layer_split_device(7, 10, bounds.data(), 1) == 0);
        t.assert_true("null bounds", llama_layer_split_device(1, 10, nullptr, 2) == 0);
    });
}

static void test_visit_slots(testing & t) {
    t.test("inkling2_loop_visits", [&](testing & t) {
        // hparams: n_layer_all=48, n_layer_phys=24, loop_n_pass=3, core [6,18)
        constexpr int n_all  = 48;
        constexpr int n_phys = 24;
        for (int visit = 0; visit < n_all; ++visit) {
            int expected;
            if (visit < 18) {
                expected = visit;
            } else if (visit < 42) {
                expected = 6 + (visit - 18) % 12;
            } else {
                expected = visit - 24;
            }
            t.assert_true("visit -> physical layer",
                          llama_layer_split_visit_slot(visit, n_all, n_phys, 3, 6, 18) == expected);
            t.assert_true("physical slot is in range",
                          llama_layer_split_visit_slot(visit, n_all, n_phys, 3, 6, 18) >= 0 &&
                              llama_layer_split_visit_slot(visit, n_all, n_phys, 3, 6, 18) < n_phys);
        }
        t.assert_true("non-loop degrades to identity", llama_layer_split_visit_slot(7, 8, 8, 1, 0, 0) == 7);
    });
    t.test("inkling2_work_balance", [&](testing & t) {
        // -ts 12,13 -> device 0 physical 0..11, device 1 physical 12..23 (+ output)
        const std::vector<float> bounds         = { 12.0f / 25.0f, 1.0f };
        int                      visits[2]      = { 0, 0 };
        int                      full_visits[2] = { 0, 0 };
        int                      phys_seen[2]   = { 0, 0 };
        bool                     seen[24]       = { false };
        for (int visit = 0; visit < 48; ++visit) {
            const int phys = llama_layer_split_visit_slot(visit, 48, 24, 3, 6, 18);
            const int dev  = llama_layer_split_device(phys, 25, bounds.data(), bounds.size());
            visits[dev]++;
            if (!seen[phys]) {
                seen[phys] = true;
                phys_seen[dev]++;
            }
            // full-attention visits per sliding_window_pattern [1,1,1,1,1,0]x8
            if (visit % 6 == 5) {
                full_visits[dev]++;
            }
        }
        t.assert_true("24 visits per device", visits[0] == 24 && visits[1] == 24);
        t.assert_true("12 physical layers per device", phys_seen[0] == 12 && phys_seen[1] == 12);
        t.assert_true("4 full-attention visits per device", full_visits[0] == 4 && full_visits[1] == 4);
    });
}

int main(int argc, char ** argv) {
    testing t;
    if (argc > 1) {
        t.set_filter(argv[1]);
    }
    t.test("split_device", test_split_device);
    t.test("visit_slots", test_visit_slots);
    return t.summary();
}
