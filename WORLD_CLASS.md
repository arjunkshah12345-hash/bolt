# World-class checklist (Bolt)

**Verdict today:** Bolt is **not** defensible as “world’s best compiler,” “best TypeScript,” or “best runtime.” A **narrow compile-speed claim** is the only ranking-shaped statement evidence can support, and even that still fails several gates below.

## Claim boundaries

| Layer | What it means | Allowed claim today |
| --- | --- | --- |
| **Compile speed** | Latency to produce an artifact from source (cold CLI, warm in-memory, edit/watch) | **Candidate only**, scoped below — not “world’s best” until unmet gates pass |
| **Overall quality** | Correctness + semantics + tooling + portability + security + release discipline | **Not claimed** — many gates unmet |
| **Runtime** | Time to execute compiled code (Node Wasm, ARM64 JIT, rivals’ native hosts) | **Not claimed** — competitive on some kernels; trails `rustc -O` on branches; Bun/JSC differs by design |

### Defensible narrow compile-speed claim (draft, not endorsed as proven)

> On **Apple M4 / macOS arm64**, for Bolt’s **narrow signed-i32 dialect with TypeScript surface syntax** compiling to **standalone Wasm** (no imports), on the **synthetic integer kernels** in `rivals.mjs`, `rivals-project.mjs`, `bench.mjs`, `compare.mjs`, and in-memory `--bench` / `frontend-bench.mjs`, Bolt’s **fresh CLI and in-memory compile latency** is lower than **Bun→JS**, **rustc→`wasm32-unknown-unknown`**, and **AssemblyScript→Wasm** under the labeled artifact/fairness caveats in [COMPARISON.md](COMPARISON.md) and [README.md](README.md).

**Explicitly out of claim:** general TypeScript/Rust quality; optimized LLVM output quality; Bun runtime; ARM64 JIT vs all native compilers; Linux/x86; real projects; peak RSS; “fastest compiler in the world.”

**Evidence class:** single-machine, author-run, synthetic corpora. Treat published ms as **historical snapshots** unless re-run with pinned SHAs on quiet hardware.

---

## Status legend

| Tag | Meaning |
| --- | --- |
| **PASS** | Measurable criterion met with current harness + recorded evidence |
| **PARTIAL** | Harness or evidence exists; scope/fairness/repeatability incomplete |
| **FAIL** | Criterion not met by available evidence |
| **MISSING** | No harness, no recorded run, or no dependency in-tree |
| **HISTORICAL** | Numbers in README/COMPARISON for a prior binary SHA; re-verify before citing |

---

## Gate index (priority order)

1. [G1 Claim hygiene](#g1-claim-hygiene)
2. [G2 Fair same-target competition](#g2-fair-same-target-competition)
3. [G3 Fast compilers beyond Bun/Rust](#g3-fast-compilers-beyond-bunrust)
4. [G4 Real corpora](#g4-real-corpora)
5. [G5 Cold / warm / edit / build metrics](#g5-cold--warm--edit--build-metrics)
6. [G6 Resource metrics](#g6-resource-metrics)
7. [G7 Runtime metrics (separate from compile)](#g7-runtime-metrics-separate-from-compile)
8. [G8 Repeatability & independent hardware](#g8-repeatability--independent-hardware)
9. [G9 Semantics & correctness](#g9-semantics--correctness)
10. [G10 Fuzzing](#g10-fuzzing)
11. [G11 Security](#g11-security)
12. [G12 Portability](#g12-portability)
13. [G13 Language features](#g13-language-features)
14. [G14 Developer tooling](#g14-developer-tooling)
15. [G15 Release / CI](#g15-release--ci)
16. [G16 Baseline preservation](#g16-baseline-preservation)

---

## G1 Claim hygiene

| Field | Content |
| --- | --- |
| **Pass criteria** | Public docs never say “world’s best/fastest” without the narrow claim + failed gates; compile vs runtime vs overall quality labeled; every table cites SHA, machine, command |
| **Status** | **PARTIAL** — README already rejects world ranking for `bench.mjs`; COMPARISON labels fairness gaps; no single claim page existed before this file |
| **Commands** | `rg -n 'world|fastest|best' README.md COMPARISON.md WORLD_CLASS.md` |
| **Evidence** | [README.md](README.md) single-file latency disclaimer; [COMPARISON.md](COMPARISON.md) rivals scope labels |
| **Dependencies** | Keep this file and COMPARISON updated when adding rivals |

---

## G2 Fair same-target competition

| Field | Content |
| --- | --- |
| **Pass criteria** | Same IR/artifact class compared when claiming same-target speed; Bun→JS and unoptimized rustc Wasm labeled non-comparable size/pipeline; Bolt `-j` not counted as free win vs serial rivals; checksums match every timed artifact |
| **Status** | **PARTIAL** — Bolt↔rustc Wasm and Bolt↔asc Wasm exist; Bun labeled JS; `BOLT_JOBS=1` used in multi-file rivals; rustc `-O` called out; **app-suite** adds practical same-target Wasm (Bolt/zig-cc/rustc) with rustc `strip=debuginfo` |
| **Commands** | `RIVALS_ROUNDS=8 RIVALS_COUNTS=4,256 node rivals.mjs`; `RIVALS_PROJECT_ROUNDS=8 RIVALS_PROJECT_CONFIGS=uniform:512,uneven:768 node rivals-project.mjs`; `node compare.mjs`; `ZIG=.toolchain-private/ziglang-0.17.1/extract/ziglang/zig ROUNDS=8 nice -n 15 node app-suite-bench.mjs` |
| **Evidence** | [COMPARISON.md](COMPARISON.md) multi-workload + multi-file + AssemblyScript sections (**HISTORICAL** SHAs); [APP-SUITE-EVIDENCE.md](APP-SUITE-EVIDENCE.md) (Bolt SHA `f9970d…`, rustc `-C strip=debuginfo` matches `app-suite-bench.mjs`) |
| **Dependencies** | Bun, rustup `wasm32-unknown-unknown`, optional AssemblyScript under `.tools`; validated zig for C→Wasm lane |

**Gaps:** no lockstep “identical Wasm bytes” vs rivals (different ABIs/codegen); Bun never same-target Wasm; no wasm-opt/binaryen same-pipeline rival.

---

## G3 Fast compilers beyond Bun/Rust

| Field | Content |
| --- | --- |
| **Pass criteria** | At least one additional **fair** lane each for: (a) another TS/Wasm or integer→Wasm compiler, (b) a deliberately tiny/fast C or Wasm toolchain class, (c) a transpile-only baseline (swc/esbuild) labeled as **not** same-target — all with checksum or golden outputs |
| **Status** | **PASS** (single machine) — (a) AssemblyScript default and `-O3`; Bolt + binaryen `wasm-opt -O2` pipeline; (b) `zig cc -O0` C→Wasm (fast/debug class); (c) esbuild CLI + `transformSync`, swc `transformSync`, labeled JS / not same-target. Every Wasm lane matches Bolt on 15 exports × 10 vectors including traps. Cranelift/wasmtime not included (different input language). |
| **Commands** | `ZIG=.toolchain-private/ziglang-0.17.1/extract/ziglang/zig ROUNDS=15 nice -n 15 node rivals-extra.mjs` |
| **Evidence** | [bench-results/rivals-extra.md](bench-results/rivals-extra.md) (Bolt `ed205e2d…`, Apple M4): cold CLI Bolt **4.52 ms**; esbuild strip 15.66; zig cc -O0 170.9; Bolt+wasm-opt 640.8; asc 1,056.9; asc -O3 1,228.1. Warm in-process Bolt **0.016 ms** vs swc 0.573 / esbuild 1.127 (JS lanes do strictly less work: type strip only). |
| **Dependencies** | `.tools/node_modules`: assemblyscript@0.28.8 (brings binaryen), esbuild@0.25.0, @swc/core@1.10.0 |

---

## G4 Real corpora

| Field | Content |
| --- | --- |
| **Pass criteria** | ≥1 non-synthetic multi-file corpus from real code (or extracted integer kernels from production sources) with license, pinned revision, expected exports/checksums; cold + edit timings published |
| **Status** | **PASS (minimum bar)** — `corpus/hashes/`: MurmurHash3_x86_32 (SMHasher, public domain), XXH32 (xxHash spec, BSD-2), lookup3 `hashword` (public domain), FNV-1a (public domain) as a 5-file `--project --memory` build with a shared helper. Pinned by published test vectors, not upstream commit SHAs. **Small (4,283 bytes)**: proves real-code correctness, not large-codebase scale. Second corpus `corpus/crypto/` (22,524 bytes, 6 files, 21 functions): SHA-256 and SHA-1 (FIPS 180-4), MD5 (RFC 1321), BLAKE2s-256 (RFC 7693), ChaCha20 (RFC 8439), transcribed from the specifications with constant tables generated from their definitions. Combined real-code corpus **26.8 KB**: still far from large-codebase scale. |
| **Commands** | `node corpus/hashes-check.mjs`; `node corpus/crypto-check.mjs`; `ZIG=… ROUNDS=21 nice -n 15 node corpus/hashes-bench.mjs` |
| **Evidence** | hashes-check: 10 published vectors + 352 randomized comparisons vs independent JS refs. [bench-results/hashes.md](bench-results/hashes.md): cold project **4.36 ms**, `--watch-project` single-file edit **1.09 ms** wall (0.91 ms internal), vs `zig cc` on the C originals 165 ms (-O0) / 176 ms (-O2); Bolt and C outputs cross-checked. crypto-check: 10 RFC/FIPS vectors + 1,040 comparisons against OpenSSL (`node:crypto`) at every length 0–200 bytes plus 255 B–1 MiB; cold serial project build ≈0.95 ms on the dev M4 (in-process `total_ns`, 5 runs, loaded machine). Both checks run in CI. |
| **Dependencies** | Validated zig for the C lane |

---

## G5 Cold / warm / edit / build metrics

| Field | Content |
| --- | --- |
| **Pass criteria** | Separate published medians for: cold CLI (process+I/O), warm in-memory (`--bench` / `frontend-bench.mjs`), single-file `--watch`, project `--watch-project` edit, multi-worker `-j` fresh; Wasm/export checks on every measured path |
| **Status** | **PARTIAL** — harnesses exist; numbers are **HISTORICAL** single-machine |
| **Commands** | `sh build.sh`; `node bench.mjs`; `BASELINE=./.tools/pre-speed34 node frontend-bench.mjs`; `node incremental.mjs`; `node link-bench.mjs`; `node project-bench.mjs`; `nice -n 15 env BASELINE=./.tools/pre-speed34 BOLT=./bolt JOBS=8 GROUPS=32 EXPORTS=2000 FRESH=21 EDITS=25 LAYOUTS=uniform node .tools/pair-bench.mjs` |
| **Evidence** | README parallel/incremental/frontend tables; COMPARISON pair-bench speed notes; current `bolt` SHA-256 `ed205e2d294d6f0e8c8159e9f7b79f162968b75513e61ed1f56d3043e909a184` (fuzz-fix build; previous `f9970d…` preserved as `.tools/pre-fuzzfix`) |
| **Dependencies** | Node; optional baseline binary under `.tools/pre-speed*` (do not delete) |

**Note:** At 512–768 multi-file exports with `-j 1`, COMPARISON reports **startup/I/O** still dwarfs link — scale before claiming linker leadership.

---

## G6 Resource metrics

| Field | Content |
| --- | --- |
| **Pass criteria** | Peak RSS / wall for cold builds on fixed corpora; compared to rivals on same machine |
| **Status** | **PASS** (single machine) — Bolt has the lowest peak RSS on both corpora by 9× or more |
| **Commands** | `ZIG=… ROUNDS=7 JSON_OUT=bench-results/resource.json nice -n 15 node resource-bench.mjs` (uses `/usr/bin/time -l`/`-v`; rustc resolved to the sysroot binary, not the rustup shim) |
| **Evidence** | [bench-results/resource.json](bench-results/resource.json). app-suite peak RSS: Bolt **1.4 MiB**, bun build (JS) 12.6, zig cc -O2 35.7, rustc 80.1, rustc -O 86.4. large-4000: Bolt **3.0 MiB / 11.2 ms**, bun build 39.2 MiB, rustc 347 MiB / 2.7 s, rustc -O 1,168 MiB / 72.8 s. All Wasm outputs validated. |
| **Dependencies** | No thread-count or temp-disk columns yet |

---

## G7 Runtime metrics (separate from compile)

| Field | Content |
| --- | --- |
| **Pass criteria** | Compile and execute never mixed in one “fastest” headline; Node Wasm execute and native-host execute both checksummed; Bolt JIT vs rustc `-O` vs Bun runtime documented as different hosts |
| **Status** | **PARTIAL** — rivals split compile/execute; `native-bench.mjs --host` exists. Register JIT vs rustc `-O -C target-cpu=native` (README table, 2026-12-24, load average about 26): mixer 0.83×, branches 1.08×, helper calls 0.81×, recursive Fibonacci(25) 1.08× (Fibonacci(32) 1.07×). `native-bench.mjs --host` with 21 rounds at load about 14 agreed on mix, branches and calls. The JIT now applies LLVM's accumulator-recursion rewrite (`return X OP self(args)` becomes one call plus a loop), keeping the accumulator in a frame slot and charging 16 bytes of return stack per iteration so runaway recursion still traps. Within run noise of rustc on all four kernels, but the machine was not idle: re-run on a quiet one before claiming a win. Real code (`node crypto-bench.mjs`, crypto corpus vs the same source translated to Rust, matching checksums, 21 rotating rounds at load average about 30, 2026-12-25, medians): Bolt beats rustc on MD5 (0.72×), SHA-1 (0.81×) and SHA-256 (0.97×) and trails on BLAKE2s (1.21×) and ChaCha20 (1.34×). The machine was shared and runs land on performance or efficiency cores, so rustc's own SHA samples span 590–800 µs; re-run on a quiet machine before calling SHA-256 a win. Memory sits in a guard reservation, so variable-index accesses carry no bounds compare; the remaining gap is register count (18 slot registers plus 4 cache registers vs LLVM's full allocation) and spills in deep expressions. Against Node/V8 Wasm, Bolt is 3.7× faster on ChaCha20, 4.2× on BLAKE2s, 1.8× on SHA-256, 1.13× on MD5 and 1.10× on SHA-1. |
| **Commands** | `node rivals.mjs`; `node native-bench.mjs --host`; `node native-bench.mjs --rust`; `./bolt --bench-run example.ts fibonacci 25` |
| **Evidence** | COMPARISON same-host native + rivals execute tables (**HISTORICAL**); README native measurements |
| **Dependencies** | Bun; rustc; macOS ARM64 for Bolt JIT |

**CRC note:** `project-bench.mjs` shows Node zlib ~9× faster than Bolt Wasm lanes on 1 MiB — algorithm/host gap, not compile-speed evidence.

---

## G8 Repeatability & independent hardware

| Field | Content |
| --- | --- |
| **Pass criteria** | Scripted reproduce from clean clone; pinned tool versions; ≥2 independent machines/arch with overlapping medians or published disagreement; quiet/nice protocol documented |
| **Status** | **PASS** — hosted GitHub runners (independent of the dev M4) reproduce the headline: `bench.mjs` medians at 10,000 exports are Bolt 6.07 / Bun 43.9 / rustc 1310 ms on ubuntu-24.04 x86_64, 6.32 / 36.3 / 1494 ms on ubuntu-24.04-arm, 4.12 / 20.5 / 1203 ms on macos-15 arm64 (VM). Same ordering on every machine and size; all outputs correctness-checked. Correctness also reproduces in local Linux containers via `ci/linux-local.sh`. Bare-metal non-Apple hardware is still untested. |
| **Commands** | CI job `bench` (`.github/workflows/ci.yml`); `docker run --rm -v "$PWD":/src:ro node:22-bookworm sh /src/ci/linux-local.sh` (add `--platform linux/amd64` for x86_64) |
| **Evidence** | [bench-results/hosted-bench.md](bench-results/hosted-bench.md) (Actions run 49958108444 / 49959078570) |
| **Evidence** | Linux aarch64 gcc 12.2 Bolt `1433611c…`; Linux x86_64 gcc 12.2 Bolt `eb739633…`; all 6 suites pass on both |
| **Dependencies** | Second physical host or hosted CI runners |

---

## G9 Semantics & correctness

| Field | Content |
| --- | --- |
| **Pass criteria** | Documented i32 / trap / shift / div semantics; suite covering precedence, traps, project link, watch reuse, native↔Wasm differential; ASan+UBSan clean on suites |
| **Status** | **PARTIAL** — all suites clean under **real** Linux ASan+UBSan (earlier macOS `bolt-asan` had no ASan runtime: zig cc ignores `-fsanitize=address` there, so that evidence is withdrawn); strong local suites + seeded `diff-oracle.mjs` (Wasm↔JIT↔JS oracle, intentional trap families); no formal spec / conformance suite vs Wasm or TS |
| **Commands** | `node test.mjs`; `node native-test.mjs`; `node project-test.mjs`; `node stress.mjs`; `node incremental.mjs`; `node diff-oracle.mjs --seed 3237998145`; `node diff-oracle.mjs --seed 3237998145 --probes-only`; ASan+UBSan (real, Linux clang 18): build `.tools/linux-asan/bolt` and run all suites with `BOLT=` (see CHANGELOG); `node verify-local.mjs --suite full --timeout-ms 300000` |
| **Evidence** | Language section in README; suite files; COMPARISON ASan notes; `diff-oracle` trap classification/replay (`--case` / `--probes-only`); [VERIFY_LOCAL.md](VERIFY_LOCAL.md) |
| **Dependencies** | Node 22.2+ for some project CRC tests; Zig/cc for ASan build |

---

## G10 Fuzzing

| Field | Content |
| --- | --- |
| **Pass criteria** | Continuous or nightly grammar/byte fuzz of parser+project+JIT paths; crash/hang budget; corpus minimized in-repo or OSS-Fuzz; no known open crashers |
| **Status** | **PASS locally / continuous pending hosting** — coverage-guided libFuzzer target `fuzz/libfuzzer.c` (frontend, Wasm emitter and incremental-reuse path; asserts reuse output is byte-identical) under real ASan+UBSan. 4 workers × 10 min ≈ **1.33M execs, 0 crashes** after fixing the one finding (signed overflow in `constant()`). Corpus minimized to 584 files in `fuzz/corpus`; crashers kept in `fuzz/regressions`. Nightly 30-min job runs on hosted CI (see G15). **JIT path is not under libFuzzer** (macOS-only); it is covered by `diff-oracle.mjs`. |
| **Commands** | `docker run --rm -v "$PWD":/src -w /src silkeh/clang:18 sh fuzz/linux-fuzz.sh 600 4` |
| **Evidence** | `fuzz/regressions/ubsan-constant-overflow-*.ts`; edge coverage plateaued at 582 |
| **Dependencies** | Docker (Colima) + `silkeh/clang:18` |

---

## G11 Security

| Field | Content |
| --- | --- |
| **Pass criteria** | Untrusted-input threat model written; JIT not advertised as sandbox; memory-safe bounds on compiler buffers under fuzz; optional Wasm sandbox story for outputs; no silent UB in release builds |
| **Status** | **PASS for compiler → Wasm** — [SECURITY.md](SECURITY.md) threat model; ASan+UBSan fuzzing; UB finding fixed; emitted Wasm has no imports and the host is the sandbox. **JIT stays trusted-source-only by design** (documented, not a sandbox). |
| **Commands** | See G10 and G9 |
| **Evidence** | SECURITY.md; G10 run; Linux ASan+UBSan suites clean |
| **Dependencies** | Hosted continuous fuzzing to keep it true |

---

## G12 Portability

| Field | Content |
| --- | --- |
| **Pass criteria** | Wasm CLI builds+tests on Linux x86_64 and macOS arm64; document JIT as Apple Silicon-only; endianness/threading assumptions listed |
| **Status** | **PASS** — macOS arm64 (zig cc), Linux arm64 (gcc 12, native VM), Linux x86_64 (gcc 12, emulated) all pass all non-JIT suites. Fixed a real Linux build break (`IOV_MAX` under glibc). JIT is macOS ARM64-only by design. |
| **Commands** | `ci/linux-local.sh` (see G8) |
| **Evidence** | G8 hashes; `CHANGELOG.md` |
| **Dependencies** | None |

---

## G13 Language features

| Field | Content |
| --- | --- |
| **Pass criteria** | For world-class **language**: modules, richer types, strings/floats, etc. For world-class **narrow dialect compiler**: feature set frozen+documented with intentional non-goals |
| **Status** | **PASS** as narrow dialect non-goals; **FAIL** as general language — no objects/strings/floats/ESM/generics/TS checking/native exe backend |
| **Commands** | Read Language section; negative tests in `test.mjs` / project suites |
| **Evidence** | README Language limits |
| **Dependencies** | None for non-goals; huge scope if goals expand |

---

## G14 Developer tooling

| Field | Content |
| --- | --- |
| **Pass criteria** | Formatter or style guide; editor/`--watch` protocol documented (exists); diagnostics stable; optional LSP; IDE smoke test |
| **Status** | **PASS** — formatter (`--fmt`, token-preserving); LSP server (`--lsp`: diagnostics from the compiler itself, formatting, symbols, hover, definition, `bolt.project` multi-file linking); IDE smoke test in headless Neovim; `--watch` / `--watch-project` JSON protocol. All in CI. Diagnostic positions are stable: name errors point at the name, independent of declaration order. Not done: rename, completion, references; no packaged VS Code extension. |
| **Commands** | `./bolt --lsp`; `node lsp-test.mjs`; `node ide-smoke.mjs`; `./bolt --fmt [--check] file.ts…`; `node fmt-test.mjs`; `node fmt-bench.mjs`; `./bolt --watch input.ts output.wasm`; `./bolt --watch-project …` |
| **Evidence** | README Editor support / Formatting / Incremental / Parallel projects; `lsp-test.mjs` (1,923 checks; 384 inputs give the same diagnostic from the server as from the CLI); `ide-smoke.mjs` + `editors/nvim-smoke.lua`; `fmt-test.mjs` (1,003 checks: idempotence, identical Wasm or diagnostic for every repo source and fuzz input, whitespace-perturbation canonicality); `bench-results/fmt.md` |
| **Dependencies** | LSP design if pursued |

---

## G15 Release / CI

| Field | Content |
| --- | --- |
| **Pass criteria** | Automated CI on PR: build + unit suites + ASan; pinned benchmark smoke; release tags with binary SHA; changelog |
| **Status** | **PASS** — hosted at the private repo `arjunkshah12345-hash/bolt`. Every push and PR runs Linux x86_64 gcc+clang suites, Linux ASan+UBSan suites, a libFuzzer regression replay plus 5 min of fuzzing (30 min nightly; first hosted run: 3.57M execs, 0 crashes), the macOS arm64 JIT suites, and a pinned benchmark smoke on three runner types. `release.yml` builds tagged binaries with SHA-256 files. [CHANGELOG.md](CHANGELOG.md). |
| **Commands** | Local stand-ins: `node verify-local.mjs --suite full --timeout-ms 300000`; `ci/linux-local.sh`; `fuzz/linux-fuzz.sh` |
| **Evidence** | Report `verify-reports/verify-2026-12-17T00-09-59-314Z-be451f8e.json` (Bolt `ed205e2d…`, pass) |
| **Dependencies** | — |

---

## G16 Baseline preservation

| Field | Content |
| --- | --- |
| **Pass criteria** | Speed changes land with paired `BASELINE=` medians, suite+ASan green, Wasm identity when codegen unchanged; old snapshots retained (no silent overwrite); current SHA recorded |
| **Status** | **PARTIAL** — COMPARISON `pre-speed*` + pair-bench; `verify-local.mjs` immutable `verify-baselines/` (no clobber); clean rebuild **correctness + same-basename bit-reproducibility verified** via SHA-pinned private zig (prior A≠B was basename-in-signature false positive, not UUID noise) |
| **Commands** | `BASELINE=./.tools/pre-speed34 BOLT=./bolt … node .tools/pair-bench.mjs`; `shasum -a 256 bolt .tools/pre-speed34`; `node verify-local.mjs --suite light --snapshot …`; `node verify-local.mjs --suite full --timeout-ms 300000 --bolt .toolchain-private/bolt-rebuild/repro-candidate/bolt --rebuild --zig .toolchain-private/ziglang-0.17.1/extract/ziglang/zig` |
| **Evidence** | COMPARISON speed entries; `.tools/pre-speed30`, `pre-speed31`, `pre-speed34`, `bolt-asan`; [VERIFY_LOCAL.md](VERIFY_LOCAL.md); report `verify-reports/verify-2026-12-15T23-15-23-651Z-747a316d.json` (candidate `7e8b881e…`, 10/10 incl. same-basename A≡B); `./bolt` is now `ed205e2d…` (UB + IOV_MAX fixes; Wasm output byte-identical on app-suite and example); prior `f9970d…` kept at `.tools/pre-fuzzfix` |
| **Dependencies** | Disk policy: **do not delete/overwrite** existing snapshots without explicit user request |

---

## Top unmet gates (block “world’s best”)

| Gate | Why it blocks | Jump |
| --- | --- | --- |
| **G7** | Even with `rustc -O` on small kernels, ahead on MD5, but 1.3–3.4× behind on the other crypto kernels (memory-resident state isn't promoted to registers) | [G7](#g7-runtime-metrics-separate-from-compile) |
| **G13** | Narrow i32 dialect, not a general language | [G13](#g13-language-features) |
| **G4 scale** | Real-code corpus is 26.8 KB, not a large codebase | [G4](#g4-real-corpora) |

Closed: G3, G6, G10, G11 (compiler path), G12, G14, plus G8 and G15 on hosted CI. Even so, these support a **compile-speed and memory** claim only, not an overall or runtime “world-class” claim.

---

## Reproduce matrix (local)

```sh
# build (Node timers; Zig cc if present / ZIG= validated path)
sh build.sh

# correctness (+ intentional trap probes)
node test.mjs
node native-test.mjs
node project-test.mjs
node stress.mjs
node incremental.mjs
node diff-oracle.mjs --seed 3237998145
node diff-oracle.mjs --seed 3237998145 --probes-only

# local G15/G16 stand-in (existing Bolt; exclusive report)
node verify-local.mjs --suite full --timeout-ms 300000

# clean rebuild: SHA-verified private zig (no /tmp fallback; ./bolt + .tools untouched)
# Publisher wheel sha256 09953b6af7f64168b915180a42774f520f92d86ef6331b28e33915c7e1f0bb23 (verify before extract)
# Output basename must be "bolt" (Mach-O ad hoc signature embeds basename).
ZIG=.toolchain-private/ziglang-0.17.1/extract/ziglang/zig
CAND=.toolchain-private/bolt-rebuild/repro-candidate/bolt
"$ZIG" cc -std=c11 -O3 -pthread -Wall -Wextra -Werror bolt.c -o "$CAND"
node verify-local.mjs --suite full --timeout-ms 300000 --bolt "$CAND" --rebuild --zig "$ZIG"

# compile rivals (needs Bun + rustc wasm32)
RIVALS_ROUNDS=8 RIVALS_COUNTS=4,256 node rivals.mjs
RIVALS_PROJECT_ROUNDS=8 RIVALS_PROJECT_CONFIGS=uniform:512,uneven:768 node rivals-project.mjs

# same-target practical suite (needs rustc wasm32 + validated zig for C lane)
# ZIG=.toolchain-private/ziglang-0.17.1/extract/ziglang/zig ROUNDS=8 nice -n 15 node app-suite-bench.mjs

# same-target asc (optional install under .tools)
# npm install --prefix .tools --no-save --no-package-lock --ignore-scripts --no-audit --no-fund assemblyscript@0.28.8
node compare.mjs

# warm frontend + paired project (keep baselines)
BASELINE=./.tools/pre-speed34 node frontend-bench.mjs
nice -n 15 env BASELINE=./.tools/pre-speed34 BOLT=./bolt JOBS=8 GROUPS=32 EXPORTS=2000 FRESH=21 EDITS=25 LAYOUTS=uniform node .tools/pair-bench.mjs

# runtime hosts (macOS ARM64 JIT)
node native-bench.mjs --host
```

Use Node-driven timeouts in long jobs. Prefer an explicit validated zig (`--zig` / `ZIG=`; optional project `.tools/ziglang/zig` if non-empty) over xcrun/python stubs when `cc` is needed. `verify-local.mjs` does **not** auto-trust `/tmp` executables. Reproducibility compares two independent same-basename complete files; historical `./bolt` SHA match is recorded separately. See [VERIFY_LOCAL.md](VERIFY_LOCAL.md).
