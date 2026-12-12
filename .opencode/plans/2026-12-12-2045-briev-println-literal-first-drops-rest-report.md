# Briev defect: variadic `println!` drops every argument after a literal first

> **Fixed:** `briev-lang 8d41f4ba0` (2026-12-12). A literal first argument *is* the format
> path; with no placeholder it consumed zero arguments and printed only the literal. An
> unused argument is now a compile error, matching Rust's `format_args!`.

**Found:** 2026-12-12, brievc at `briev-lang` `191bcc23d`.
**Severity:** silent wrong output (data loss in logs), no diagnostic.
**Companions:** [local array ⇒ invalid IR](2026-12-12-2010-briev-local-array-invalid-ir-report.md),
[`main` + callee ⇒ program never runs](2026-12-12-2025-briev-main-with-callee-never-runs-report.md).

## Repro

```briev
import "std/string.bv";
let phase: Int = 0;
async node step [phase == 0][phase == 1] {
    let s: String = "X";
    println!("A-literal-first ", 42 as String);
    println!(s, " B-var-first ", 42 as String);
    let u: String = append(append("C-built ", s), " 42");
    println!(u);
    println!("D-lit ", s, " tail");
    phase = 1;
    term;
};
async node finish [phase == 1][phase == 2] { phase = 2; endprogram; };
```

Observed:

```
A-literal-first 
X B-var-first 42
C-built X 42
D-lit 
```

Expected: four complete lines.

## The rule

| first argument | result |
|---|---|
| a string **literal** | **only the literal is printed**; every later argument is discarded |
| a variable / expression (`String`) | all arguments are printed, in order |
| a single built `String` | prints correctly |

So the variadic form works — it is specifically a literal in position 0 that
truncates the call, silently and with no diagnostic. `println!("x", y)` is a
natural thing for any author (and for any generated code) to write.

## Workaround used downstream

Build the line and print one String:

```briev
defn kv(line: String, key: String, value: Int) -> String {
    term append(append(append(append(line, " "), key), "="), value as String);
};
let m: String = "model";
let m: String = kv(m, "layers", LAYERS);   // ...
println!(m);
```

`briev-infer/src/a1_plan.bv` uses exactly this for the plan dump.

## Suggested upstream tests

```
println_literal_first_then_arg.bv     — `println!("a ", 1 as String)` → "a 1"
println_literal_first_then_string.bv  — `println!("a ", s, " b")`
println_built_string.bv               — single built String (regression pin)
```

## Suggested fix

Either lower a literal-first variadic call like any other (the first argument is
just another `String` — no case analysis should be needed), or reject it with a
diagnostic rather than emitting a call that drops arguments. Silent truncation is
the one outcome that must not survive: it corrupts logs, and logs are how every
other defect gets found.

## Adjacent observation (not a defect, worth a diagnostic)

`while` is not a keyword in Briev (`foreach`, `when`, `hold` are). The parse error
does not name the available forms, so a session spent guessing. A "did you mean
`foreach`?" or a list of loop keywords in the parse error would pay for itself
immediately.
