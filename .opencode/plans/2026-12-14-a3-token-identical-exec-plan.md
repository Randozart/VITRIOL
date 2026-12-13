# A3: Token-Identical Exec

## Goal
Wire the A2 GGUF reader into the briev-infer inference path so the engine can load a real GGUF model, map its tensors, and produce token-identical output for a known prompt.

## Scope
- **A3-I1**: Load a real GGUF model (gemma-3-1b) via the A2 reader
- **A3-I2**: Extract tensor data (weights) from the mapped file
- **A3-I3**: Execute a forward pass (embedding → attention → output) producing a token sequence
- **A3-I4**: Token-identical parity vs a reference implementation (llama.cpp or the A1 fixture)

## Invariants

### A3-I1: Model loading
- **Property**: The GGUF reader (A2) successfully maps the gemma-3-1b model and extracts the tensor table.
- **Test**: `a3_load.bv` — loads the model, prints tensor count (340), and verifies the first tensor's name/offset/size match the oracle.
- **Pin**: `brievc test src/a3_load.bv` passes; golden matches expected output.

### A3-I2: Tensor data extraction
- **Property**: The engine can read raw tensor bytes from the mapped file using the offsets from the tensor table.
- **Test**: `a3_extract.bv` — reads the first 16 bytes of tensor[0] (output_norm.weight, F32) and verifies they match the expected values from the GGUF file.
- **Pin**: `brievc test src/a3_extract.bv` passes; golden matches expected byte sequence.

### A3-I3: Forward pass
- **Property**: The engine executes a single forward pass (embedding → attention → output projection) and produces a token ID.
- **Test**: `a3_exec.bv` — loads the model, reads the embedding weights, computes a dot product with a known input, and outputs the argmax token ID.
- **Pin**: `brievc test src/a3_exec.bv` passes; golden matches the expected token ID.

### A3-I4: Token-identical parity
- **Property**: The briev-infer output is token-identical to a reference implementation for the same prompt.
- **Test**: `a3_parity.bv` — runs the same prompt through both briev-infer and the A1 fixture (or llama.cpp), and compares the token sequences.
- **Pin**: `brievc test src/a3_parity.bv` passes; token sequences match exactly.

## Non-Goals
- No PTX generation (A4)
- No memory governor or paging (A5)
- No multi-token generation (A3 is single-step)
- No model-specific optimizations (generic path only)

## Work Packages

### WP1: a3_load.bv
- Reuse the A2 GGUF reader logic
- Load the gemma-3-1b model
- Print tensor count, first tensor name/offset/size
- Golden: verify against oracle

### WP2: a3_extract.bv
- Load the model (reuse WP1)
- Read the first 16 bytes of tensor[0] (F32, 4 floats)
- Print the byte values
- Golden: verify against known values

### WP3: a3_exec.bv
- Load the model (reuse WP1)
- Read the embedding weights for a specific token
- Compute a dot product with a known input vector
- Argmax over the output projection
- Print the token ID
- Golden: verify against expected token ID

### WP4: a3_parity.bv
- Load the model (reuse WP1)
- Run the same prompt through briev-infer and the A1 fixture
- Compare token sequences
- Print PASS/FAIL
- Golden: verify tokens match

## Rollback
- If A3-I3 (forward pass) fails to produce the correct token, roll back to A2 and verify the tensor data extraction is correct
- If A3-I4 (parity) fails, compare the briev-infer output to the reference implementation and identify the divergence point

## Dependencies
- A2 (GGUF reader) — complete (340/340 parity)
- A1 (fixture graph) — complete (all 7 ops)
- M1 (mem lane) — complete (map_ro, unmap, view, etc.)

## Risks
- **Tensor data alignment**: GGUF tensors may have alignment padding; the reader must account for this
- **Quant type handling**: The A2 reader uses approximate size formulas for quant types; A3 must use the exact byte layout
- **Float precision**: Briev's Float type may have different precision than C's float; verify the dot product matches

## Success Criteria
- All 4 invariants (A3-I1..I4) pass
- `brievc test src` passes (13 + 4 = 17 programs)
- Token-identical parity demonstrated for at least one prompt
