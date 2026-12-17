# App-suite same-target Wasm evidence

Closes the **workload** gap (synthetic rotate/branch/calls only) and the **same-target** gap (Bolt/rustc Wasm mixed with Bun→JS) with a handwritten practical small-integer suite: Howard Hinnant civil calendar, ISO-HDLC CRC-32 over LE words, and fixed-point cents/bps pricing. Fifteen distinct exports (no replicated `workN` dummies). Sources: `app-suite.ts`, `app-suite.c`, `app-suite.rs`. Harness: `app-suite-bench.mjs`.

All measured tools emit **Wasm** hosted on Node. CLI compile (process startup + disk I/O) and Node execute are timed separately; tool order rotates each round; values are medians with min–max spread.

## Reproduce

```sh
# Project .tools/ziglang/zig is currently 0 bytes; point ZIG at a real zig 0.17.1 binary
# (do not overwrite the empty project stub). Example temp install:
#   uv pip install --target /tmp/ziglang-restore ziglang==0.17.1
ZIG=/tmp/ziglang-restore/ziglang/zig ROUNDS=8 nice -n 15 node app-suite-bench.mjs
```

Apple M4 (arm64), macOS 26.0.1, Node v25.3.0, rustc 1.97.0, zig 0.17.1, Bolt SHA-256 `f9970d480927b529772db1c9e070c2b0d113cd955778780f0b3a51d86b6abdba`. Eight measured compile rounds after one warm-up; execute median of 31 samples after five warm-ups. Independent vector FNV checksum `1179516166` (matched every artifact, warm-ups included). zlib cross-check: CRC of `"1234"` as one LE word and ISO-HDLC `"123456789"` → `0xCBF43926`. Civil round-trip grid 1900–2100.

### Targets / flags / limits

| Tool | Target | Flags | Notes |
| --- | --- | --- | --- |
| Bolt | Wasm | default (no LLVM `-O`) | narrow i32 dialect; no ternaries in source |
| zig-cc | Wasm | `-target wasm32-freestanding -O2 -nostdlib -Wl,--no-entry` + per-export `-Wl,--export=` | C→Wasm; Homebrew `clang` lacked `wasm-ld` here |
| rustc | Wasm | `--target=wasm32-unknown-unknown --crate-type=cdylib -Cpanic=abort -C strip=debuginfo` | unoptimized LLVM; strip drops DWARF custom sections |
| rustc-O | Wasm | same + `-O` | optimized LLVM |

Limits: CLI ms include startup/I/O, not in-memory compiler-core. Execute is Node-hosted Wasm only (not native JIT). Pricing helpers assume non-negative amounts that fit the i32 schoolbook `applyBps` / `mulDivRound` split. CRC is bit-at-a-time ISO-HDLC (zlib-compatible), not the project `--memory` table CRC. Absolute ms move with load—use paired/rotated runs. System `clang` Wasm link was not available (`posix_spawn`/`wasm-ld` missing); C→Wasm used zig cc only.

## CLI compile medians (ms) and spread

| Tool | Median (min–max) | Artifact bytes |
| --- | ---: | ---: |
| Bolt→Wasm | 3.363 (2.919–8.608) | 1,544 |
| zig-cc→Wasm | 136.644 (130.072–166.557) | 11,907 |
| rustc→Wasm | 85.347 (74.138–185.211) | 11,636 |
| rustc-O→Wasm | 127.796 (103.432–140.737) | 3,588 |

## Node execute medians (ms) and spread

| Hot export | Bolt | zig-cc | rustc | rustc-O |
| --- | ---: | ---: | ---: | ---: |
| `crc32Words(7, 200000)` | 9.884 (8.613–11.725) | 9.757 (8.604–11.351) | 50.542 (44.007–57.591) | 9.783 (8.662–13.026) |
| `calendarScan(1600, 12000)` | 0.065 (0.064–0.106) | 0.086 (0.086–0.265) | 0.208 (0.205–4.258) | 0.089 (0.089–0.206) |
| `pricingScan(50000, 2599)` | 1.037 (0.915–1.292) | 1.025 (0.908–1.847) | 1.241 (1.093–1.952) | 1.028 (1.019–1.413) |

## Findings

- On this practical suite, **Node Wasm execute** for Bolt tracks **zig-cc -O2** and **rustc -O** within run noise on CRC and pricing; calendarScan is slightly ahead of both optimized rivals (0.065 vs ~0.09 ms).
- **Unoptimized rustc** remains the execute outlier on CRC (~5×) and slower on calendar; pricing is closer.
- **Fresh CLI compile** still favors Bolt by 1–2 orders vs zig-cc / rustc (startup+I/O dominated for Bolt’s 1.5 KiB emit). rustc `-O` compile is slower than unoptimized here; zig-cc `-O2` is in the same band as rustc `-O`.
- **Artifact size:** Bolt 1.5 KiB; zig-cc 12 KiB; stripped rustc-O 3.6 KiB; stripped unoptimized rustc 12 KiB. Without `strip=debuginfo`, this rustc embeds hundreds of KiB of DWARF custom sections even under `-O`.
