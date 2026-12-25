// Per-slot progress-log throttle helpers (2026-12-25, plan 1410 W1).
//
// Pure, dependency-free helpers so the cadence policy can be unit tested
// without a server or a model. The server keeps emitting the same line shapes
// (parsers/gauges depend on them); only the cadence changes.

#pragma once

#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>

// Cadence knobs for the per-slot telemetry lines.
//   pp_interval_us: minimum spacing between `prompt processing, ...` lines (0 = off)
//   pp_step:        minimum progress advance that forces a line (0 = off)
//   tg_interval_us: minimum spacing between `n_gen = ...` lines (0 = off)
struct vitriol_slot_log_knobs {
    int64_t pp_interval_us = 5000 * 1000;
    double  pp_step        = 0.10;
    int64_t tg_interval_us = 5000 * 1000;
};

// Non-negative millisecond env value as microseconds (missing or invalid -> fallback).
static inline int64_t vitriol_slot_log_ms_to_us(const char * value, int64_t fallback_ms) {
    if (value == nullptr || value[0] == '\0') {
        return fallback_ms * 1000;
    }
    const int ms = std::atoi(value);
    return (int64_t) (ms > 0 ? ms : 0) * 1000;
}

// Parse the progress-step fraction (must be finite and > 0, else disabled).
static inline double vitriol_slot_log_step(const char * value, double fallback) {
    if (value == nullptr || value[0] == '\0') {
        return fallback;
    }
    const double s = std::atof(value);
    return (s > 0.0 && std::isfinite(s)) ? s : 0.0;
}

// Parses the environment-driven cadence knobs.
//   pp_ms:   VITRIOL_LOG_PP_INTERVAL_MS (default 5000; 0 disables the time throttle)
//   pp_step: VITRIOL_LOG_PP_STEP (default 0.10; 0 disables the progress-step trigger)
//   tg_ms:   VITRIOL_LOG_TG_INTERVAL_MS (default 5000; 0 disables the time throttle)
//   mode:    VITRIOL_LOG_TIMING_MODE; "full" restores the legacy cadence
//            (every prompt iteration, 3 s decode lines), anything else is throttled.
static inline vitriol_slot_log_knobs vitriol_slot_log_knobs_from_env(const char * pp_ms_s,
                                                                     const char * pp_step_s,
                                                                     const char * tg_ms_s,
                                                                     const char * mode_s) {
    vitriol_slot_log_knobs k;
    if (mode_s != nullptr && std::strcmp(mode_s, "full") == 0) {
        k.pp_interval_us = 0;
        k.pp_step        = 0.0;
        k.tg_interval_us = 3000 * 1000;
        return k;
    }
    k.pp_interval_us = vitriol_slot_log_ms_to_us(pp_ms_s, 5000);
    k.pp_step        = vitriol_slot_log_step(pp_step_s, 0.10);
    k.tg_interval_us = vitriol_slot_log_ms_to_us(tg_ms_s, 5000);
    return k;
}

// True when a throttled per-slot telemetry line should be emitted.
//   last_us <= 0       -> first emission of the request
//   interval_us <= 0   -> throttle disabled (legacy per-iteration)
//   progress >= 1.0    -> completion always lands
//   elapsed >= interval -> periodic heartbeat
//   advance >= step    -> progress step trigger
static inline bool vitriol_slot_log_should_emit(int64_t now_us,
                                                int64_t last_us,
                                                double  progress,
                                                double  last_pct,
                                                int64_t interval_us,
                                                double  step) {
    if (last_us <= 0 || interval_us <= 0) {
        return true;
    }
    if (progress >= 1.0 - 1e-9) {
        return true;
    }
    if (now_us - last_us >= interval_us) {
        return true;
    }
    if (step > 0.0 && progress - last_pct >= step - 1e-9) {
        return true;
    }
    return false;
}
