// Per-device VITRIOL_GPU_SM_CAP parsing (plan 1450 C2).
//
// Pure, header-only so the parsing can be unit tested without CUDA.
//   "0.65"        -> 0.65 on every device (legacy single value)
//   "0.65,1.0"    -> per physical-device index; missing entries default to 1.0

#pragma once

#include <cstdlib>
#include <cstring>

// Advance to the next comma-separated token of the cap list; false at end.
static inline bool vitriol_sm_cap_next_token(const char *& cursor, double & value) {
    while (*cursor == ' ' || *cursor == '\t' || *cursor == ',') {
        ++cursor;
    }
    if (*cursor == '\0') {
        return false;
    }
    char * end = nullptr;
    value      = std::strtod(cursor, &end);
    if (end == cursor) {
        value = -1.0;  // unparseable token: mark invalid and skip to the next separator
        while (*cursor != '\0' && *cursor != ',') {
            ++cursor;
        }
        return true;
    }
    cursor = end;
    return true;
}

// Fill caps[0..n-1] from env (nullptr / empty -> all 1.0). Returns the number
// of invalid/out-of-range entries (entries stay at 1.0 for those).
static inline int vitriol_sm_cap_parse(const char * env, float * caps, int n) {
    for (int i = 0; i < n; ++i) {
        caps[i] = 1.0f;
    }
    if (env == nullptr || env[0] == '\0') {
        return 0;
    }
    const bool   per_device = std::strchr(env, ',') != nullptr;
    const char * cursor     = env;
    double       token      = 1.0;
    int          idx        = 0;
    int          bad        = 0;
    while (idx < n && vitriol_sm_cap_next_token(cursor, token)) {
        const bool ok = token > 0.0 && token <= 1.0;
        if (!ok) {
            ++bad;
        }
        const float cap = ok ? (float) token : 1.0f;
        if (per_device) {
            caps[idx] = cap;
        } else {
            for (int i = 0; i < n; ++i) {
                caps[i] = cap;
            }
        }
        ++idx;
    }
    return bad;
}
