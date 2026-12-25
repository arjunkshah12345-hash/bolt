# Changelog

## 0.3.0 — 2026-12-25

### Added
- The compiler runs in the browser. `playground/build.sh` builds `bolt.c` to a 54 KB WebAssembly module (`site/bolt.wasm`), and the site's playground compiles what you type, shows the module's bytes by section and runs any export in a worker that is stopped after 3 seconds. `playground-test.mjs` checks it against the CLI: byte-identical modules, identical diagnostics.
- A brand: the two-bar mark, the `bolt` lockup, carbon, paper and arc, Libre Franklin and Source Serif 4. The site is rebuilt around it, and `site/brand/` holds the guidelines page and the SVG and PNG files.

### Changed
- ARM64 JIT: `while` loops guarded by a comparison against a constant up to 4095 (previously below 64) test at the loop bottom, so `while (i < 80)` takes one branch per iteration. `(x ± c) * 2^s + d` and `((x ± c) << s) + d` become a shift and one add, since wrapping i32 arithmetic makes the two equal; SHA-1 message-schedule addresses take two instructions instead of three. SHA-1 runs about 3% faster and SHA-256 about 6%.
- ARM64 JIT: variable rotates `(x << r) | (x >>> (32 - r))` and `(x >>> r) | (x << (32 - r))` lower to `neg` + `ror` or a single `ror` instead of five instructions (Wasm and `rorv` both mask the count to 5 bits). MD5 runs about 10% faster.
- ARM64 JIT: more registers for cached memory words. x6 (division and select scratch, never handed out as an operand) and x30 (once the return address is saved) join the cache, and a loop whose first lowering never wrote some operand-stack registers is lowered again with them lent to the cache. BLAKE2s pins 13 of its 16 state words instead of 8; BLAKE2s and ChaCha20 run about 6% faster. `memory-fuzz.mjs` now generates `/` and `%`.
- ARM64 JIT: `~x & y`, `y | ~x` and `y ^ ~x` on an operand-stack temporary become one `bic`, `orn` or `eon` instead of `mvn` plus the operation (an inverted local is left alone). SHA-256, SHA-1 and MD5 run about 3% faster.
- ARM64 JIT: inside `while (i < C)` where `i` starts from a small constant and only grows by constant steps, `c + i * 4` loads and stores (and `c + (i ± k) * 4` stores) become one `add` and a `uxtw #2` scaled access instead of shift, add and access: `i` stays in [0, 2^20), so the sum cannot wrap. Loads of `(i - k)` words, which sit on store-forwarding chains, keep the old form because the scaled form measured slower there. SHA-256 runs about 2% faster. `memory-fuzz.mjs` now generates indexed accesses on loop counters, including negative starts and addresses near the end of memory.
- ARM64 JIT: add, sub, and, orr and eor of an operand-stack temporary just produced by `lsl` by 1–4 take it as a shifted-register operand (`add w, w7, w, lsl #2`), one instruction instead of two. Other shifts and rotates stay separate: as operands they cost latency on Apple cores, and SHA-256's sigma chains measured 4–6% slower with them. BLAKE2s message-word lookups use it; BLAKE2s runs about 1.5% faster.
- ARM64 JIT: chains of `+`, `^`, `&` and `|` reassociate so the operand that arrives last is combined last. When an associative op consumes a temporary just made by the same op, the JIT estimates each operand's dependency depth within the straight-line run and folds the new operand in with the earlier of the two. Loads computed in between slide up one slot. In SHA-1, `rotl(a, 5) + f + e + k + w` no longer waits on `a` for four adds; SHA-1 runs about 5% faster.
- ARM64 JIT: values cached in x6 are read in place by every operation except signed division and remainder (the only ones that use x6 as scratch), and a one-instruction constant that a local already holds from earlier in the same straight-line run is not set again (`r = f()` with an inlined `f` returning 0). ChaCha20's round loop drops from 131 to 116 instructions; ChaCha20 runs about 3% faster, BLAKE2s about 1.5%.
- ARM64 JIT: a variable-address `load32` or `load8` that feeds `local.set` loads straight into the local's register instead of a temporary plus `mov`. BLAKE2s runs about 8% faster.
- ARM64 JIT: the entry trampoline keeps the C return address on its stack frame instead of in x2, so x2 becomes another cache-only register. SHA-1 runs about 2.5% faster.

### Fixed
- ARM64 JIT miscompiled a local set from a cached memory word (`p = load32(20)`) and read right away (`store32(p + 1, u)`): the read dropped the `mov` that defined the local, leaving its register stale for later uses such as a following loop. Copy forwarding now applies only to operand-stack temporaries. Found by the extended `memory-fuzz.mjs`; present since 0.2.0.

## 0.2.0 — 2026-12-25

### Added
- MIT license.
- ARM64 JIT places memory at the start of a 4 GiB + 64 KiB reservation with only the declared pages mapped, so variable-address loads and stores need no compare and branch: an out-of-bounds access faults and a signal handler resumes at the bounds trap (`BOLT_NO_GUARD=1`, or a failed reservation, keeps explicit checks). w20 joins the cache registers. A reload of a frame slot just stored or loaded becomes a register move. SHA-256 and ChaCha20 run about 10% faster.
- ARM64 JIT caches constant-address memory words in registers and reads cached operands directly. x29, x3 and w21 are cache-only registers; loops carry cached words across iterations (lowered twice: preload before the loop, reload what died before each back edge) and lend the registers of locals they never touch. Stores are write-back with saves at labels, calls, returns, evictions and overlapping or aliasing accesses; an unsaved word at a branch or register overwrite is an internal error rather than wrong code. BLAKE2s and ChaCha20 run about 3× faster; constants on the left of commutative ops become immediates. `memory-fuzz.mjs` compares random memory programs (overlapping, aliasing, branches, loops, leaves, calls) against Wasm.
- ARM64 JIT runs `--memory` modules: `bolt --run|--bench-run module.wasm export args` takes a prebuilt Bolt module, maps its declared memory and lowers `load8/load32/store8/store32` with bounds checks (constant in-bounds addresses use fixed offsets and no check). `native-test.mjs` checks every access width at the memory edge, negative addresses, and the crypto drivers against Wasm.
- `corpus/crypto-bench.ts`, `bolt-to-rust.mjs` and `crypto-bench.mjs`: runtime of the crypto corpus on the JIT, Node/V8 Wasm and the same source translated to Rust under rustc `-O`, with matching checksums required.
- `corpus/crypto/`: SHA-256, SHA-1, MD5, BLAKE2s-256 and ChaCha20 transcribed from FIPS 180-4 and RFCs 1321, 7693 and 8439 as a 6-file `--project --memory` build (22.5 KB). `corpus/crypto-check.mjs` checks published vectors and 1,040 random inputs against OpenSSL; it and `corpus/hashes-check.mjs` now run in CI.
- `bolt --lsp`: Language Server Protocol server. Diagnostics come from the compiler itself, plus formatting, document symbols, hover and go to definition. A `bolt.project` file (the same arguments as `bolt --project`) links multi-file projects in the editor; `checksums/` and `corpus/hashes/` ship one.
- `lsp-test.mjs` and `ide-smoke.mjs` (headless Neovim), both in CI.
- `bolt --fmt [--check] file.ts… | -`: canonical, comment-preserving formatter. It only changes whitespace between tokens, re-lexes its output before writing and refuses on any token or comment mismatch. Files are replaced atomically with permissions kept; unchanged files are not rewritten. `--check` exits 1 if any file would change; unlexable input exits 2.
- `fmt-test.mjs` (run in CI) and `fmt-bench.mjs` with results in `bench-results/fmt.md`.

### Changed
- ARM64 JIT: `while` loops guarded by a local-vs-local or local-vs-small-constant comparison test at the bottom, so each iteration takes one branch instead of two. Calls save and restore only register slots that are read after the call (or anywhere in an enclosing loop), and skip saving parameters that are never reassigned. The stack check is one untaken branch, and an `if` on a comparison or value is one inverted branch in functions under 2 KB of Wasm. `node native-test.mjs` adds recursion, aliasing and far-branch cases.
- ARM64 JIT: the first 11 arguments pass in registers instead of through the callee's frame, and the return address is saved only once a call is reachable, so base cases of recursive functions touch no memory. An inlined helper, `return` or local assignment writes its result straight into the destination register instead of copying it. Helper calls run about 20% faster and Fibonacci(32) about 15% faster.
- ARM64 JIT: a function whose last statement is `return X OP self(args)` (OP one of `+ * & | ^`, with another self call in the statement) runs as one call plus a loop, as LLVM does. Leading statements are emitted twice so base cases stay cheap, and each iteration charges 16 bytes of return stack so runaway recursion still reports stack exhaustion. Fibonacci(32) is a further 21% faster, within about 7% of rustc `-O`.
- ARM64 JIT: 18 register slots (adds w22-w28), constants kept symbolic and folded through inlined code (`rotr(x, 7)` becomes one `ror`, `x ^ -1` one `mvn`), inlining of straight-line functions up to 192 bytes that store and return, two levels deep, and call-site liveness that ignores locals assigned outside every block before any later read. On the crypto corpus SHA-256 went from 4.2 ms to about 0.6 ms and SHA-1 from 2.4 ms to about 0.45 ms.
- Block-scoped `let`/`const` slots are reused once their block closes, so functions declare fewer Wasm locals. Every declaration initializes its slot, so behavior is unchanged.
- `native-bench.mjs --rust/--host` links the Rust control through `zig cc` when `ZIG` is set (or `.tools/ziglang/zig` is non-empty), so it runs without the Xcode command line tools.
- Diagnostics for unknown, duplicate or immutable locals, calling a local, wrong argument count and duplicate or reserved function names now point at the name instead of the token after it. `wrong argument count` and `duplicate function` previously reported different positions depending on declaration order. Messages and emitted Wasm are unchanged.
- Trailing commas are accepted in parameter lists, call arguments and memory intrinsics, as TypeScript allows and as Prettier and Biome emit when wrapping. Output for existing programs is byte-identical.

### Fixed
- `diff-oracle.mjs` treated `>>>` as producing an unsigned JS number, so `(x >>> 0) <= y` compared differently from Bolt's i32 semantics. At its default 24 cases this never triggered, but most seeds failed at 300+ cases. The oracle now wraps to i32, and 8 seeds × 400 cases pass.
- `build.sh` used `.tools/ziglang/zig` even when it was an empty placeholder, which exits 0 and builds nothing. Empty files are now skipped.

## 0.1.0 — 2026-12-17

### CI
- Hosted GitHub Actions: Linux gcc/clang, Linux ASan+UBSan with libFuzzer (5 min per push, 30 min nightly), macOS arm64 JIT suites, and a benchmark smoke on ubuntu x86_64, ubuntu arm64 and macOS arm64 runners.

### Fixed
- `constant()` checked the immediate range with signed `value + 64`, which overflowed for literals near `INT32_MAX`. That is undefined behavior in C. Found by the new libFuzzer target under UBSan. The emitted bytes are unchanged.
- Linux build: glibc doesn't expose `IOV_MAX` under `_POSIX_C_SOURCE`. Bolt now falls back to 1024 on Linux and the POSIX minimum of 16 elsewhere.

### Added
- `fuzz/`: coverage-guided libFuzzer target (`libfuzzer.c`) with real ASan + UBSan on Linux, plus a dictionary, seeds, regression inputs and a minimized corpus.
- `resource-bench.mjs`: peak RSS and wall time against rustc, rustc `-O`, zig cc and bun.
- `rivals-extra.mjs`: AssemblyScript (`-O0`/`-O3`), zig cc `-O0`, Bolt + `wasm-opt`, and esbuild/swc transpile-only lanes.
- `corpus/hashes`: MurmurHash3, XXH32, lookup3 `hashword` and FNV-1a as a multi-file project, checked against published vectors and the C originals.
- `ci/linux-local.sh` and `.github/workflows/{ci,release}.yml`.
- `SECURITY.md` threat model.

### Notes
- Earlier `.tools/bolt-asan` builds contained no ASan runtime: `zig cc` on macOS ignores `-fsanitize=address`. Sanitizer evidence now comes from Linux clang only.
