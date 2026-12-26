#!/usr/bin/env bash
# Scratch CUDA Green Context SM-partition microbenchmark (plan 2043 Stage 0).
# Compiles a small standalone CUDA probe under /scratch/briev-builds (never
# /tmp), creates two runtime Green Contexts partitioning the GPU's SMs, and
# measures a latency-sensitive memory kernel beside a long compute kernel
# versus two streams in the default (full-GPU) context.
# Refuses while production engines run; no production binaries/config touched.
#
# Env: VITRIOL_TEST_DEVICE (default 0), VITRIOL_GC_FORCE=1 to skip production guard
#      only when explicitly running a non-production check.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEVICE="${VITRIOL_TEST_DEVICE:-0}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
OUT_JSON="/scratch/test-cuda-sm-partition-result.json"
LOG="/scratch/builds/dream-engine-logs/test-cuda-sm-partition-$$.log"
NVCC="${NVCC:-$(command -v nvcc || true)}"
[[ -n "$NVCC" ]] || NVCC=/opt/cuda/bin/nvcc
BUILD="/scratch/briev-builds/gc-probe-$$"
SRC="$BUILD/gc_probe.cu"
EXE="$BUILD/gc_probe"

if [[ "${VITRIOL_GC_FORCE:-0}" != "1" ]]; then
    if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
        echo "test-cuda-sm-partition: production engine process is running; run in an idle window" >&2
        exit 2
    fi
    APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
    if echo "$APPS" | grep -qiE 'llama|vitriol'; then
        echo "test-cuda-sm-partition: compute apps still hold the cards: $APPS" >&2
        exit 2
    fi
fi
mkdir -p "$BUILD" /scratch/builds/dream-engine-logs
cleanup() { rm -rf "$BUILD"; }
trap cleanup EXIT

cat > "$SRC" <<'CUDA'
#include <cuda_runtime.h>
#include <cstdio>
#include <cstdlib>
#include <thread>
#include <chrono>

__global__ void compute_kernel(float * out, int n, int iters) {
    int i = blockIdx.x * blockDim.x + threadIdx.x;
    float x = 0.001f * (float)(i % 1024);
    float y = 0.9999f;
    for (int k = 0; k < iters; ++k) {
        x = x * y + 1.0f;
    }
    if (i < n) out[i] = x;
}

__global__ void mem_kernel(const float * in, float * out, int n, int iters) {
    int i = blockIdx.x * blockDim.x + threadIdx.x;
    int stride = gridDim.x * blockDim.x;
    float s = 0.0f;
    for (int k = 0; k < iters; ++k) {
        for (int j = i; j < n; j += stride) s += in[j];
    }
    if (i < n) out[i] = s;
}

static int cuda_fail(const char * what, cudaError_t err) {
    printf("{\"supported\":false,\"error\":\"%s: %s\"}\n", what, cudaGetErrorString(err));
    return 2;
}

static double timed_mem_kernel(cudaStream_t big_s, cudaStream_t mem_s,
                               float * out, const float * in, float * mem_out,
                               int compute_n, int mem_n) {
    cudaEvent_t e0, e1;
    cudaEventCreate(&e0);
    cudaEventCreate(&e1);
    cudaEventRecord(e0, mem_s);
    compute_kernel<<<4096, 256, 0, big_s>>>(out, compute_n, 900000);
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
    mem_kernel<<<2048, 256, 0, mem_s>>>(in, mem_out, mem_n, 120);
    cudaEventRecord(e1, mem_s);
    cudaEventSynchronize(e1);
    float ms = 0.0f;
    cudaEventElapsedTime(&ms, e0, e1);
    cudaDeviceSynchronize();
    cudaEventDestroy(e0);
    cudaEventDestroy(e1);
    return (double) ms;
}

int main(int argc, char ** argv) {
    int arg_dev = argc > 1 ? atoi(argv[1]) : 0;
    cudaError_t err = cudaSetDevice(arg_dev);
    if (err != cudaSuccess) return cuda_fail("cudaSetDevice", err);

    cudaDeviceProp prop{};
    cudaGetDeviceProperties(&prop, arg_dev);
    cudaDevResource initial{};
    err = cudaDeviceGetDevResource(arg_dev, &initial, cudaDevResourceTypeSm);
    if (err != cudaSuccess) return cuda_fail("cudaDeviceGetDevResource", err);
    int total = (int) initial.sm.smCount;

    const int mem_n = 8 * 1024 * 1024;
    float * in = nullptr, * out = nullptr, * mem_out = nullptr;
    err = cudaMalloc(&in, (size_t) mem_n * sizeof(float));
    if (err != cudaSuccess) return cuda_fail("cudaMalloc in", err);
    cudaMemset(in, 1, (size_t) mem_n * sizeof(float));
    err = cudaMalloc(&out, 4096 * sizeof(float));
    if (err != cudaSuccess) return cuda_fail("cudaMalloc out", err);
    err = cudaMalloc(&mem_out, (size_t) mem_n * sizeof(float));
    if (err != cudaSuccess) return cuda_fail("cudaMalloc mem_out", err);

    cudaStream_t b1 = nullptr, b2 = nullptr;
    err = cudaStreamCreateWithFlags(&b1, cudaStreamNonBlocking);
    if (err != cudaSuccess) return cuda_fail("cudaStreamCreate b1", err);
    err = cudaStreamCreateWithFlags(&b2, cudaStreamNonBlocking);
    if (err != cudaSuccess) return cuda_fail("cudaStreamCreate b2", err);
    double base_ms = timed_mem_kernel(b1, b2, out, in, mem_out, 4096, mem_n);
    cudaStreamDestroy(b1);
    cudaStreamDestroy(b2);

    unsigned int small_sms = (unsigned int) (total / 4);
    small_sms = (small_sms / 2) * 2;
    if (small_sms < 4) small_sms = 2;
    unsigned int big_sms = (unsigned int) total - small_sms;
    if (big_sms > 2 && (big_sms % 2) != 0) {
        big_sms -= 1;
        small_sms += 1;
    }
    cudaDevResource groups[2] = {};
    cudaDevSmResourceGroupParams params[2] = {};
    params[0].smCount = small_sms;
    params[1].smCount = big_sms;
    err = cudaDevSmResourceSplit(groups, 2, &initial, nullptr, 0, params);
    if (err != cudaSuccess) return cuda_fail("cudaDevSmResourceSplit", err);

    cudaExecutionContext_t gctx[2] = {};
    cudaStream_t streams[2] = {};
    for (int i = 0; i < 2; ++i) {
        cudaDevResourceDesc_t desc{};
        err = cudaDevResourceGenerateDesc(&desc, &groups[i], 1);
        if (err != cudaSuccess) return cuda_fail("cudaDevResourceGenerateDesc", err);
        err = cudaGreenCtxCreate(&gctx[i], desc, arg_dev, 0);
        if (err != cudaSuccess) return cuda_fail("cudaGreenCtxCreate", err);
        err = cudaExecutionCtxStreamCreate(&streams[i], gctx[i], cudaStreamDefault, 0);
        if (err != cudaSuccess) return cuda_fail("cudaExecutionCtxStreamCreate", err);
    }
    double part_ms = timed_mem_kernel(streams[1], streams[0], out, in, mem_out, 4096, mem_n);

    printf("{\"supported\":true,\"device\":%d,\"gpu\":\"%s\",\"total_sms\":%d,"
           "\"small_sms\":%u,\"big_sms\":%u,\"base_mem_latency_ms\":%.3f,"
           "\"partition_mem_latency_ms\":%.3f,\"improvement\":%.3f}\n",
           arg_dev, prop.name, total, small_sms, big_sms, base_ms, part_ms,
           base_ms > 0.0 ? part_ms / base_ms : 0.0);
    return 0;
}
CUDA

"$NVCC" -O2 -std=c++17 -o "$EXE" "$SRC" -lcuda >"$LOG" 2>&1 || {
    echo "FAIL: nvcc compile failed (log: $LOG)" >&2
    tail -30 "$LOG" >&2
    exit 1
}

set +e
"$EXE" "$DEVICE" >"$LOG.out" 2>>"$LOG"
RC=$?
set -e
cat "$LOG.out"
if [[ $RC -ne 0 ]]; then
    echo "FAIL: cuda green-context probe unsupported/failed (rc=$RC, log: $LOG)" >&2
    exit 1
fi
cp "$LOG.out" "$OUT_JSON"
if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$LOG" "$LOG.out"; then
    echo "FAIL: CUDA probe reported engine-style error" >&2
    exit 1
fi
echo "PASS: test-cuda-sm-partition (result: $OUT_JSON)"
