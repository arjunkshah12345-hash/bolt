# Changelog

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
