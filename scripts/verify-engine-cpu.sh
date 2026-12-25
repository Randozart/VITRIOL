#!/usr/bin/env bash
# Build and run the fast CPU-only engine test subset (no CUDA, no model files).
# Safe to run while production engines are serving; uses a separate build dir.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -n "${VITRIOL_ENGINE_CPU_BUILD:-}" ]]; then
    BUILD="$VITRIOL_ENGINE_CPU_BUILD"
elif [[ -d /scratch ]]; then
    BUILD="/scratch/briev-builds/vitriol-engine-ci"
else
    BUILD="${HOME}/.cache/vitriol/engine-cpu-build"
fi

TARGETS=(
    test-batch-alloc
    test-alloc
    test-slot-log
    test-sm-cap
    test-ckpt-ring
    test-vitriol-runtime
    test-vitriol-pipeline
    test-vitriol-contract
    test-kv-tier
    test-layer-split
    test-reasoning-budget
    test-arg-parser
    test-chat
)
REGEX='^(test-batch-alloc|test-alloc|test-slot-log|test-sm-cap|test-ckpt-ring|test-vitriol-runtime|test-vitriol-pipeline|test-vitriol-contract|test-kv-tier|test-layer-split|test-reasoning-budget|test-arg-parser|test-chat)$'

echo "[verify-engine-cpu] configure $BUILD"
cmake -S "$ROOT/engine" -B "$BUILD" -G Ninja \
    -DGGML_CUDA=OFF -DGGML_NATIVE=OFF \
    -DLLAMA_BUILD_TESTS=ON -DLLAMA_BUILD_TOOLS=ON -DLLAMA_BUILD_SERVER=ON \
    -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF \
    -DVITRIOL_CACHE_STORE=OFF >/dev/null

echo "[verify-engine-cpu] build ${#TARGETS[@]} test targets"
cmake --build "$BUILD" --target "${TARGETS[@]}" --parallel "${JOBS:-4}" >/dev/null

echo "[verify-engine-cpu] ctest"
ctest --test-dir "$BUILD" -R "$REGEX" --output-on-failure --timeout 120

echo "[verify-engine-cpu] PASS"
