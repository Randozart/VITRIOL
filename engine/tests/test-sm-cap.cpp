#include "../ggml/src/sm-cap.h"
#include "testing.h"

#include <cmath>

static bool near(float a, float b) {
    return std::fabs(a - b) < 1e-6f;
}

static void test_parse(testing & t) {
    t.test("empty_defaults_uncapped", [&](testing & t) {
        float caps[4] = {};
        t.assert_true("bad 0", vitriol_sm_cap_parse(nullptr, caps, 4) == 0);
        for (float c : caps) {
            t.assert_true("uncapped", near(c, 1.0f));
        }
        t.assert_true("empty string 0", vitriol_sm_cap_parse("", caps, 4) == 0);
        t.assert_true("still uncapped", near(caps[0], 1.0f));
    });
    t.test("single_value_all_devices", [&](testing & t) {
        float caps[3] = {};
        t.assert_true("valid single", vitriol_sm_cap_parse("0.65", caps, 3) == 0);
        for (float c : caps) {
            t.assert_true("all 0.65", near(c, 0.65f));
        }
    });
    t.test("comma_list_per_device", [&](testing & t) {
        float caps[4] = {};
        t.assert_true("valid list", vitriol_sm_cap_parse("0.65,1.0", caps, 4) == 0);
        t.assert_true("dev0 0.65", near(caps[0], 0.65f));
        t.assert_true("dev1 1.0", near(caps[1], 1.0f));
        t.assert_true("dev2 default 1.0", near(caps[2], 1.0f));
        t.assert_true("dev3 default 1.0", near(caps[3], 1.0f));
    });
    t.test("spaces_and_empty_tokens", [&](testing & t) {
        float caps[3] = {};
        t.assert_true("valid spaced", vitriol_sm_cap_parse(" 0.5 , , 0.25 ", caps, 3) == 0);
        t.assert_true("dev0", near(caps[0], 0.5f));
        t.assert_true("dev1", near(caps[1], 0.25f));
        t.assert_true("dev2", near(caps[2], 1.0f));
    });
    t.test("invalid_entries_counted_and_uncapped", [&](testing & t) {
        float caps[3] = {};
        t.assert_true("three bad", vitriol_sm_cap_parse("-0.2,abc,1.5", caps, 3) == 3);
        for (float c : caps) {
            t.assert_true("invalid stays uncapped", near(c, 1.0f));
        }
        t.assert_true("single invalid", vitriol_sm_cap_parse("2.0", caps, 3) == 1);
        t.assert_true("single invalid uncapped", near(caps[0], 1.0f));
    });
}

// VITRIOL dream engine (gc-split, 2026-12-27): VITRIOL_PREFILL_GC_SM parsing.
static void test_prefill_gc_sm_parse(testing & t) {
    t.test("off_by_default", [&](testing & t) {
        int sm[4] = { -1, -1, -1, -1 };
        int bad   = 99;
        t.assert_true("unset 0", vitriol_prefill_gc_sm_parse(nullptr, sm, 4, &bad) == 0 && bad == 0);
        t.assert_true("all off", sm[0] == 0 && sm[1] == 0 && sm[2] == 0 && sm[3] == 0);
        t.assert_true("empty 0", vitriol_prefill_gc_sm_parse("", sm, 4, &bad) == 0);
    });
    t.test("single_value_all_devices", [&](testing & t) {
        int sm[4] = {};
        int bad   = 99;
        t.assert_true("valid", vitriol_prefill_gc_sm_parse("22", sm, 4, &bad) == 0 && bad == 0);
        t.assert_true("all 22", sm[0] == 22 && sm[1] == 22 && sm[2] == 22 && sm[3] == 22);
    });
    t.test("per_device_list", [&](testing & t) {
        int sm[4] = {};
        int bad   = 99;
        t.assert_true("valid list", vitriol_prefill_gc_sm_parse("22,0", sm, 4, &bad) == 0 && bad == 0);
        t.assert_true("dev0 22", sm[0] == 22);
        t.assert_true("dev1 0", sm[1] == 0);
        t.assert_true("dev2 default off", sm[2] == 0);
        t.assert_true("dev3 default off", sm[3] == 0);
    });
    t.test("strict_rejects_non_integer", [&](testing & t) {
        int sm[3] = {};
        int bad   = 99;
        t.assert_true("fraction", vitriol_prefill_gc_sm_parse("6.5", sm, 3, &bad) == 0 && bad == 1 && sm[0] == 0);
        t.assert_true("leading zero", vitriol_prefill_gc_sm_parse("022", sm, 3, &bad) == 0 && bad == 1 && sm[0] == 0);
        t.assert_true("negative", vitriol_prefill_gc_sm_parse("-4", sm, 3, &bad) == 0 && bad == 1 && sm[0] == 0);
        t.assert_true("trailing junk", vitriol_prefill_gc_sm_parse("22x", sm, 3, &bad) == 0 && bad == 1 && sm[0] == 0);
    });
    t.test("zero_is_valid_explicit_off", [&](testing & t) {
        int sm[3] = {};
        int bad   = 99;
        t.assert_true("0 ok", vitriol_prefill_gc_sm_parse("0", sm, 3, &bad) == 0 && bad == 0 && sm[0] == 0);
    });
}

int main(int argc, char ** argv) {
    testing t;
    if (argc > 1) {
        t.set_filter(argv[1]);
    }
    t.test("parse", test_parse);
    t.test("prefill_gc_sm_parse", test_prefill_gc_sm_parse);
    return t.summary();
}
