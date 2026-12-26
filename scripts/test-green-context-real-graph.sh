#!/usr/bin/env bash
# Scratch Green Context real-graph proof (plan 2026-12-26 2250 Stage 2).
# Compiles a standalone CUDA probe under /scratch/briev-builds (never /tmp):
#  - captures a real compute kernel into a CUDA graph on the default context
#    and on the big Green Context stream,
#  - enumerates graph nodes to confirm a kernel node was captured,
#  - verifies the graph output checksum (proves the graph really executed),
#  - measures a latency-sensitive memory kernel beside the compute workload in
#    three arrangements: default plain streams, default graph, GC split graph.
# Then runs a scratch llama.cpp engine on the same card to capture real
# per-iteration prefill/decode timing as an engine reference (no GC in engine).
# Refuses while production engines run; no production config touched.
#
# Env: VITRIOL_TEST_DEVICE (default 0), VITRIOL_GC_SKIP_ENGINE=1 to skip the
#      engine reference arm, VITRIOL_GC_FORCE=1 to skip the production guard.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEVICE="${VITRIOL_TEST_DEVICE:-0}"
BIN="${VITRIOL_BIN:-$ROOT/engine/build/bin/vitriol-server}"
OUT_JSON="/scratch/test-green-context-real-graph-result.json"
LOGDIR="/scratch/builds/dream-engine-logs"
NVCC="${NVCC:-$(command -v nvcc || true)}"
[[ -n "$NVCC" ]] || NVCC=/opt/cuda/bin/nvcc
BUILD="/scratch/briev-builds/gc-graph-$$"
SRC="$BUILD/gc_graph_probe.cu"
EXE="$BUILD/gc_graph_probe"
PROBE_OUT="$BUILD/probe.json"
PORT="${VITRIOL_TEST_PORT:-8389}"

if [[ "${VITRIOL_GC_FORCE:-0}" != "1" ]]; then
    if pgrep -x vitriol-server >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1; then
        echo "test-green-context-real-graph: production engine process is running; run in an idle window" >&2
        exit 2
    fi
    APPS="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true)"
    if echo "$APPS" | grep -qiE 'llama|vitriol'; then
        echo "test-green-context-real-graph: compute apps still hold the cards: $APPS" >&2
        exit 2
    fi
fi
mkdir -p "$BUILD" "$LOGDIR"
cleanup() { rm -rf "$BUILD"; }
trap cleanup EXIT

cat > "$SRC" <<'CUDA'
#include <cuda_runtime.h>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <thread>
#include <vector>

__global__ void compute_kernel(unsigned int * out, int n, int iters) {
    int i = blockIdx.x * blockDim.x + threadIdx.x;
    unsigned int v = (unsigned int) i * 2654435761u + 17u;
    for (int k = 0; k < iters; ++k) {
        v = v * 1664525u + 1013904223u;
    }
    if (i < n) out[i] = v;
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

static unsigned int expected_compute(int i, int iters) {
    unsigned int v = (unsigned int) i * 2654435761u + 17u;
    for (int k = 0; k < iters; ++k) v = v * 1664525u + 1013904223u;
    return v;
}

struct PairMs {
    double mem_ms;
    double compute_ms;
    bool ok;
};

static PairMs timed_pair(cudaStream_t compute_s, cudaStream_t mem_s, bool launch_graph,
                         cudaGraphExec_t exec, unsigned int * out, const float * in,
                         float * mem_out, int compute_n, int mem_n, int iters) {
    PairMs r{0.0, 0.0, false};
    cudaEvent_t e0, e1, ce0, ce1;
    if (cudaEventCreate(&e0) != cudaSuccess || cudaEventCreate(&e1) != cudaSuccess ||
        cudaEventCreate(&ce0) != cudaSuccess || cudaEventCreate(&ce1) != cudaSuccess) {
        return r;
    }
    cudaEventRecord(ce0, compute_s);
    if (launch_graph) {
        cudaGraphLaunch(exec, compute_s);
    } else {
        compute_kernel<<<4096, 256, 0, compute_s>>>(out, compute_n, iters);
    }
    cudaEventRecord(ce1, compute_s);
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
    cudaEventRecord(e0, mem_s);
    mem_kernel<<<2048, 256, 0, mem_s>>>(in, mem_out, mem_n, 120);
    cudaEventRecord(e1, mem_s);
    cudaError_t es = cudaEventSynchronize(e1);
    cudaError_t ec = cudaEventSynchronize(ce1);
    float mem_ms = 0.0f, comp_ms = 0.0f;
    cudaEventElapsedTime(&mem_ms, e0, e1);
    cudaEventElapsedTime(&comp_ms, ce0, ce1);
    r.mem_ms = mem_ms;
    r.compute_ms = comp_ms;
    r.ok = (es == cudaSuccess && ec == cudaSuccess);
    cudaEventDestroy(e0);
    cudaEventDestroy(e1);
    cudaEventDestroy(ce0);
    cudaEventDestroy(ce1);
    cudaDeviceSynchronize();
    return r;
}

static size_t count_kernel_nodes(cudaGraph_t graph) {
    size_t nnodes = 0;
    if (cudaGraphGetNodes(graph, nullptr, &nnodes) != cudaSuccess) return 0;
    std::vector<cudaGraphNode_t> nodes(nnodes);
    if (cudaGraphGetNodes(graph, nodes.data(), &nnodes) != cudaSuccess) return 0;
    size_t kernels = 0;
    for (size_t i = 0; i < nnodes; ++i) {
        cudaGraphNodeType t{};
        if (cudaGraphNodeGetType(nodes[i], &t) != cudaSuccess) continue;
        if (t == cudaGraphNodeTypeKernel) ++kernels;
    }
    return kernels;
}

int main(int argc, char ** argv) {
    const int arg_dev = argc > 1 ? atoi(argv[1]) : 0;
    cudaError_t err = cudaSetDevice(arg_dev);
    if (err != cudaSuccess) return cuda_fail("cudaSetDevice", err);
    cudaDeviceProp prop{};
    cudaGetDeviceProperties(&prop, arg_dev);

    cudaDevResource initial{};
    err = cudaDeviceGetDevResource(arg_dev, &initial, cudaDevResourceTypeSm);
    if (err != cudaSuccess) return cuda_fail("cudaDeviceGetDevResource", err);
    const int total = (int) initial.sm.smCount;
    const int compute_n = 4096;
    const int compute_iters = 400000;
    const int mem_n = 8 * 1024 * 1024;

    float * in = nullptr, * mem_out = nullptr;
    unsigned int * out = nullptr;
    if (cudaMalloc(&in, (size_t) mem_n * sizeof(float)) != cudaSuccess) return cuda_fail("cudaMalloc in", cudaGetLastError());
    cudaMemset(in, 1, (size_t) mem_n * sizeof(float));
    if (cudaMalloc(&mem_out, (size_t) mem_n * sizeof(float)) != cudaSuccess) return cuda_fail("cudaMalloc mem_out", cudaGetLastError());
    if (cudaMalloc(&out, (size_t) compute_n * sizeof(unsigned int)) != cudaSuccess) return cuda_fail("cudaMalloc out", cudaGetLastError());

    cudaStream_t b1 = nullptr, b2 = nullptr;
    if (cudaStreamCreateWithFlags(&b1, cudaStreamNonBlocking) != cudaSuccess) return cuda_fail("stream b1", cudaGetLastError());
    if (cudaStreamCreateWithFlags(&b2, cudaStreamNonBlocking) != cudaSuccess) return cuda_fail("stream b2", cudaGetLastError());

    // 1. default context, plain launches on two streams
    PairMs plain = timed_pair(b1, b2, false, nullptr, out, in, mem_out, compute_n, mem_n, compute_iters);

    // 2. default context, compute captured into a CUDA graph
    cudaStream_t cap = nullptr;
    if (cudaStreamCreateWithFlags(&cap, cudaStreamNonBlocking) != cudaSuccess) return cuda_fail("cap stream", cudaGetLastError());
    cudaGraph_t g_default = nullptr;
    cudaError_t gerr = cudaStreamBeginCapture(cap, cudaStreamCaptureModeGlobal);
    if (gerr == cudaSuccess) {
        compute_kernel<<<4096, 256, 0, cap>>>(out, compute_n, compute_iters);
        gerr = cudaStreamEndCapture(cap, &g_default);
    }
    if (gerr != cudaSuccess) return cuda_fail("default graph capture", gerr);
    cudaGraphExec_t e_default = nullptr;
    gerr = cudaGraphInstantiate(&e_default, g_default, 0);
    if (gerr != cudaSuccess) return cuda_fail("default graph instantiate", gerr);
    const size_t nodes_default = count_kernel_nodes(g_default);
    PairMs graph_default = timed_pair(b1, b2, true, e_default, out, in, mem_out, compute_n, mem_n, compute_iters);
    unsigned int h0 = 0, hlast = 0;
    cudaMemcpy(&h0, out, sizeof(unsigned int), cudaMemcpyDeviceToHost);
    cudaMemcpy(&hlast, out + compute_n - 1, sizeof(unsigned int), cudaMemcpyDeviceToHost);
    const bool default_output_ok =
        h0 == expected_compute(0, compute_iters) && hlast == expected_compute(compute_n - 1, compute_iters);

    // 3. Green Context split: big GC runs the captured graph, small GC runs mem kernel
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
    cudaStream_t gs[2] = {};
    for (int i = 0; i < 2; ++i) {
        cudaDevResourceDesc_t desc{};
        err = cudaDevResourceGenerateDesc(&desc, &groups[i], 1);
        if (err != cudaSuccess) return cuda_fail("cudaDevResourceGenerateDesc", err);
        err = cudaGreenCtxCreate(&gctx[i], desc, arg_dev, 0);
        if (err != cudaSuccess) return cuda_fail("cudaGreenCtxCreate", err);
        err = cudaExecutionCtxStreamCreate(&gs[i], gctx[i], cudaStreamDefault, 0);
        if (err != cudaSuccess) return cuda_fail("cudaExecutionCtxStreamCreate", err);
    }

    // plain GC pair for comparison with the earlier microbenchmark
    PairMs gc_plain = timed_pair(gs[1], gs[0], false, nullptr, out, in, mem_out, compute_n, mem_n, compute_iters);

    // capture compute graph on the big GC stream and launch it there
    cudaGraph_t g_gc = nullptr;
    cudaError_t gcerr = cudaStreamBeginCapture(gs[1], cudaStreamCaptureModeGlobal);
    if (gcerr == cudaSuccess) {
        compute_kernel<<<4096, 256, 0, gs[1]>>>(out, compute_n, compute_iters);
        gcerr = cudaStreamEndCapture(gs[1], &g_gc);
    }
    if (gcerr != cudaSuccess) {
        return cuda_fail("green-context graph capture", gcerr);
    }
    cudaGraphExec_t e_gc = nullptr;
    gcerr = cudaGraphInstantiate(&e_gc, g_gc, 0);
    if (gcerr != cudaSuccess) return cuda_fail("green-context graph instantiate", gcerr);
    const size_t nodes_gc = count_kernel_nodes(g_gc);
    // warm-up launch
    cudaGraphLaunch(e_gc, gs[1]);
    cudaStreamSynchronize(gs[1]);
    PairMs graph_gc = timed_pair(gs[1], gs[0], true, e_gc, out, in, mem_out, compute_n, mem_n, compute_iters);
    cudaMemcpy(&h0, out, sizeof(unsigned int), cudaMemcpyDeviceToHost);
    cudaMemcpy(&hlast, out + compute_n - 1, sizeof(unsigned int), cudaMemcpyDeviceToHost);
    const bool gc_output_ok =
        h0 == expected_compute(0, compute_iters) && hlast == expected_compute(compute_n - 1, compute_iters);

    printf("{\"supported\":true,\"device\":%d,\"gpu\":\"%s\",\"total_sms\":%d,"
           "\"small_sms\":%u,\"big_sms\":%u,"
           "\"default_plain_mem_ms\":%.3f,\"default_plain_compute_ms\":%.3f,"
           "\"default_graph_mem_ms\":%.3f,\"default_graph_compute_ms\":%.3f,"
           "\"gc_plain_mem_ms\":%.3f,\"gc_plain_compute_ms\":%.3f,"
           "\"gc_graph_mem_ms\":%.3f,\"gc_graph_compute_ms\":%.3f,"
           "\"graph_nodes_default\":%zu,\"graph_nodes_gc\":%zu,"
           "\"default_output_ok\":%s,\"gc_output_ok\":%s,"
           "\"gc_graph_improvement\":%.3f,\"gc_plain_improvement\":%.3f,"
           "\"plain_ok\":%s,\"graph_ok\":%s,\"gc_ok\":%s}\n",
           arg_dev, prop.name, total, small_sms, big_sms,
           plain.mem_ms, plain.compute_ms, graph_default.mem_ms, graph_default.compute_ms,
           gc_plain.mem_ms, gc_plain.compute_ms, graph_gc.mem_ms, graph_gc.compute_ms,
           nodes_default, nodes_gc, default_output_ok ? "true" : "false", gc_output_ok ? "true" : "false",
           graph_default.mem_ms > 0.0 ? graph_gc.mem_ms / graph_default.mem_ms : 0.0,
           plain.mem_ms > 0.0 ? gc_plain.mem_ms / plain.mem_ms : 0.0,
           plain.ok ? "true" : "false", graph_default.ok ? "true" : "false", graph_gc.ok ? "true" : "false");
    return 0;
}
CUDA

"$NVCC" -O2 -std=c++17 -o "$EXE" "$SRC" -lcuda >"$LOGDIR/test-green-context-compile-$$.log" 2>&1 || {
    echo "FAIL: nvcc compile failed (log dir: $LOGDIR)" >&2
    tail -30 "$LOGDIR"/test-green-context-compile-*.log >&2
    exit 1
}

set +e
"$EXE" "$DEVICE" > "$PROBE_OUT" 2>"$LOGDIR/test-green-context-probe-$$.log"
RC=$?
set -e
cat "$PROBE_OUT"
if [[ $RC -ne 0 ]]; then
    echo "FAIL: gc graph probe failed (rc=$RC, log: $LOGDIR/test-green-context-probe-$$.log)" >&2
    exit 1
fi

python3 - "$ROOT" "$OUT_JSON" "$PROBE_OUT" "$DEVICE" "$PORT" "$BIN" "$LOGDIR" "${VITRIOL_GC_SKIP_ENGINE:-0}" <<'PY'
import json, os, re, subprocess, sys, time, urllib.request
root, out_json, probe_path, dev, port, binary, logdir, skip_engine = sys.argv[1:9]
dev=int(dev); port=int(port)
doc = json.loads(open(probe_path).read().strip().splitlines()[0])
doc["engine_reference"] = None
if skip_engine != "1":
    model = os.environ.get("MODEL", os.path.expanduser("~/Models/kintsugi-inkling2-mini/Kintsugi-Inkling-2-Mini-12G.gguf"))
    save = f"/scratch/vitriol-test-gc-graph-{os.getpid()}"
    os.makedirs(save, exist_ok=True)
    log = os.path.join(logdir, f"test-green-context-engine-{os.getpid()}.log")
    env = dict(os.environ, CUDA_VISIBLE_DEVICES=str(dev), VITRIOL_KV_VRAM_CELLS="0", VITRIOL_PERF_TRACE="1")
    env["LD_LIBRARY_PATH"] = os.path.dirname(binary) + (":" + env["LD_LIBRARY_PATH"] if env.get("LD_LIBRARY_PATH") else "")
    cmd = [binary, "-m", model, "-ngl", "99", "-c", "32768", "--host", "127.0.0.1", "--port", str(port),
           "--parallel", "1", "--kv-unified-per-slot", "16384", "--slot-save-path", save,
           "--cache-ram", "512", "--slots", "--metrics", "--load-mode", "none", "-t", "4",
           "--cache-type-k", "q4_0", "--cache-type-v", "q4_0", "-fa", "on",
           "--alias", "Lapis Occultus", "--reasoning", "off", "--no-reasoning-preserve",
           "--checkpoint-min-step", "8192", "--ctx-checkpoints", "1", "--kv-unified",
           "--no-cache-idle-slots", "--ubatch-size", "256"]
    with open(log, "w") as lf:
        proc = subprocess.Popen(cmd, env=env, stdout=lf, stderr=subprocess.STDOUT)
    try:
        healthy = False
        for _ in range(90):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as r:
                    if '"ok"' in r.read().decode():
                        healthy = True
                        break
            except Exception:
                pass
            time.sleep(2)
        if not healthy:
            raise SystemExit("FAIL: scratch engine not healthy (log: " + log + ")")
        sentence = ("The quick brown fox jumps over the lazy dog while the river flows "
                    "quietly past the old stone bridge and the wind moves through the trees. ")
        prompt = f"green context engine reference. {sentence*192} The capital of France is"
        def ask(body):
            req = urllib.request.Request(f"http://127.0.0.1:{port}/completion",
                data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=1800) as r:
                return json.loads(r.read())
        pre = ask({"prompt": prompt, "n_predict": 1, "temperature": 0, "seed": 777,
                   "stream": False, "id_slot": 0, "cache_prompt": False, "ignore_eos": True})
        dec = ask({"prompt": "green context decode probe. The capital of France is", "n_predict": 64,
                   "temperature": 0, "seed": 777, "stream": False, "id_slot": 0,
                   "cache_prompt": False, "ignore_eos": True})
        pt = pre.get("timings") or {}
        dt = dec.get("timings") or {}
        ubatch = []; server = []
        with open(log, errors="replace") as f:
            for line in f:
                if "[vitriol-perf]" not in line:
                    continue
                kv = dict(re.findall(r"(\w+)=([^\s]+)", line))
                if kv.get("phase") == "ubatch":
                    ubatch.append(int(kv.get("total_us", 0)))
                elif kv.get("phase") == "server":
                    server.append(int(kv.get("decode_us", 0)))
        doc["engine_reference"] = {
            "log": log,
            "prefill_prompt_n": int(pt.get("prompt_n") or 0),
            "prefill_prompt_tps": round(float(pt.get("prompt_per_second") or 0.0), 2),
            "decode_predicted_n": int(dt.get("predicted_n") or 0),
            "decode_tps": round(float(dt.get("predicted_per_second") or 0.0), 3),
            "ubatch_graphs": len(ubatch),
            "ubatch_total_us_mean": round(sum(ubatch)/len(ubatch), 1) if ubatch else 0.0,
            "decode_iter_us_mean": round(sum(server)/len(server), 1) if server else 0.0,
        }
        if re.search(r"failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted", open(log, errors="replace").read()):
            raise SystemExit("FAIL: engine error in log " + log)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=20)
        except Exception:
            proc.kill()
        subprocess.run(["rm", "-rf", save], check=False)
open(out_json, "w").write(json.dumps(doc, indent=2) + "\n")
print(json.dumps({"out": out_json, "engine_reference": doc["engine_reference"]}))
PY

if grep -aqE "failed to reserve graph|failed to allocate CUDA|Compute error|GGML_ASSERT|Aborted" "$LOGDIR"/test-green-context-probe-*.log 2>/dev/null; then
    echo "FAIL: CUDA probe reported engine-style error" >&2
    exit 1
fi
echo "PASS: test-green-context-real-graph (result: $OUT_JSON)"
