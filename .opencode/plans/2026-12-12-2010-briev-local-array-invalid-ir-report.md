// bug: local fixed-size array => invalid LLVM IR (SSA type confusion)
//
// Found 2026-12-12 while starting briev-infer's A1 ladder. brievc itself calls
// this a compiler defect, not a program mistake. Global arrays work; a LOCAL
// fixed-size array does not, even when it is only read.
//
// Repro (6 lines, fails on 191bcc2):
//
//   defn main() [true][term >= 0] -> Int {
//       let x: Float[8];
//       x[0] = 1.5;
//       println!(x[0] as String);
//       endprogram 0;
//   };
//
//   $ brievc build p4b.bv
//   error: the compiler produced invalid IR
//     why: line 4579: `%t3` is defined as `[8 x float]` but this instruction
//          uses it as `ptr`
//          %t3 is defined at line 233: %t3 = inttoptr i64 %ac0 to ptr
//          %ac0 is defined at line 232: %ac0 = ptrtoint ptr %arg0 to i64
//     note: this is a compiler defect, not a mistake in your program
//
// Matrix of probes (same session, same binary):
//
//   p1  minimal main + println + endprogram                OK
//   p2  helper fn returning Float                          OK
//   p3  recursive fn (no arrays)                           OK
//   p4a `let x: Int[8];`  + foreach write                  FAIL (invalid IR)
//   p4b `let x: Float[8];` + direct index writes           FAIL (invalid IR)
//   p4e `let x: Float[8];` + READ ONLY                     FAIL (invalid IR)
//   p4c `let x: Float[8];` at TOP LEVEL + foreach write    OK
//   p4d `while i < 8 { ... }`                              parse error (no `while`)
//
// Reading: the defect is in local aggregate storage — the local array is
// inttoptr'd to a pointer while later instructions consume it as an aggregate
// `[N x T]`. Any local fixed array is affected; writes are not required.
//
// Workaround used by briev-infer A1: keep working arrays at top level (globals),
// which lower correctly. That is a workaround, not a fix: a model runtime wants
// per-session buffers, and a global is a singleton.
//
// Suggested upstream tests, in briev-lang's tier1 style:
//   local_array_read_only.bv      — p4e, must build
//   local_array_index_write.bv    — p4b, must build
//   local_array_foreach_write.bv  — p4a, must build
//   global_array_foreach_write.bv — p4c, must stay green (regression pin)
//
// Also worth a parse diagnostic: `while` is not a keyword here (only `foreach`,
// `when`, `hold`), and the parse error did not say so.
//
// spec: 8.4 (this file is deliberately not a .bv — it is a report)
