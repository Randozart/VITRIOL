#include "../tools/server/slot-log.h"
#include "testing.h"

#include <cstdint>

static void test_knobs(testing & t) {
    t.test("defaults", [&](testing & t) {
        const auto k = vitriol_slot_log_knobs_from_env(nullptr, nullptr, nullptr, nullptr);
        t.assert_true("pp interval 5s", k.pp_interval_us == 5000 * 1000);
        t.assert_true("pp step 0.10", k.pp_step == 0.10);
        t.assert_true("tg interval 5s", k.tg_interval_us == 5000 * 1000);
    });
    t.test("explicit", [&](testing & t) {
        const auto k = vitriol_slot_log_knobs_from_env("2500", "0.25", "7000", nullptr);
        t.assert_true("pp interval", k.pp_interval_us == 2500 * 1000);
        t.assert_true("pp step", k.pp_step == 0.25);
        t.assert_true("tg interval", k.tg_interval_us == 7000 * 1000);
    });
    t.test("zero_off", [&](testing & t) {
        const auto k = vitriol_slot_log_knobs_from_env("0", "0", "0", nullptr);
        t.assert_true("pp interval off", k.pp_interval_us == 0);
        t.assert_true("pp step off", k.pp_step == 0.0);
        t.assert_true("tg interval off", k.tg_interval_us == 0);
    });
    t.test("negative_and_bad", [&](testing & t) {
        const auto k = vitriol_slot_log_knobs_from_env("-5", "-0.2", "-1", nullptr);
        t.assert_true("neg pp interval clamps", k.pp_interval_us == 0);
        t.assert_true("neg pp step off", k.pp_step == 0.0);
        t.assert_true("neg tg interval clamps", k.tg_interval_us == 0);
    });
    t.test("full_mode", [&](testing & t) {
        const auto k = vitriol_slot_log_knobs_from_env("5000", "0.10", "5000", "full");
        t.assert_true("full pp per-iteration", k.pp_interval_us == 0);
        t.assert_true("full pp step off", k.pp_step == 0.0);
        t.assert_true("full tg legacy 3s", k.tg_interval_us == 3000 * 1000);
    });
    t.test("unknown_mode_is_throttled", [&](testing & t) {
        const auto k = vitriol_slot_log_knobs_from_env("5000", "0.10", "5000", "something");
        t.assert_true("throttled default", k.pp_interval_us == 5000 * 1000 && k.tg_interval_us == 5000 * 1000);
    });
}

static void test_should_emit(testing & t) {
    const int64_t iv = 5000 * 1000;

    t.test("first_emits", [&](testing & t) {
        t.assert_true("last 0 emits", vitriol_slot_log_should_emit(1000, 0, 0.0, -1.0, iv, 0.10));
        t.assert_true("last negative emits", vitriol_slot_log_should_emit(1000, -5, 0.5, 0.4, iv, 0.10));
    });
    t.test("interval", [&](testing & t) {
        t.assert_true("suppressed inside interval",
                      !vitriol_slot_log_should_emit(1000 + iv - 1, 1000, 0.01, 0.0, iv, 0.10));
        t.assert_true("emits at boundary", vitriol_slot_log_should_emit(1000 + iv, 1000, 0.01, 0.0, iv, 0.10));
        t.assert_true("emits after boundary", vitriol_slot_log_should_emit(1000 + iv + 1, 1000, 0.01, 0.0, iv, 0.10));
    });
    t.test("step", [&](testing & t) {
        t.assert_true("emits on step advance", vitriol_slot_log_should_emit(2000, 1000, 0.10, 0.0, iv, 0.10));
        t.assert_true("suppressed below step", !vitriol_slot_log_should_emit(2000, 1000, 0.09, 0.0, iv, 0.10));
        t.assert_true("step 0 disables", !vitriol_slot_log_should_emit(2000, 1000, 0.50, 0.0, iv, 0.0));
        t.assert_true("backwards progress suppressed", !vitriol_slot_log_should_emit(2000, 1000, 0.05, 0.30, iv, 0.10));
    });
    t.test("completion_always", [&](testing & t) {
        t.assert_true("progress 1.0 emits", vitriol_slot_log_should_emit(2000, 1000, 1.0, 0.0, iv, 0.10));
        t.assert_true("progress 1.0 with zero step emits", vitriol_slot_log_should_emit(2000, 1000, 1.0, 0.9, iv, 0.0));
    });
    t.test("disabled_interval", [&](testing & t) {
        t.assert_true("interval 0 emits every time", vitriol_slot_log_should_emit(2000, 1000, 0.0, 0.0, 0, 0.10));
    });
}

int main(int argc, char ** argv) {
    testing t;
    if (argc > 1) {
        t.set_filter(argv[1]);
    }
    t.test("knobs", test_knobs);
    t.test("should_emit", test_should_emit);
    return t.summary();
}
