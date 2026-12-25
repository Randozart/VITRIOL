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

int main(int argc, char ** argv) {
    testing t;
    if (argc > 1) {
        t.set_filter(argv[1]);
    }
    t.test("parse", test_parse);
    return t.summary();
}
