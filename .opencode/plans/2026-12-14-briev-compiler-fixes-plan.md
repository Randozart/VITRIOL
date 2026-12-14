# Briev Compiler Fixes Plan

## Overview
Three open GitHub issues block progress on the briev-infer ladder:
- **#239**: Trait method dispatch in impl blocks panics
- **#240**: PTX backend requires GPU kernels (device nodes)
- **#241**: GGUF KV string array stack overflow

## Issue #239: Trait Method Dispatch in Impl Blocks

### Symptom
Calling a trait method on a type in an impl block panics with "no member 'go' on ''".

### Root Cause
The compiler treats `X{}.go(X{})` as a method call on the receiver `X{}`, but the member lookup fails because the trait method is not being resolved correctly in the impl block context.

### Fix Approach
1. Investigate how trait methods are resolved in impl blocks vs node bodies
2. Ensure the trait method is added to the type's member table when the type conforms to the trait
3. Verify the fix with a test case that calls a trait method in an impl block

### Test
```briev
import { Result, unwrap, is_ok } from "std/result";

trait T {
    defn go(me: Self) -> Result<Int, Int>;
};
type X: T {};
impl X {
    defn go(me: X) -> Result<Int, Int> {
        term Result.Ok(0);
    };
};

let i: Int = 0;
node run [i < 1][i == 1] {
    when i == 0 {
        let r: Result<Int, Int> = X{}.go(X{});
        when is_ok(r) {
            println!("ok={}", unwrap(r));
        };
    };
    i = 1;
    term;
};
node finish [i == 1][i == 2] {
    i = 2;
    endprogram;
};
```

### Files to Investigate
- `src/backend/llvm/emit_expr.rs` (panic site)
- `src/analysis/` (trait resolution)
- `src/typechecker/` (member tables)

## Issue #240: PTX Backend Requires GPU Kernels

### Symptom
`brievc build src/a3_parity.bv --backend ptx` fails with "the PTX target has no eligible GPU kernels; add a device node or select another backend".

### Root Cause
The PTX backend requires GPU kernels (device nodes) to generate PTX code. The A3 parity program is a scalar reference implementation without GPU kernels.

### Fix Approach
1. Add a device node to the A3 parity program to generate PTX kernels
2. Verify the PTX output matches the scalar reference

### Test
```briev
// Add a device node to the A3 parity program
node gpu_exec [phase == 0][phase == 1] {
    // GPU kernel that matches the scalar reference
    ...
    phase = 1;
    term;
};
```

### Files to Investigate
- `src/backend/ptx/` (PTX backend)
- `src/analysis/kernel_plan.rs` (kernel planning)
- `briev-infer/src/a3_parity.bv` (add device node)

## Issue #241: GGUF KV String Array Stack Overflow

### Symptom
Walking the KV section of a GGUF file with a large string array (262k elements) crashes with a core dump (exit 139).

### Root Cause
The `foreach` loop over the string array elements causes a stack overflow. The compiler may not be optimizing the loop correctly, or the stack frame is too large.

### Fix Approach
1. Investigate the stack frame size for the `foreach` loop
2. Consider iterative processing instead of recursive processing
3. Verify the fix with a test case that walks a large string array

### Test
```briev
import "std/os/mem.bv";

defn read_u64(m: Mapping, off: Int) -> Int {
    term Load#(PtrAdd#(m.ptr, off), 8);
};

defn skip_str_arr(m: Mapping, off: Int, cnt: Int) -> Int {
    let acc: Int = off;
    foreach i in 0..cnt {
        let slen: Int = read_u64(m, acc);
        acc = acc + 8 + slen;
    };
    term acc;
};

defn main() [true][term >= 0] -> Int {
    // Test with a large string array
    ...
    term 0;
};
```

### Files to Investigate
- `src/backend/llvm/emit_stmt.rs` (foreach loop lowering)
- `src/analysis/` (loop optimization)
- `briev-infer/src/gguf.bv` (KV walk)

## Work Packages

### WP1: Fix #239 (Trait Method Dispatch)
- Investigate trait method resolution in impl blocks
- Fix the member lookup for trait methods
- Add a test case that calls a trait method in an impl block
- Verify the fix with the test case

### WP2: Fix #240 (PTX GPU Kernels)
- Add a device node to the A3 parity program
- Generate PTX kernels
- Verify the PTX output matches the scalar reference

### WP3: Fix #241 (String Array Stack Overflow)
- Investigate the stack frame size for the `foreach` loop
- Fix the loop lowering or add iterative processing
- Verify the fix with a test case that walks a large string array

## Rollback
- If a fix breaks existing tests, roll back and investigate further
- If a fix is too complex, document the limitation and move on

## Success Criteria
- All three issues are fixed or documented as known limitations
- `brievc test src` passes (18/18)
- A4 (PTX parity) is unblocked
