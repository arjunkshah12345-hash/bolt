# Security model

## What is trusted

| Component | Untrusted input OK? | Boundary |
| --- | --- | --- |
| `bolt in.ts out.wasm`, `--project`, `--watch*` (compiler → Wasm) | **Yes, with limits below.** Fuzzed continuously under ASan + UBSan. | The emitted `.wasm` is a standalone module with no imports. Run it in a Wasm host such as Node, a browser or wasmtime. That host is the sandbox. |
| `--run` / `--bench-run` (ARM64 in-process JIT) | **No.** Run trusted source only. | The JIT is not a sandbox. Generated code runs in the `bolt` process. Guard-page memory bounds, stack-exhaustion traps and code-size caps prevent accidental damage, but they are not a security boundary. |

## Compiler limits on untrusted source

- Input file size: at most 256 MiB, checked before allocation.
- Locals per function: 1,024. Statement nesting: 256. Diagnostics report `file:line:column` and exit with status 1.
- Embedded NUL bytes are rejected.
- Allocation failure exits cleanly. Nothing writes past a `Buffer` capacity, because every append goes through `reserve`.
- Output is written atomically to a temp file and renamed into place. Bolt refuses to overwrite the input.

## Assurance

- **Fuzzing:** `fuzz/libfuzzer.c` is a coverage-guided libFuzzer target built with real ASan + UBSan on Linux (`fuzz/linux-fuzz.sh`). Each input is compiled twice in watch mode, first a prefix and then the full text. A third pass checks that recompiling the identical source through the reuse path gives byte-identical Wasm. Crashes are kept in `fuzz/regressions/` and replayed in CI.
- **Differential:** `diff-oracle.mjs` checks Wasm against the JIT and against a JS oracle, including trap families.
- **Known fixed findings:** signed overflow in `constant()` when encoding immediates near `INT32_MAX`. It was found by the fuzzer and is fixed. The old code produced correct bytes only because the compiler happened to wrap.

## Caveat on macOS sanitizer builds

`zig cc` on macOS accepts `-fsanitize=address` without linking an ASan runtime. Earlier `.tools/bolt-asan` builds contained no AddressSanitizer. Sanitizer evidence counts only from the Linux clang builds, where `strings` finds `AddressSanitizer` in the binary.

## Reporting

Open a private security advisory on the repository, or email the maintainer. Do not file public issues for memory-safety bugs.
