# Local verification (G15 / G16)

Local stand-in for release checks and baseline preservation. No CI publishing. Does not delete or overwrite `.tools/pre-speed*` snapshots, tools, or `./bolt`.

## Quick run (light suite, existing Bolt)

```sh
node verify-local.mjs --suite light --timeout-ms 120000
```

Writes a new JSON report under `verify-reports/` (exclusive create; never overwrites). Records compiler SHA-256, required source hashes, Node/platform, check outcomes, and `failureStatus`.

## Full correctness suite (defer when benches are running)

```sh
node verify-local.mjs --suite full --timeout-ms 300000
```

On non-`darwin/arm64`, `native_test` is an explicit **skip** (`unsupported native host`). Light mode skips native/project/stress/incremental/`diff_oracle` as `deferred_to_full_suite`.

Full suite runs: smoke, `test.mjs`, `native-test.mjs` (arm64), `project-test.mjs`, `stress.mjs`, `incremental.mjs`, and seeded `diff-oracle.mjs` (includes intentional lazy/taken div0/rem0/overflow probes, nontrapping `INT_MIN%-1`, nested break/continue).

Standalone intentional traps only:

```sh
node diff-oracle.mjs --seed 3237998145 --probes-only
```

## Optional immutable baseline snapshot

```sh
node verify-local.mjs --suite light --snapshot --snapshot-dir ./verify-baselines --snapshot-name pre-verify-local
```

Creates `verify-baselines/<name>/{bolt,manifest.json}` only if that path does not exist. Refuses clobber. Verify later:

```sh
node verify-local.mjs --suite light --verify-snapshot ./verify-baselines/pre-verify-local
```

## Reproducible rebuild (optional, fail closed)

Builds **twice into separate temp directories** with the **same output basename** (`bolt`), identical flags/source/toolchain; compares **complete files** (no normalization, no signature stripping). Does **not** replace `./bolt`.

Zig is resolved in this order:

1. `--zig <path>` (explicit; preferred)
2. `ZIG=<path>` env (explicit)
3. `.tools/ziglang/zig` (if non-empty + `zig version` works)

**No implicit `/tmp` (or other ambient) trusted executable fallback.** Empty, missing, non-executable, or script/xcrun/python stubs **fail closed**. Version and binary SHA are recorded in the report when usable.

**Historical equivalence is separate:** `matchesCurrentBolt` / `historicalEquivalence` records whether rebuild SHAs equal the `--bolt` under test. That is **not** the reproducibility gate (`shaA === shaB`). Existing `./bolt` may differ in size/bytes from a fresh isolated `zig cc` link without implying source drift.

### Private toolchain (pinned ziglang 0.17.1 arm64 macOS)

Project `.tools/ziglang/zig` remains an empty stub (untouched). A SHA-verified private copy lives under `.toolchain-private/` (gitignored):

```sh
# Publisher metadata: https://pypi.org/pypi/ziglang/0.17.1/json
# Wheel: ziglang-0.17.1-py3-none-macosx_13_0_arm64.whl
# Publisher SHA-256 (verify BEFORE extract):
#   09953b6af7f64168b915180a42774f520f92d86ef6331b28e33915c7e1f0bb23
# Extracted zig SHA-256:
#   bb6397b497438ce9e9d0d668fbfb42e777082f2b0af87ab06dec5ec928e19df5
# Manifest: .toolchain-private/ziglang-0.17.1/MANIFEST.json

ZIG=.toolchain-private/ziglang-0.17.1/extract/ziglang/zig
# Basename must be "bolt" — Mach-O ad hoc signature embeds the output basename.
CAND=.toolchain-private/bolt-rebuild/repro-candidate/bolt

# Isolated build (does not write ./bolt):
"$ZIG" cc -std=c11 -O3 -pthread -Wall -Wextra -Werror bolt.c -o "$CAND"

# Full suite against the candidate + same-basename dual rebuild check:
node verify-local.mjs --suite full --timeout-ms 300000 \
  --bolt "$CAND" --rebuild --zig "$ZIG"
```

## Self-test (temp inputs)

```sh
node verify-local.mjs --self-test
```

Checks report no-overwrite, snapshot no-clobber, missing-bolt failure, corrupt-snapshot detection, and rebuild fail-closed against an empty zig stub.

## Paths

| Path | Role |
| --- | --- |
| `verify-local.mjs` | Command |
| `verify-reports/` | Non-overwriting JSON reports |
| `verify-baselines/` | Opt-in immutable baselines (not `.tools/`) |
| `.tools/pre-speed*` | Existing speed baselines — never touched here |
| `.toolchain-private/` | Private SHA-verified zig + isolated rebuild artifacts (not `.tools/`) |
| `diff-oracle.mjs` | Seeded Wasm↔JIT↔oracle differential + intentional trap probes |

## Verified vs pending

| Gate | Local status | Notes |
| --- | --- | --- |
| **G16** baseline culture | **PARTIAL / verified locally** | Exclusive reports + optional `verify-baselines/`; `.tools/pre-speed*` retained |
| **G15** release/CI | **PENDING** | No GitHub Actions / hosted CI; this file is a local stand-in only |
| **Rebuild correctness** | **VERIFIED** (candidate) | Full suite pass on isolated same-basename rebuild binary |
| **Rebuild bit-reproducibility** | **VERIFIED** (same basename) | Two independent dirs, output basename `bolt`, complete-file SHA match |

### Latest verified full suite (existing Bolt)

- Report: `verify-reports/verify-2026-12-15T23-07-30-493Z-76d28274.json`
- Bolt SHA-256: `f9970d480927b529772db1c9e070c2b0d113cd955778780f0b3a51d86b6abdba`
- Result: **pass** (9 checks; smoke, unit, native, project, stress, incremental, `diff_oracle`)
- Wall ~6.4 s on this host (suite timeouts set to 300000 ms)
- Intentional traps: `node diff-oracle.mjs --seed 3237998145 --probes-only` → 40 checks, 0 failures (lazy/taken div0/rem0/overflow, nontrap rem, nested BC)
- Self-test: `verify-reports/verify-selftest-2026-12-15T23-07-21-001Z-8c00c47a.json` → pass

### Clean rebuild evidence (isolated candidate; `./bolt` untouched)

- Toolchain: PyPI `ziglang==0.17.1` `macosx_13_0_arm64` wheel; SHA-256 verified against `pypi.org/pypi/ziglang/0.17.1/json` **before** extract into `.toolchain-private/ziglang-0.17.1/`
- Zig path: `.toolchain-private/ziglang-0.17.1/extract/ziglang/zig` (`0.17.1`, sha `bb6397b4…`)
- Reproducible candidate (basename `bolt`): `.toolchain-private/bolt-rebuild/repro-candidate/bolt` sha `7e8b881e3b42b629435dd8c7e9097ff7c5b402c64476f6ead6d399c5ce1e5a3e` (size 106888)
- Three independent same-basename builds matched: `same-name-a/bolt`, `same-name-b/bolt`, `repro-candidate/bolt` — all `7e8b881e…`
- Existing `./bolt` (unchanged): `f9970d480927b529772db1c9e070c2b0d113cd955778780f0b3a51d86b6abdba` (size 106808) — **historical inequality**, not a reproducibility failure
- Prior mis-attribution (kept as evidence, not deleted):
  - Different-basename pair `bolt-a` / `bolt-b`: SHAs `9da85935…` vs `5bc0e24e…`; **1 byte** differ at offset 106657 (`a` vs `b`) inside ad hoc code-signature identifier strings `bolt-a` / `bolt-b`
  - LC_UUID identical (`0970d726d12835b488b79a714e5605f3`) — **not** UUID non-determinism
  - Earlier report `verify-reports/verify-2026-12-15T23-11-16-847Z-75cef226.json` failed `reproducible_rebuild` because the harness compared `bolt-a` vs `bolt-b` (different basenames)
  - Inspect dumps: `.toolchain-private/bolt-rebuild/inspect/same-basename-diff.json`, `repro-equivalence.json`
- Corrected harness: `verify-local.mjs` builds into `build-a/bolt` and `build-b/bolt`, complete-file compare, records Mach-O UUID/signature metadata on mismatch, separates `historicalEquivalence` from A≡B
- Corrected full suite report: `verify-reports/verify-2026-12-15T23-15-23-651Z-747a316d.json`
  - **10/10 checks pass** (smoke, unit, native, project, stress, incremental, `diff_oracle`, `reproducible_rebuild`)
  - `reproducible_rebuild`: `shaA=shaB=7e8b881e…`, `outputBasename=bolt`, `independentDirs=true`, `matchesCurrentBolt=true` (vs candidate; historical `./bolt` still unequal)
- Self-test after harness fix: `verify-reports/verify-selftest-2026-12-15T23-15-23-899Z-5dcb220b.json` → pass
- `.tools/ziglang/zig` remains 0 bytes (empty stub preserved); `./bolt` untouched

## Limitations

- Not GitHub Actions / release automation; G15 remains unmet for hosted CI.
- Default `light` omits heavy benches (`pair-bench`, rivals, frontend) and defers full suites.
- Output basename must match across compared rebuilds on Darwin (ad hoc signature embeds basename); the verifier enforces basename `bolt`.
- Historical `./bolt` (size 106808) is a different link artifact than the isolated zig 0.17.1 same-basename rebuild (106888); both can pass correctness without matching SHA.
- Snapshots live under `verify-baselines/` by design so `.tools/` history is never clobbered.
- Ambient `/tmp` zig paths are never auto-trusted by `verify-local.mjs`; pass `--zig` / `ZIG=`.
