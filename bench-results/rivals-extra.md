{"host":"darwin arm64 Apple M4","node":"v25.3.0","rounds":15,"bolt":"ed205e2d294d6f0e"}

Cold CLI (fresh process, median ms)
| Tool | Output | Median ms | Bytes | Results vs Bolt |
|---|---|---:|---:|---|
| Bolt | Wasm | 4.52 | 1544 | match (15 exports × 10 vectors) |
| AssemblyScript (asc) | Wasm | 1056.94 | 1594 | match (15 exports × 10 vectors) |
| AssemblyScript (asc -O3) | Wasm | 1228.05 | 1843 | match (15 exports × 10 vectors) |
| zig cc -O0 (C) | Wasm | 170.92 | 8065 | match (15 exports × 10 vectors) |
| Bolt + wasm-opt -O2 | Wasm | 640.82 | 1352 | match (15 exports × 10 vectors) |
| esbuild CLI (TS→JS strip) | JS, not same-target | 15.66 |  | n/a (JS) |

Warm in-process (median ms)
| Tool | Output | Median ms |
|---|---|---:|
| Bolt (--bench, in-process) | Wasm | 0.0160 |
| esbuild transformSync | JS, not same-target | 1.1272 |
| swc transformSync | JS, not same-target | 0.5725 |
