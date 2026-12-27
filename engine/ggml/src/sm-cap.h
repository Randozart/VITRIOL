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

// VITRIOL dream engine (2026-12-27, gc-split plan): parse VITRIOL_PREFILL_GC_SM.
// Integer green-context SM partition for prefill ubatches on an uncapped card
// (prefill chunk runs on the partition, decode stays on the full context).
//   ""        -> 0 (off)
//   "22"      -> 22
//   "22,0"    -> per physical-device index; missing entries default to 0
// Integer only (no leading zeros, no fractions, no signs, no non-numeric
// tails); a bad token is ignored (0) and counted in *n_bad. Values are raw
// SM counts; the CUDA layer clamps them to the device's valid partition
// range (min partition size .. total - min partition size).
static inline int vitriol_prefill_gc_sm_parse(const char * env_str, int * sm, int n, int * n_bad) {
    for (int i = 0; i < n; ++i) {
        sm[i] = 0;
    }
    if (n_bad != nullptr) {
        *n_bad = 0;
    }
    if (env_str == nullptr || env_str[0] == '\0') {
        return 0;
    }
    const bool   per_device = std::strchr(env_str, ',') != nullptr;
    const char * cursor     = env_str;
    int          idx        = 0;
    while (idx < n) {
        while (*cursor == ' ' || *cursor == '\t' || *cursor == ',') {
            ++cursor;
        }
        if (*cursor == '\0') {
            break;
        }
        int  value  = 0;
        int  digits = 0;
        bool ok     = true;
        while (*cursor >= '0' && *cursor <= '9') {
            value = value * 10 + (*cursor - '0');
            if (value > 4096) {
                ok = false;  // overflow guard; keep consuming
            }
            ++digits;
            ++cursor;
        }
        // strict: no leading zero, no fraction, no sign, no trailing junk
        if (digits == 0 || (digits > 1 && *(cursor - digits) == '0') || *cursor != '\0' && *cursor != ',') {
            ok = false;
        }
        if (!ok) {
            if (n_bad != nullptr) {
                ++*n_bad;
            }
            value = 0;
            while (*cursor != '\0' && *cursor != ',') {
                ++cursor;
            }
        }
        if (per_device) {
            sm[idx] = value;
        } else {
            for (int i = 0; i < n; ++i) {
                sm[i] = value;
            }
        }
        ++idx;
        if (*cursor == ',') {
            ++cursor;
        }
    }
    return 0;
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
