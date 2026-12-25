<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/brand/lockup-dark.svg">
    <img src="site/brand/lockup-light.svg" alt="Bolt" height="56">
  </picture>
</p>

**TypeScript in, Wasm out.** [Try the compiler in your browser](https://arjunkshah12345-hash.github.io/bolt/#playground) · [Brand](https://arjunkshah12345-hash.github.io/bolt/brand/)

Bolt compiles a small integer language with TypeScript syntax to standalone WebAssembly. It parses expressions by precedence and emits Wasm instructions as it goes, with no AST, external assembler, external linker or runtime imports. Function names use an open-addressed table, signatures are interned by arity, and forward calls are patched after parsing. On Apple Silicon it can also lower the internally generated Wasm to ARM64 and execute it directly.

For a scannable “world-class” gate checklist (narrow compile-speed claim vs overall quality vs runtime, evidence status, and unmet blockers), see [WORLD_CLASS.md](WORLD_CLASS.md). Measured rival tables stay in [COMPARISON.md](COMPARISON.md).

## Run

Use a POSIX system with a C11 compiler and Node.js. If the system compiler is unavailable, `uv pip install --target .tools ziglang==0.17.1` supplies a local compiler that the build script detects.

```sh
sh build.sh
./bolt example.ts example.wasm
node -e 'const bytes = require("fs").readFileSync("example.wasm"); WebAssembly.instantiate(bytes).then(({instance}) => console.log(instance.exports.gcd(270, 192)))'
node test.mjs
node native-test.mjs
node incremental.mjs
node stress.mjs
node project-test.mjs
```

The example prints `6`. The CLI writes a temporary file and renames it after successful compilation. Use distinct input and output paths.

## In the browser

`site/bolt.wasm` is this compiler built for WebAssembly (54 KB): `sh playground/build.sh` compiles `bolt.c` through `playground/bolt-wasm.c`, and the site's playground runs it on every keystroke. A compile error calls back into JavaScript, which throws to unwind the module, since the browser build has no Wasm exception handling. `node playground-test.mjs` checks that it writes byte-identical modules and identical diagnostics to the native CLI.

## Rotate benchmark against Bun and Rust

`node rivals.mjs` requires Bun, Node and rustup with `wasm32-unknown-unknown` installed. It runs rotate-mix, branch-heavy, and helper-call workloads with independent checksum validation, separate CLI compile vs Node execute timings, rotating order, and labeled artifact classes (Bolt/rustc→Wasm, Bun→JS). See [COMPARISON.md](COMPARISON.md) for the latest multi-workload medians and fairness gaps. Bolt recognizes complementary logical shifts joined by OR (`i32.rotr` / ARM64 `rorv`), drops trailing `| 0` identity ops, and folds pure same-local if/else assignments into Wasm `select` (ARM64 `csel`) without eagerly evaluating trapping or effectful arms.

## Single-file compiler throughput

`BASELINE=/path/to/previous/bolt node frontend-bench.mjs` compares full in-memory builds, including Wasm generation but not CLI startup or disk I/O. Each row uses `ceil(10000 / (locals + 1))` functions with one parameter each. Compare across builds within a row, not across rows. The harness checks byte-identical Wasm and runs every export against a JS reference. Apple M4, median of six alternating process medians, 31 builds per process after warm-up. Baseline SHA-256 `d4dceef3e07d8644b68a0499cea672e230b64c31d49a80159aafe304589b6771`, new binary as in the rotate benchmark.

| Extra locals per function | Before (ms) | After (ms) |
| ---: | ---: | ---: |
| 0 | 1.3015 | 0.9770 |
| 8 | 1.3400 | 0.8380 |
| 32 | 1.9720 | 0.7585 |
| 128 | 4.1185 | 0.7610 |
| 512 | 14.1815 | 0.8205 |
| 1,023 | 28.4665 | 0.9110 |

The scanner fast-paths single spaces and compares fixed-length tokens against zero-padded input. After six allocated slots the compiler switches from linear local lookup to a hash index with exact name comparisons. Leaving a nested block restores the previous bucket heads. The largest gain is on deliberately wide scopes, not typical small functions.

## Parallel projects

```sh
./bolt --project -j 4 --memory checksums/checksums.wasm checksums/*.ts
node checksums/run.mjs bolt.c project.h
node project-bench.mjs
```

The example prints CRC-32 and Adler-32 in hexadecimal for each input. The Node host streams file chunks into Wasm; the compiled functions process the bytes and carry checksum state between chunks. `project-test.mjs` and `project-bench.mjs` need Node 22.2+ for `node:zlib` CRC-32.

`./bolt --project [-j N] [--memory] output.wasm file.ts ...` reads and parses source files on up to N threads (1–64, default online CPU count capped at 64 and the number of files). Each source must define at least one function. The combined input limit is 256 MiB. This is a single shared namespace, not an ES module loader: function names must be unique, calls can cross files in either direction and only `export` functions are visible to the host. The serial linker assigns function indices in command-line order, then patches all calls. Projects use five-byte Wasm call indices, so expect identical bytes across worker counts but not necessarily against a concatenated single-file build.

`--watch-project` takes the same arguments and a newline on stdin for each build. It rereads every file, compares exact bytes and reparses changed files. If ordered names, arities and export flags match for every declaration (including private helpers), only changed units need call patches. Otherwise Bolt rebuilds the symbol index and relinks every unit. It always writes the full module via buffered segments and atomic replacement. Failed links or writes force a full relink on recovery; failed builds never replace the output. The finer-grained single-file worker is separate.

Successful JSON reports include `reused_files` (skipped parsing), `relinked_files` (units visited for patching), `jobs`, `read_parse_ns`, `link_ns`, `index_ns` (part of linking, including module prefix construction) and `total_ns` (including output).

### Paired linker benchmark (pre-rotate snapshot)

Run `node link-bench.mjs` or `BASELINE=/path/to/older/bolt node link-bench.mjs`. This synthetic 14,290,604-byte project has 32 files and 64,000 exports. The driver alternates compiler order, warms each mode once, then measures 11 fresh processes and 31 single-file edits at eight jobs. Edits change literal widths, revisiting each file three times before moving on. It validates the initial Wasm and checks every measured output byte-for-byte against a clean build. Wall time includes process launch or worker messaging and full output replacement, not reference builds or verification.

Apple M4, macOS arm64. Milliseconds, median / p95. Baseline SHA-256 `27cfe0f2b748521ddf159b010c8c65c7cb4f66673aca1c9e0e504543b8ec1a74`; new `c88142f31c7f2981bacd2395459225bbe6102922fbc6bef976610fae14922e87`.

| Mode | Previous wall | New wall | Previous link | New link |
| --- | ---: | ---: | ---: | ---: |
| Fresh | 13.184 / 31.366 | 12.663 / 17.997 | 3.479 / 15.586 | 2.522 / 3.020 |
| Edit | 6.931 / 12.075 | 4.006 / 13.285 | 2.880 / 3.266 | 0.040 / 0.078 |

Median edit latency fell 42%, but edit p95 increased 10%. The fresh wall difference is small relative to run variability. These are Bolt-to-Bolt measurements, not comparisons with Bun or rustc.

The current harness checks each compiler against its own clean binary so code generation can differ. It also checks all exports against JS before and after editing. Comparing the pre-rotate and rotate builds twice gave edit medians of 6.764 vs 9.879 ms and 5.261 vs 5.275 ms. No consistent incremental speedup from rotate folding.

`--memory` enables a growable exported Wasm `memory`, initially one 64 KiB page. `load8(address)` zero-extends a byte; `load32(address)` reads a little-endian i32. `store8(address, value);` and `store32(address, value);` write the low 8 or 32 bits. Unaligned addresses work; out-of-bounds accesses trap. These four names are reserved in this mode. This option is project-only; run the result natively with `./bolt --run out.wasm export args...`. The checksum example reserves the first 16 KiB for its CRC lookup tables; `initTable()` returns the first free byte.

### Parallel measurements

Apple M4, macOS arm64, Node 25.3.0, Zig 0.17.1 `cc -O3`. The benchmark generates 32 files with 64,000 exported four-round mixing loops and 32 cross-file helpers, totaling 14,162,444 source bytes. It checks every export against a JS reference, then compares each subsequent binary byte-for-byte with the first. Median milliseconds over nine fresh processes per worker count after one warm-up, rotating order. Wall time includes startup and disk I/O. Internal phase medians are measured separately and need not sum to wall time.

| Workers | Wall ms | Read + parse ms | Link ms |
| ---: | ---: | ---: | ---: |
| 1 | 26.462 | 19.231 | 2.872 |
| 2 | 17.584 | 10.207 | 2.759 |
| 4 | 12.334 | 5.548 | 2.528 |
| 8 | 10.988 | 3.992 | 2.441 |

This synthetic workload scales 2.41× end-to-end at eight workers with the new compiler above. On a 29 KB project the eight-worker median was **1.770 ms** versus **1.728 ms** at four workers. Process launch and filesystem noise make small differences unreliable.

### CRC execution

The checksum example processes inputs of at least 128 bytes in four independent lanes. Each lane advances its CRC by 16 bytes between words, then the four states are combined in order. Short inputs and tails use slicing-by-eight. This is an algorithm change, not an automatic compiler optimization.

On 1 MiB of repeated compiler source preloaded in memory, `node project-bench.mjs` measured **0.235 ms** for four lanes, **0.541 ms** for the slicing-by-eight control in the same Wasm module, and **0.026 ms** for Node zlib. Median of 63 samples after nine warm-ups, rotating order and checking results. Excludes streaming, copying into Wasm and initial table construction. Node zlib is still about nine times faster.

## Native execution

```sh
./bolt --run example.ts gcd 270 192
./bolt --run example.ts fibonacci 20
```

These print `6` and `6765` on macOS ARM64. `--run` and `--bench-run` also take a prebuilt `.wasm` from Bolt, such as a `--project --memory` build; the JIT gives it its declared memory (fixed size, zeroed) inside a 4 GiB + 64 KiB guard reservation, so out-of-bounds accesses fault and trap like Wasm without a compare per access (`BOLT_NO_GUARD=1` uses explicit checks). This is an in-process JIT, not a standalone native executable or a sandbox. Run trusted source only. It accepts decimal i32 arguments and prints a signed result. It parses the full source and indexes all Wasm bodies, but generates machine code only for the selected export and functions reachable through non-inlined calls. It uses a 4 MiB execution stack, at most 4,096 slots per frame and at most 128 MiB of machine code. Wasm output remains available without JIT support.

The JIT keeps the first eighteen frame slots in registers, passes the first eighteen arguments in them, saves the return address only once a call is reachable, and saves only slots read after a call (a local assigned outside every block before any later read is not live). Constants stay symbolic until a register is needed, so constant arguments fold through inlined code into immediates, `ror` and fixed memory offsets without bounds checks. It tests simple `while` guards at the loop bottom so each iteration takes one branch. Functions of up to 192 Wasm body bytes with no locals or control flow (stores, then a result) inline without a new frame, two levels deep. A call whose result is returned immediately becomes a tail jump when the callee is not the current function, so self-recursion still exhausts the stack while mutual recursion reuses the frame. `node native-test.mjs` compares native results with Wasm, including nested calls, register spills, 129 arguments, recursive call graphs, traps and generated expression trees.

### Native execution measurements

`./bolt --bench-run example.ts fibonacci 25` reports the signed result, generated code bytes, out-of-line function count, JIT setup time, batch size and median/p95 execution nanoseconds per call. Setup includes decoding the internal module and preparing executable memory, not parsing the source. Both harnesses double the batch until 31 samples each take at least 100 µs or the batch reaches 65,536 calls. Every result must match the warm-up. Bolt restores arguments before each batch and between calls inside it; Rust uses `black_box` on inputs and outputs.

Run `BASELINE=/path/to/older/bolt node native-bench.mjs --rust` with a baseline supporting `--bench-run`. Both the baseline and `--rust` are optional; without CLT `ld`, set `ZIG=/path/to/zig` to link the Rust control through `zig cc`. Apple M4, rustc 1.97.0 `-O -C target-cpu=native`, median of four process medians, alternating order, results checked against Wasm. Execution only, milliseconds. The stack JIT column is from an earlier run; the other two were measured together (2026-12-24, load average about 26, so ranges overlap):

| Workload | Stack JIT | Register JIT | Native Rust |
| --- | ---: | ---: | ---: |
| Mixer, 1M rounds | 7.4040 | 1.3185 | 1.5926 |
| Branches, 500k iterations | 3.1035 | 0.9535 | 0.8857 |
| Helper calls, 200k iterations | 1.3655 | 0.3405 | 0.4230 |
| Recursive Fibonacci(25) | 0.5000 | 0.3080 | 0.2844 |

On Fibonacci(32), alternating 21 process pairs, the register JIT takes 9.16 ms and Rust 8.54 ms. Like LLVM, Bolt turns `return X OP self(args)` (OP one of `+ * & | ^`) into one call plus a loop, so `f(n-1)+f(n-2)` makes one call per iteration.

Bolt uses conditional selects for short nontrapping assignments and replaces eligible positive countdown sums with arithmetic. The million-term sum took 2.6015 ms on the stack JIT, versus 4.852 ns on the register JIT and 0.808 ns on Rust. At this scale call and argument handling dominate; these are not loop throughput measurements.

Real code: `node crypto-bench.mjs` runs the crypto corpus through `corpus/crypto-bench.ts` (16 KiB input, 4 rounds) on the JIT, on Node/V8 Wasm, and as Rust generated from the same source by `bolt-to-rust.mjs` (wrapping arithmetic, Wasm shift and trap semantics, the same bounds-checked 64 KiB memory) under rustc 1.101.0 `-O -C target-cpu=native`. All three must return the same checksum. Median of 21 rotating rounds, microseconds, Apple M4 at load average about 30 (2026-12-25). The machine was shared, and a run lands on a performance or an efficiency core, so single samples move by up to 20% for all three; compare medians:

| Kernel | Bolt JIT | rustc -O | Node Wasm |
| --- | ---: | ---: | ---: |
| SHA-256 | 649 | 668 | 1184 |
| SHA-1 | 490 | 605 | 539 |
| MD5 | 309 | 430 | 349 |
| BLAKE2s | 398 | 330 | 1675 |
| ChaCha20 | 381 | 284 | 1404 |

BLAKE2s and ChaCha20 keep their state in linear memory at fixed addresses. The JIT caches those words in registers: x29, x3 and w21 belong to the cache, temporaries above the operand stack are borrowed, and inside a loop the locals it never touches are spilled so their registers join the cache. A loop is lowered twice when its back edge still holds cached words: the second pass loads them before the loop and reloads only those that died before each back edge. Stores are write-back, saved at labels, calls, returns, evictions, overlapping or aliasing accesses and before the operand stack reaches a register; the JIT refuses to emit a branch or overwrite a register while a word is unsaved. Against the build before register caching, BLAKE2s takes 0.33× and ChaCha20 0.34× the time. `node memory-fuzz.mjs` compares random memory programs against Wasm.

`BASELINE=.tools/pre-tail node native-bench.mjs` on the workloads above was flat within run noise (mixer 1.419 vs 1.395 ms; branches 1.438 vs 1.474 ms; helper calls 0.507 vs 0.502 ms; Fibonacci 0.618 vs 0.552 ms). Mutual even/odd at depth 2,000 took 17.750 µs before tail calls and 4.648 µs after (median of 12 process medians, alternating order), with generated code 260 → 212 bytes. Depth 400,000 exhausted the pre-tail stack JIT and completed after; depth 5,000,000 also completed. Division traps through a tail call and self-recursive `recurse` still report stack exhaustion. SHA-256 `2fbf6f5aa3e19af35af2953fbaf7327d1287715f48db71ba336dd694b223ed20`; baseline `a709ce0e8a351f4eeda54fe0a8a482db907ce7247e0f3b42edaa0c4ea8911530`.

For one entry out of 10,000 independent exports, native code dropped from 1,360,024 to 108 bytes. End-to-end `--run` took 4.3993 vs 3.7165 ms (20 fresh processes each after warm-up). Parsing and Wasm generation still cover all exports. Stack JIT SHA-256 `bd6f4bd6d342e4743f574f7e8aa171854ee00eb5b8e6091e7ee70c773c05e73f`, register JIT as in the rotate benchmark.

## Incremental builds

`./bolt --watch input.ts output.wasm` waits for a line on stdin per build, including the first. An editor can send a newline after saving and read one JSON status line from stdout. Diagnostics go to stderr. EOF exits. This is a persistent worker protocol, not filesystem polling.

Unchanged functions at the same ordinal are matched byte-for-byte through their closing brace. Calls to earlier declarations must still resolve to the same index and arity; forward references are relinked. The worker retains the last successful snapshot after errors. It still reads the whole file, rebuilds module sections and atomically replaces the full output. Inserting a function can invalidate the subsequent ordinal matches.

`node incremental.mjs` changes one function on each of 31 builds of a 10,000-function file. On this M4, 9,999 functions were reused per edit. Median compilation took **0.789 ms** (p95 0.912 ms), or **2.722 ms** including source read and output replacement (p95 3.946 ms). Worker timings exclude client-side messaging. `./bolt --bench input.ts` measures 31 full in-memory builds with one warm-up and no function reuse; the final file took 2.626 ms median. These measurements are not CLI startup timings.

## Formatting

`./bolt --fmt file.ts...` rewrites files in place in one canonical style: 4-space indent, `{` on the opening line, single spaces around binary operators, comments kept. It never wraps lines. `./bolt --fmt -` reads stdin and writes stdout. `--check` lists files that would change and exits 1 without writing. Unchanged files are not rewritten; changed files are replaced atomically with their permissions kept.

Formatting only changes whitespace between tokens. Before writing, Bolt re-lexes its own output and refuses unless every token and comment matches the input. Input it can't lex (an unterminated comment, a NUL byte) is left untouched and exits 2.

`node fmt-test.mjs` checks idempotence, that every repo source and fuzz input compiles to identical Wasm (or the identical diagnostic) after formatting, and that random whitespace changes format back to the same bytes. `node fmt-bench.mjs` compares against Prettier and Biome ([results](bench-results/fmt.md)); those tools parse all of TypeScript and wrap lines, so the comparison covers only this dialect.

## Editor support

`./bolt --lsp` is a Language Server Protocol server on stdin/stdout. It provides diagnostics as you type, formatting (the `--fmt` printer), document symbols, and hover and go to definition for functions, parameters and locals. Diagnostics come from the compiler itself, so the editor and the CLI always report the same error at the same place. Bolt stops at the first error, so each file has at most one diagnostic.

For multi-file projects, put a `bolt.project` file in the project directory. It lists the same arguments as `bolt --project`: one source path per line, relative to the file, plus an optional `--memory` line. `#` starts a comment. The server links every listed file, with open buffers taking precedence over disk, so cross-file calls resolve and link errors appear in the file that caused them. `checksums/`, `corpus/hashes/` and `corpus/crypto/` include one. A file outside any project is checked exactly as `bolt file.ts out.wasm` compiles it.

Any LSP client works. In Neovim 0.9 or later:

```lua
vim.api.nvim_create_autocmd('FileType', {pattern = 'typescript', callback = function()
  vim.lsp.start({name = 'bolt', cmd = {'/path/to/bolt', '--lsp'},
                 root_dir = vim.fs.dirname(vim.fs.find({'bolt.project', '.git'}, {upward = true})[1])})
end})
```

`node lsp-test.mjs` checks the protocol, edits, UTF-16 positions, projects, formatting and navigation, and that every repo source and valid-UTF-8 fuzz input gets the same diagnostic from the server as from the CLI. `node ide-smoke.mjs` drives the server from headless Neovim (`editors/nvim-smoke.lua`): diagnostics across files, clearing on edit, formatting, hover, definition and symbols. Both run in CI.

## Language

- Optional `type i32 = number;` header for TypeScript tools. Bolt always uses signed 32-bit integers, **not** JavaScript number semantics.
- Functions require `i32` parameters and result annotations. `export` exposes a function. Calls support forward references and mutual recursion.
- `let`, `const`, assignment, `while`, `break`, `continue`, `if`/`else`, `return`, braces and semicolons. Variables require initializers. No local shadowing. All paths must return; loops alone do not prove a return.
- ASCII identifiers, decimal literals through 4294967295, line and block comments. Arithmetic wraps; signed division truncates toward zero. Zero divisors and signed division overflow trap. Bitwise operators and shifts use Wasm i32 semantics. Comparisons and `!` return 0 or 1.
- Limits: 256 MiB input, 1,024 parameter/local slots per function, 256 combined block/expression nesting levels. No objects, strings, floats, ES modules, generics, general TS checking or standalone native executable backend.

## Earlier single-file compile latency snapshot

Apple M4, macOS arm64, Node 25.3.0, Zig 0.17.1 `cc -O3`, Bun 1.4.2, rustc 1.97.0. Milliseconds, median of nine fresh processes after one warm-up per tool and size. Order rotates; timings include launch, file input and output, not execution. No cache flushing.

| Exported functions | Bolt → Wasm | Bun → JS | rustc → Wasm |
| ---: | ---: | ---: | ---: |
| 1 | 4.427 | 34.060 | 65.100 |
| 1,000 | 4.752 | 35.440 | 219.090 |
| 10,000 | 8.831 | 57.926 | 2,179.682 |

```sh
rustup target add wasm32-unknown-unknown
node bench.mjs
```

The harness generates independent multiply/add/shift/XOR functions with distinct constants. Bolt and `bun build --no-bundle` read identical TS (927,799 bytes at 10,000 exports); rustc reads equivalent Rust (1,017,780 bytes) with optimizations and overflow checks off. It loads each final artifact and checks every export at five inputs outside the timer. It reports ranges as well as medians.

This measures one synthetic workload, not runtime performance or a world ranking. Bun emits JavaScript, Rust checks a much richer language and links a cdylib, and Bolt supports only a narrow integer dialect. Startup dominates tiny inputs. See [the same-source Wasm comparison](COMPARISON.md) for AssemblyScript measurements using loops, calls and branches, both fresh and in memory.

## License

MIT. See [LICENSE](LICENSE).
