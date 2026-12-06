// Bitwise batch-invariance probe for MUL_MAT (one column vs four columns).
//
// Motivation: greedy MTP speculation on Kintsugi-27B diverges from a no-draft run on a 0.0066-logit
// near-tie, and the acceptance predicate is already proven exact. The question is whether evaluating
// the SAME row inside a 4-column batch yields bit-identical results to evaluating it alone.
// test-backend-ops compares against the CPU within a tolerance and cannot answer that.
//
// The probe runs a shape x weight-type matrix. Shapes include the model's real GDN tensors, because
// the synthetic 4096x256 case is not what the engine actually multiplies:
//   synthetic              4096 x 256   (baseline)
//   gdn alpha/beta         5120 x  48   F16 in Kintsugi-27B-12G.gguf
//   gdn conv1d            10240 x   4   F32 in Kintsugi-27B-12G.gguf
//
// It is a PROBE, not a gate: it reports the current state and exits 0.
//   build/bin/test-matvec-batch-invariance [device-substring]     e.g. CUDA0, CPU
//   GGML_CUDA_BATCH_INVARIANT=1 build/bin/test-matvec-batch-invariance CUDA0
//
// Findings are recorded in BUGS.md (entry 2) and the one-engine plan.

#include "ggml.h"
#include "ggml-alloc.h"
#include "ggml-backend.h"

#include <cmath>
#include <cstdio>
#include <cstring>
#include <vector>

#ifdef NDEBUG
#undef NDEBUG
#endif
#include <cassert>

static uint32_t lcg_state = 12345;
static float frand() {
    lcg_state = lcg_state * 1664525u + 1013904223u;
    return (float) ((lcg_state >> 8) & 0xFFFF) / 65535.0f - 0.5f;
}

struct probe_shape {
    int         K;
    int         N;
    const char * name;
};

static const probe_shape shapes[] = {
    {  4096, 256, "synthetic 4096x256" },
    {  5120,  48, "gdn alpha/beta 5120x48" },
    { 10240,   4, "gdn conv1d 10240x4" },
};

// run A*B on the device and return the result as float [N * n_cols]
static bool run_mul_mat(ggml_backend_t backend, ggml_backend_buffer_type_t buft, int K, int N, ggml_type wtype,
                        const std::vector<float> & a, const std::vector<float> & b, int n_cols,
                        std::vector<float> & out) {
    struct ggml_init_params ip = { 64 * 1024 * 1024, nullptr, /*.no_alloc =*/ true };
    ggml_context *          ctx = ggml_init(ip);
    if (!ctx) {
        printf("ggml_init failed\n");
        return false;
    }

    ggml_tensor * t_a = ggml_new_tensor_2d(ctx, wtype, K, N);
    ggml_tensor * t_b = ggml_new_tensor_2d(ctx, GGML_TYPE_F32, K, n_cols);
    ggml_set_name(t_a, "a");
    ggml_set_name(t_b, "b");

    ggml_tensor * t_r = ggml_mul_mat(ctx, t_a, t_b);
    ggml_set_name(t_r, "r");

    ggml_cgraph * gf = ggml_new_graph(ctx);
    ggml_build_forward_expand(gf, t_r);

    ggml_backend_buffer_t buf = ggml_backend_alloc_ctx_tensors_from_buft(ctx, buft);
    if (!buf) {
        printf("alloc failed\n");
        ggml_free(ctx);
        return false;
    }

    if (wtype == GGML_TYPE_F32) {
        ggml_backend_tensor_set(t_a, a.data(), 0, ggml_nbytes(t_a));
    } else {
        // ggml_quantize_chunk writes at (start / n_per_row) * row_size inside dst, so dst is the BASE of
        // the whole tensor and start is an element offset -- pre-offsetting dst as well overruns the
        // buffer (this is what segfaulted the first attempt at this probe).
        std::vector<uint8_t> q(ggml_nbytes(t_a));
        ggml_quantize_chunk(wtype, a.data(), q.data(), 0, N, K, nullptr);
        ggml_backend_tensor_set(t_a, q.data(), 0, q.size());
    }

    ggml_backend_tensor_set(t_b, b.data(), 0, ggml_nbytes(t_b));

    if (ggml_backend_graph_compute(backend, gf) != GGML_STATUS_SUCCESS) {
        printf("graph compute failed\n");
        ggml_backend_buffer_free(buf);
        ggml_free(ctx);
        return false;
    }

    out.resize((size_t) N * n_cols);
    ggml_backend_tensor_get(t_r, out.data(), 0, out.size() * sizeof(float));

    ggml_backend_buffer_free(buf);
    ggml_free(ctx);
    return true;
}

int main(int argc, char ** argv) {
    ggml_backend_load_all();

    ggml_backend_dev_t dev = nullptr;
    if (argc > 1) {
        for (size_t i = 0; i < ggml_backend_dev_count(); i++) {
            ggml_backend_dev_t d = ggml_backend_dev_get(i);
            if (strstr(ggml_backend_dev_name(d), argv[1]) != nullptr) {
                dev = d;
                break;
            }
        }
    }
    if (!dev) {
        dev = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_GPU);
    }
    if (!dev) {
        dev = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_CPU);
    }
    assert(dev != nullptr);
    printf("%s: device = %s, batch-invariant mode = %s\n", __func__, ggml_backend_dev_name(dev),
           getenv("GGML_CUDA_BATCH_INVARIANT") ? "ON" : "off");

    ggml_backend_t             backend = ggml_backend_dev_init(dev, nullptr);
    assert(backend != nullptr);
    ggml_backend_buffer_type_t buft = ggml_backend_dev_buffer_type(dev);
    assert(buft != nullptr);

    const ggml_type wtypes[] = { GGML_TYPE_F32, GGML_TYPE_F16, GGML_TYPE_Q8_0, GGML_TYPE_Q4_0 };
    bool any_diff = false;

    for (const auto & sh : shapes) {
        printf("  -- %s (K=%d, N=%d) --\n", sh.name, sh.K, sh.N);
        for (ggml_type wtype : wtypes) {
            // same weights and the same activation row for both calls -- otherwise the probe measures
            // nothing but its own random number generator
            lcg_state = 12345;
            std::vector<float> a((size_t) sh.K * sh.N);
            for (auto & v : a) {
                v = frand();
            }
            std::vector<float> b4((size_t) sh.K * 4);
            for (auto & v : b4) {
                v = frand();
            }
            std::vector<float> b1(b4.begin(), b4.begin() + sh.K);

            std::vector<float> r1, r4;
            if (!run_mul_mat(backend, buft, sh.K, sh.N, wtype, a, b1, 1, r1)) {
                return 2;
            }
            if (!run_mul_mat(backend, buft, sh.K, sh.N, wtype, a, b4, 4, r4)) {
                return 2;
            }

            size_t n_diff = 0, n_big = 0;
            double max_abs = 0.0, max_mag = 0.0;
            for (int i = 0; i < sh.N; i++) {
                const float x = r1[i];
                const float y = r4[i]; // first column of the 4-column result
                if (memcmp(&x, &y, sizeof(float)) != 0) {
                    n_diff++;
                    const double d = fabs((double) x - (double) y);
                    if (d > max_abs) {
                        max_abs = d;
                    }
                }
                if (fabs((double) x) > max_mag) {
                    max_mag = fabs((double) x);
                }
            }
            for (int i = 0; i < sh.N; i++) {
                if (fabs((double) r1[i] - (double) r4[i]) > 1e-4 * max_mag) {
                    n_big++;
                }
            }

            if (n_diff == 0) {
                printf("    %-5s BIT-IDENTICAL\n", ggml_type_name(wtype));
            } else {
                any_diff = true;
                printf("    %-5s DIFFERS %zu/%d rows, max |diff| %.3g (max |r| %.3g), %zu material\n",
                       ggml_type_name(wtype), n_diff, sh.N, max_abs, max_mag, n_big);
            }
        }
    }

    ggml_backend_free(backend);

    // As a probe this always exits 0. As a GATE it is run by ctest with
    // GGML_CUDA_BATCH_INVARIANT=1, where every shape and type must be bit-identical: that pins the
    // batch-invariant mat-vec selection so it cannot silently regress.
    if (getenv("GGML_CUDA_BATCH_INVARIANT") != nullptr && any_diff) {
        printf("%s: FAIL -- batch-invariant mode is on but a shape still differs\n", __func__);
        return 1;
    }
    return 0;
}
