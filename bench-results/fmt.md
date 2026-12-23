# Formatter benchmark

Host darwin arm64 Apple M4, node v25.3.0. Fresh process per run, stdin → stdout, median. Load average at start 25.5 on 10 cores.
Output of every tool compiled with Bolt to the same Wasm as the input ("Wasm same").
Prettier and Biome handle full TypeScript and wrap lines; bolt --fmt handles only the Bolt dialect.

| Corpus | Bytes | Tool | Median ms | MB/s | Wasm same |
|---|---:|---|---:|---:|---|
| app-suite.ts | 4594 | bolt --fmt | 4.22 | 1.09 | yes |
| app-suite.ts | 4594 | Prettier 3.10.3 | 268.55 | 0.02 | yes |
| app-suite.ts | 4594 | Biome 2.6.11 | 115.6 | 0.04 | yes |
| gen-1000 | 107799 | bolt --fmt | 5.91 | 18.25 | yes |
| gen-1000 | 107799 | Prettier 3.10.3 | 578.11 | 0.19 | yes |
| gen-1000 | 107799 | Biome 2.6.11 | 109.42 | 0.99 | yes |
| gen-30000 | 3337799 | bolt --fmt | 66.17 | 50.44 | yes |
| gen-30000 | 3337799 | Prettier 3.10.3 | 14669.7 | 0.23 | yes |
| gen-30000 | 3337799 | Biome 2.6.11 | 1491.96 | 2.24 | yes |
