Corpus: corpus/hashes (5 files, 4283 bytes). Rounds 21. Node v25.3.0. Bolt ed205e2d294d6f0e
| Lane | Median wall ms |
|---|---:|
| Bolt --project --memory (cold, -j default) | 4.36 |
| Bolt --project -j 1 --memory (cold) | 4.44 |
| zig cc -O0 (C → Wasm) | 165.16 |
| zig cc -O2 (C → Wasm) | 175.82 |
| Bolt --watch-project edit (1 of 5 files; reused median 4; bolt-internal total 0.91 ms) | 1.09 |
Outputs cross-checked: Bolt vs zig cc on 9 lengths × 4 hashes; every edited build re-checked.
