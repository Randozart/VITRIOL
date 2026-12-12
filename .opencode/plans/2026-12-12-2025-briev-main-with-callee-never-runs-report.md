# Briev defect: `main` + any user-defined callee ⇒ the program never runs

> **Fixed:** `briev-lang 6c859e0ed` (2026-12-12). The cause was not the call edge:
> `script_plugin::is_script_style()` refused to classify any module with a non-main defn as
> a script (a clause added for issue #209), so no `script_main` node was synthesized and
> liveness had no roots. The predicate now splits the two shapes; #209's guard is intact.

**Found:** 2026-12-12, brievc at `briev-lang` `191bcc23d` (the `toolchain.toml` pin).
**Severity:** silent wrong behaviour — the binary exits 0 and prints nothing.
**Companion report:** [2026-12-12-2010-briev-local-array-invalid-ir-report.md](2026-12-12-2010-briev-local-array-invalid-ir-report.md) (local fixed-size array ⇒ invalid IR).

---

## Repro (7 lines)

```briev
defn id(x: Int) [true][term == x] -> Int { term x; };
defn main() [true][term >= 0] -> Int {
    println!(id(3) as String);
    endprogram 0;
};
```

Observed:

```
$ brievc build n1.bv
warning: no explicit termination path found
  why:  walked the live program (reactive txns, entry nodes, ISR handlers, and their
        callees); no endprogram, halt, or trap is reachable
  fix:  if the program needs an explicit exit, use `hold <done> { endprogram; };`
        or declare intentional residency with `hold true { reside; };`
wrote n1.ll
wrote n1                      # a binary IS emitted

$ ./n1
                              # prints nothing
$ echo $?
0                             # exits successfully

$ brievc test n1.bv
FAIL n1 — link failed:
/usr/bin/ld: n1.o: in function `init_state':
(.text+0x0): multiple definition of `_start';
          Scrt1.o:(.text+0x0): first defined here
```

## Diagnosis

The termination walk does **not follow `main` into a callee**. It therefore finds no
`endprogram` reachable from the entry set, classifies the program as a resident reactor,
emits its own `_start`, and never calls `main`. `build` links (its own entry), so the
failure is invisible until the binary is run; `test` links against the hosted CRT and
surfaces it as a `_start` collision.

`endprogram` inside `main` is irrelevant — the walk never gets there, because the walk
starts from *entry nodes* and `main`-with-callees is not being registered as one.

## The discriminator is callee presence, nothing else

All of these printed **nothing** with the same TERM warning:

| probe | shape |
|---|---|
| `n1` | `main` → `id` (identity function) |
| `m1` | `main` → helper with a `foreach` accumulator |
| `m2` | `main` → recursive helper, no arrays |
| `m3` | `main` → recursive helper called inside a `foreach` |
| `r1` | `main` → helper reading a **global** array in a `foreach` |
| `p2` | `main` → helper returning `Float` |

All of these **worked** (printed, exit 0):

| probe | shape |
|---|---|
| `p1` | `main` only + `println!` + `endprogram` |
| `q1` | `main` + global array + `foreach` |
| `q2` | `main` + global scalar |
| `r2` | `main` + `let`/`when` inside `foreach` (argmax) |
| `r3` | `main` + `let` inside `foreach` |
| `p4c` | `main` + global array + `foreach` write |

So: loops, recursion, arrays, contracts and `when` are all fine **inside `main`**. What
breaks is calling a function.

## Why the suite never caught it

```
$ grep -l "defn main" tests/tier1/*.bv | wc -l
1
$ # that file defines no second defn
```

Exactly one tier1 test declares a `main`, and it has no helper. The test suite therefore has
**no coverage of the entry point with a call** — the first thing any real program does.

## What works today: the reactor idiom

This is what `tests/tier1/accel_lane_report.bv` exercises, and it runs, terminates and is
golden-pinnable:

```briev
let phase: Int = 0;

async node step_a [phase == 0][phase == 1] {
    /* foreach over globals */
    phase = 1;
    term;
};

async node finish [phase == 1][phase == 2] {
    phase = 2;
    endprogram;
};
```

Helper functions must currently be **inlined** into the node bodies (a node calling a
helper reintroduces the callee problem — m1/r1 are that shape).

First downstream program written this way:
`briev-infer/src/a1_fixture.bv` — a 2-head / head-dim-4 / vocab-8 fixture, reference
projection built on a closed-form weight (no RNG, no file), argmax over the vocab, stdout
pinned by `src/a1_fixture.golden`, and three runs hash-identical
(`7532cb5c9b5e614f…`).

## Suggested upstream tests (tier1 style, each with a `.golden`)

```
main_calls_identity_helper.bv     — n1: must print and exit 0
main_calls_loop_helper.bv         — m1
main_calls_recursive_helper.bv    — m2
main_calls_helper_in_foreach.bv   — m3
reactor_runs_to_endprogram.bv     — current working idiom (regression pin)
```

## Suggested diagnostics

1. When `main` exists, has callees, and the walk never reaches `endprogram`, say exactly
   that — *"entry analysis did not follow `main` into `<callee>`"* — instead of the generic
   "no explicit termination path found". The current message sends the reader looking at
   `endprogram`, which is not the problem.
2. A program classified as non-terminating should not also link the hosted CRT; the `_start`
   collision is the same bug arriving by a second route.
3. `while` is not a keyword (only `foreach`, `when`, `hold`) and the parse error does not say
   so. The `hold <done> { endprogram; }` hint is currently the only discoverable path.

## Refinement (same session): node → helper WORKS

Probe `s1`: a reactor node calling `defn twice(x: Int)`, which printed `42`. So the walk
does follow **node** callees — it is specifically `main` that is not registered as an entry
when it has callees. That narrows the fix considerably and unblocks idiomatic code:
helpers are fine inside nodes, they just cannot be reached through `main`.

```briev
let phase: Int = 0;
defn twice(x: Int) [x >= 0][term == x * 2] -> Int { term x * 2; };
async node step [phase == 0][phase == 1] {
    println!(twice(21) as String);   // prints 42
    phase = 1; term;
};
async node finish [phase == 1][phase == 2] { phase = 2; endprogram; };
```

A third defect was found in the same area and filed separately:
[`println!` with a literal first argument drops the rest](2026-12-12-2045-briev-println-literal-first-drops-rest-report.md).

Downstream consequence: `briev-infer` uses **reactor nodes + helpers + built lines**, and
all three of its test programs pass (`brievc test src` → 3/3).

The failure mode is *silent success*: a build that emits a binary, exits 0, and does nothing.
Any Briev program that factors its logic into functions — i.e. any real program — is exposed.
`briev-infer` is not blocked (reactor nodes are a better fit for a session state machine than
a `main` with helpers), but the language's usability cliff is steep until this lands.
