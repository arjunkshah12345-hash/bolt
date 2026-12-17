# Multi-file rivals (Bolt / Bun / rustc Wasm) — CLI fresh build

`node rivals-project.mjs` extends `rivals.mjs` conventions to a **multi-file** integer rotate-mix: eight work files with a ring `mix_{(g+1)%n}` cross-file dependency, public `work0…workN-1` exports, and an independent JS FNV-1a checksum over five fixed cases × every export (verified every warm-up and timed round). Tool order rotates each round; reported values are medians plus min–max spread. Two sizes both exceed the prior single-file rivals max of 256 exports: **uniform 512** (`8×64`) and **uneven 768** (`[48×4, 144×4]`, large files last, ~75% of exports in four files).

Apple M4, macOS arm64, Node v25.3.0, Bun 1.4.2, rustc 1.97.0, Bolt SHA-256 `8c5fc17e79da844beb6bb3914cb6f5cb3cc2a26c378b36b84a1e4680191ca498`, `BOLT_JOBS=1`. Eight measured compile rounds after one warm-up. Reproduce:

```sh
RIVALS_PROJECT_ROUNDS=8 RIVALS_PROJECT_CONFIGS=uniform:512,uneven:768 node rivals-project.mjs
```

### CLI fresh-build medians (ms) and spread

| Layout | Exports | Bolt→Wasm | Bun→JS | rustc→Wasm | rustc-O→Wasm |
| --- | ---: | ---: | ---: | ---: | ---: |
| uniform | 512 | 4.126 (3.633–5.821) | 14.981 (13.434–18.126) | 239.211 (232.233–324.076) | 430.282 (343.675–491.053) |
| uneven | 768 | 3.772 (3.572–4.422) | 15.499 (13.529–20.186) | 324.935 (305.208–359.192) | 564.814 (488.227–650.391) |

### Artifact bytes (after last timed round)

| Layout | Exports | Bolt Wasm | Bun JS | rustc Wasm | rustc-O Wasm | Checksum |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| uniform | 512 | 37,339 | 118,333 | 723,288 | 44,310 | `956778923` |
| uneven | 768 | 56,028 | 176,803 | 781,908 | 66,328 | `1833681376` |

Checksums matched on every artifact (warm-ups included).

### Output, optimization, and scope labels

- **Outputs:** Bolt and rustc emit Wasm; Bun emits bundled JavaScript executed later on Node/V8 (not Bun’s runtime). Not the same pipeline.
- **Optimization:** Bolt default (no LLVM `-O`); Bun transpile/bundle only; `rustc` default vs `rustc -O` (LLVM). Unoptimized rustc Wasm is dominated by `no_std`/panic machinery (~700 KiB here)—size and compile time are not comparable to Bolt without `-O`.
- **Scope:** Bolt `--project` uses a shared namespace (no ESM imports); Bun sources use an ESM import ring plus an entry re-export so `bun build` can bundle; rustc uses a multi-`mod` `cdylib`. Workloads stay inside Bolt’s narrow integer dialect. This is CLI wall time (startup + disk I/O), not an in-memory compiler-core or execute ranking. Bolt ran with `-j 1` so parallelism is not counted as a Bolt advantage. Absolute ms move with load—use paired runs; the uneven 768 Bolt median sitting slightly under uniform 512 is run noise, not a claim that more exports are faster.

### Biggest remaining bottleneck

Across this harness, **rustc LLVM** (especially `-O`) still owns fresh-build wall time by 1–2 orders of magnitude. For Bolt alone at 512–768 multi-file exports with `-j 1`, walls stay in the same few-millisecond band as single-file rivals at 256—**process startup and I/O** still dwarf project link/index work at these sizes. Scaling the corpus (or measuring in-process `--bench` / higher `-j` project parse) is needed before multi-file linking shows up as the limiter.

# Project read: reuse stat size, skip fseek/ftell/rewind (pre-speed34)

Evidence: `project_build` already `stat`s every unit (regular-file check, 256 MiB budget, largest-first order, output-alias guard) then each `read_input` re-measured length with `fseek`/`ftell`/`rewind` before `fread`. On hundreds of small files that seek triple is pure overhead next to a ~1 KiB read; content identity still requires a full-byte compare afterward.

Change: keep `st_size` on each `Unit` for scheduling and pass it into `read_input` as a capacity hint only. Hinted reads `fread` `hint+1` (one call probes growth), accept short reads as shrink/EOF, and keep draining through EOF with checked growth up to 256 MiB so replacement/growth between `stat` and open stay correct. Unhinted paths use `fstat` on regular files instead of seek. Token padding, exact-byte reuse `memcmp`, output alias checks, and manifest-ordered diagnostics are unchanged. Dropped the spare `sizes[]` allocation; schedule reads `unit->size`.

Baseline `.tools/pre-speed34` SHA-256 `8c5fc17e79da844beb6bb3914cb6f5cb3cc2a26c378b36b84a1e4680191ca498`; new `f9970d480927b529772db1c9e070c2b0d113cd955778780f0b3a51d86b6abdba`. `node test.mjs`, `node project-test.mjs`, `node native-test.mjs`, `node stress.mjs`, and ASan+UBSan `./.tools/bolt-asan` on those suites passed. Paired fresh Wasm matched baseline byte-for-byte; watch edits kept `reused_files == groups-1` and matched clean rebuilds.

Reproduce:

```sh
sh build.sh
nice -n 15 env BASELINE=./.tools/pre-speed34 BOLT=./bolt JOBS=1 GROUPS=256 EXPORTS=4 FRESH=31 EDITS=31 LAYOUTS=uniform node .tools/pair-bench.mjs
nice -n 15 env BASELINE=./.tools/pre-speed34 BOLT=./bolt JOBS=8 GROUPS=256 EXPORTS=4 FRESH=31 EDITS=31 LAYOUTS=uniform node .tools/pair-bench.mjs
nice -n 15 env BASELINE=./.tools/pre-speed34 BOLT=./bolt JOBS=1 GROUPS=32 EXPORTS=2000 FRESH=21 EDITS=25 LAYOUTS=uniform node .tools/pair-bench.mjs
nice -n 15 env BASELINE=./.tools/pre-speed34 BOLT=./bolt JOBS=8 GROUPS=32 EXPORTS=2000 FRESH=21 EDITS=25 LAYOUTS=uniform node .tools/pair-bench.mjs
```

Paired alternating vs baseline (Apple M4, quiet `nice`, Node-timed). Hundreds of small files (256×4) are the target; 32×2000 checks large-file noise.

| Jobs | Corpus | Metric | Baseline ms | New ms |
| ---: | --- | --- | ---: | ---: |
| 1 | 256×4 | fresh wall / read+parse | 10.036 / 6.670 | 9.574 / 6.300 |
| 1 | 256×4 | edit wall / read+parse | 6.628 / 5.953 | 6.299 / 5.669 |
| 8 | 256×4 | fresh wall / read+parse | 5.840 / 2.715 | 5.798 / 2.612 |
| 8 | 256×4 | edit wall / read+parse | 3.855 / 2.906 | 3.728 / 2.784 |
| 1 | 32×2000 | fresh wall / read+parse | 55.318 / 34.668 | 50.630 / 32.957 |
| 1 | 32×2000 | edit wall / read+parse | 10.432 / 3.702 | 10.841 / 3.623 |
| 8 | 32×2000 | fresh wall / read+parse | 18.694 / 5.788 | 19.510 / 5.986 |
| 8 | 32×2000 | edit wall / read+parse | 7.563 / 1.691 | 7.730 / 1.522 |

Small-file fresh/edit walls and read+parse improve a few percent (seek tax was visible). Large-file walls stay within load noise across repeats—parse dominates, so skipping seek is a rounding error. Limits: size is never trusted for reuse; grown/shrunk/replaced files still read to EOF; absolute ms move with load—use paired runs. Does not parallelize parse or shrink startup.

# Project diagnostics: manifest-order multi-error print (pre-speed31)

Evidence: speed30 largest-first claim kept Wasm deterministic, but `fail()` still `fprintf`'d from workers. With simultaneous parse failures in differently sized units, `-j 1` printed claim order (large→small) while `-j 8` raced on completion (often small→large, sometimes mid before small).

Change: deferred workers stash message/line/column on the unit; after join, `project_build` prints diagnostics in argv/manifest order (matching serial file-list semantics) on fresh and watch. Success path only clears a null diagnostic pointer per unit—no extra buffering. Follow-up: worker/stat `perror` I/O failures stash `errno` on the unit and print via `perror` in the same manifest-order pass beside parse failures (path + errno preserved); missing units no longer abort the build before siblings report.

Baseline `.tools/pre-speed31` SHA-256 `9edd6cc0ae6c478cdd880d61f7662fad4b7d4ae6996ca130e6d5cc8764bc7513`; prior structured-diag `f33ca63adbfa0c88f9aa8471033b5538bcb7f36caac733da165b2f757a88199b`; I/O-order follow-up `8c5fc17e79da844beb6bb3914cb6f5cb3cc2a26c378b36b84a1e4680191ca498`. `node test.mjs`, `node project-test.mjs` (24× j1/j8 skewed multi-error order + missing/parse mix + watch fail/recover×8), `node native-test.mjs` passed. Fresh Wasm matched baseline byte-for-byte on paired layouts.

Paired alternating vs baseline (Apple M4, `nice`, `.tools/pair-bench.mjs`, 32×500, FRESH=11, Node-timed). Success-path walls/rp within load noise (diagnostic buffering is error-only):

| Jobs | Layout | Metric | Baseline ms | New ms |
| ---: | --- | --- | ---: | ---: |
| 1 | Uniform | wall / read+parse / link / index | 25.179 / 12.428 / 1.793 / 1.021 | 22.955 / 12.099 / 1.489 / 1.030 |
| 1 | Last | wall / read+parse / link / index | 26.842 / 12.555 / 2.413 / 1.388 | 27.111 / 13.200 / 2.021 / 1.231 |
| 1 | First | wall / read+parse / link / index | 22.150 / 13.071 / 1.734 / 1.101 | 23.848 / 13.304 / 1.858 / 1.170 |
| 8 | Uniform | wall / read+parse / link / index | 17.632 / 3.017 / 1.621 / 1.166 | 17.341 / 3.124 / 2.143 / 1.180 |
| 8 | Last | wall / read+parse / link / index | 14.441 / 3.654 / 1.931 / 1.161 | 13.153 / 3.102 / 1.669 / 0.946 |
| 8 | First | wall / read+parse / link / index | 17.487 / 3.082 / 2.017 / 1.135 | 17.671 / 3.401 / 1.942 / 1.233 |

Limits: Absolute ms move with load—use paired runs. Does not change largest-first claim scheduling or Wasm bytes. Non-project single-file `perror` remains immediate.

# Project parse: largest-first work order (pre-speed30)

Evidence: with `-j 8` and equal total exports, argv order still fed the atomic claim counter, so large-last corpora left workers idle while one thread finished a late whale. Baseline (FIFO) fresh read+parse on 32×500 / 4×75% skew: last 3.749 ms vs first 2.798 vs uniform 2.038; 32×2000 last 9.361 vs first 8.003 vs uniform 6.030.

Change: during the existing `stat` pass, build a largest-first claim order (stable on equal size via ascending manifest index). Workers claim through `order[]`; `units[]`, link/index, writev, and caches stay argv/manifest-ordered. No DBG/profiling left in tree.

Baseline `.tools/pre-speed30` SHA-256 `bd396171623dd0c239df010119c53f70a1cd20987b7bd4b9c0cf78f6370e6aa1`; new `9edd6cc0ae6c478cdd880d61f7662fad4b7d4ae6996ca130e6d5cc8764bc7513`. `node test.mjs`, `node project-test.mjs`, `node native-test.mjs` passed. Fresh project Wasm matched baseline byte-for-byte per layout; watch edits kept `reused_files == groups-1` and matched clean rebuilds.

Paired alternating vs baseline (Apple M4, `nice`, `.tools/pair-bench.mjs`, `-j 8`, same total exports). Quiet 32×500 / FRESH=21; larger 32×2000 / FRESH=11:

| Layout | Corpus | Metric | Baseline ms | New ms |
| --- | --- | --- | ---: | ---: |
| Last | 32×500 skew | wall / read+parse / link / index | 13.400 / 3.749 / 1.468 / 0.857 | 13.441 / 3.288 / 1.365 / 0.871 |
| First | 32×500 skew | wall / read+parse / link / index | 11.517 / 2.798 / 1.388 / 0.805 | 11.544 / 2.740 / 1.354 / 0.773 |
| Uniform | 32×500 | wall / read+parse / link / index | 9.531 / 2.038 / 1.368 / 0.789 | 9.335 / 2.235 / 1.364 / 0.783 |
| Last | 32×2000 skew | wall / read+parse / link / index | 32.592 / 9.361 / 6.221 / 3.761 | 31.970 / 8.537 / 6.232 / 3.799 |
| First | 32×2000 skew | wall / read+parse / link / index | 23.039 / 8.003 / 6.191 / 3.701 | 23.384 / 7.722 / 6.070 / 3.692 |
| Uniform | 32×2000 | wall / read+parse / link / index | 21.655 / 6.030 / 5.950 / 3.505 | 22.142 / 6.165 / 5.982 / 3.746 |

Skewed-last read+parse ≈12% (500) / ≈9% (2000); first/uniform within load noise. Walls move less than rp (startup/link still dominate). Limits: size proxy is `st_size`, not measured parse cost; multi-error diagnostic print order raced under `-j` until speed31; absolute ms move with load—use paired runs.

# Project index: skip export payload memcpy (pre-speed29)

Evidence: on fresh 32×2000 projects, `index_ns` is ~1.3–2.5 ms of `link_ns`. Breaking the index path showed symbol insert and export emission dominate; `module_prefix` then `memcpy`’d the full export section (~1.1 MiB for 64k exports) into the contiguous module prefix before `writev`. Forced-reindex samples also kept `writev` next to `register_function` / `link_calls`.

Change: keep export payloads in `ctx->exports` and write only the export section header into the module buffer (`module_prefix_project`). `save_parts` `writev`s `[prefix headers][export payload][code header][unit code…]` so the on-disk Wasm stays byte-identical without a second export copy. Shared `emit_export` pointer-bump helper (single-byte name length fast path) and prefetch of the next published name during indexing. Single-file `module_prefix` unchanged. Rejected: emitting exports in a second declaration pass (extra walk canceled the memcpy win) and page-touching `memset` after `calloc` (slower).

Baseline `.tools/pre-speed29` SHA-256 `aaa38555343816dc7920a967f5d469ba9d06f5fb154fa1f6234ecd46c701ad0c`; new `bd396171623dd0c239df010119c53f70a1cd20987b7bd4b9c0cf78f6370e6aa1`. `node test.mjs`, `node native-test.mjs`, `node project-test.mjs` (collisions `fn2edec56f`/`fnn1ade11dc`, duplicate/missing symbols, changed dependencies, restored-mtime edits), `node stress.mjs`, and ASan+UBSan `./.tools/bolt-asan` on those suites passed. Fresh project Wasm matched baseline byte-for-byte; `frontend-bench.mjs` CLI Wasm matched on every width.

Paired alternating vs baseline (Apple M4, quiet `nice`, `pair-bench.mjs` 21 fresh / 25 edit). Primary table: median of three quiet 32×2000 rounds. Multi-size checks (8×500 / 32×500 / 32×2000 × j1/j8) keep walls within noise on small corpora; index/link move on denser export sections.

| Mode | Jobs | Metric | Baseline ms | New ms |
| --- | ---: | --- | ---: | ---: |
| Fresh | 1 | wall / read+parse / link / index | 43.176 / 28.558 / 4.828 / 3.075 | 40.068 / 29.150 / 4.207 / 2.561 |
| Fresh | 8 | wall / read+parse / link / index | 18.077 / 5.352 / 5.206 / 3.457 | 17.327 / 5.691 / 3.384 / 2.176 |
| One-file edit | 1 | wall / read+parse / link | 7.091 / 3.462 / 0.060 | 6.707 / 3.337 / 0.059 |
| One-file edit | 8 | wall / read+parse / link | 4.301 / 1.439 / 0.060 | 4.633 / 1.414 / 0.072 |

Fresh index ≈17% j1 / ≈37% j8 on the median-of-rounds pair; fresh walls track (~7% / ~4%). Edits skip reindex; link stays near noise. Limits: still builds the export buffer once from source names; does not parallelize indexing or shrink parse/startup. Absolute ms move with load—use paired runs. Projects with tiny export sections gain little.

# Project output: writev up to IOV_MAX (pre-speed28)

Evidence: on j8 fresh of the 32×2000 corpus, wall ≈9.3 ms while read+parse ≈3.4 ms. Remaining internal time is link (~2.2 ms, index ~1.4) plus write (~1.5–2.1 ms); wall−total is process startup (~2 ms). Sampling a forced-relink loop (reused parses) put `writev` / `close` / `rename` next to read/`memcmp` and `register_function` / `link_calls` at top of stack. `save_parts` capped each `writev` at 16 iovecs, so a 33-part module (prefix + 32 units, ~4.9 MiB) needed three syscalls. Isolated microbench of the same scatter: median 2.118 ms at limit 16 vs 1.635 ms at 33/`IOV_MAX`.

Change: batch `writev` up to `IOV_MAX` (1024 here) instead of a fixed 16. Same temp file + atomic rename; Wasm bytes unchanged. Rejected: memcpy-then-single-`write` (slower), and `ftruncate` preallocate (helps the 16-cap case, not the coalesced path).

Baseline `.tools/pre-speed28` SHA-256 `554d54fc8859e08c44e2711e90fcba26de5330d590f29f9dda8a74bc04fda599`; new `aaa38555343816dc7920a967f5d469ba9d06f5fb154fa1f6234ecd46c701ad0c`. `node test.mjs`, `node native-test.mjs`, `node project-test.mjs`, `node stress.mjs`, and ASan+UBSan `./.tools/bolt-asan` on those suites passed. Fresh project Wasm matched baseline byte-for-byte; `frontend-bench.mjs` CLI Wasm matched on every width (in-memory path unchanged).

Paired alternating vs baseline (Apple M4, quiet `nice`, `pair-bench.mjs` 21 fresh / 25 edit, 32×2000). Multi-size checks (8×500 / 32×500 / 32×2000 × j1/j8): corpora with ≤15 parts are path-identical to the old 16-cap (noise only); 33-part projects get the coalesced write.

| Mode | Jobs | Metric | Baseline ms | New ms |
| --- | ---: | --- | ---: | ---: |
| Fresh | 1 | wall / read+parse / link / index | 22.148 / 15.373 / 2.575 / 1.640 | 21.894 / 15.409 / 2.593 / 1.656 |
| Fresh | 8 | wall / read+parse / link / index | 9.918 / 3.519 / 2.416 / 1.510 | 9.735 / 3.489 / 2.415 / 1.528 |
| One-file edit | 1 | wall / read+parse / link | 3.898 / 1.981 / 0.042 | 3.950 / 1.983 / 0.042 |
| One-file edit | 8 | wall / read+parse / link | 2.968 / 1.065 / 0.040 | 2.998 / 1.093 / 0.042 |

Fresh walls ≈1–2% better on this quiet pair; edits within ~1% noise (same write path every rebuild). Limits: does not shrink startup or index/parse; write still copies ~5 MiB through the kernel; absolute ms move with load—use paired runs. Projects with ≤16 iovecs see no syscall-count change.

# Expression parse: iterative Pratt climb (pre-speed27)

Evidence: infinite `--bench` of a project-like 2000-export unit (sampled with frame pointers) put `expression` alone at the top of stack (~2.3k samples), with recursive self-calls at the binary RHS site dominating the call graph over `identifier` / `block`.

Change: replace recursive binary climbing with an explicit frame stack that preserves the same `enter`/depth slots, left-associativity, rotate/`| 0` folds, and Wasm emission order; skip `binary()` on common terminators (`;` `)` `,` `}`). Unary and grouping still recurse through `primary`. Rejected: leaf-only RHS inlining (regressing small/wide scopes) and terminator-only on the old recursive climb (no stable expr-heavy win).

Baseline `.tools/pre-speed27` SHA-256 `64329d8da06cef2b6919bd0352cfcc19f1cb1666fa423e3706cb42cff29d2043`; new `554d54fc8859e08c44e2711e90fcba26de5330d590f29f9dda8a74bc04fda599`. `node test.mjs` (precedence / associativity / rotate / identity / depth / near-miss edges), `node native-test.mjs`, `node project-test.mjs`, `node stress.mjs`, and ASan+UBSan `./.tools/bolt-asan` on those suites passed. Fresh project Wasm matched baseline byte-for-byte; in-memory `--bench` Wasm matched on every frontend-bench width.

Paired alternating vs baseline (Apple M4, quiet). In-memory `--bench`: expression-heavy 2000-export unit 0.487→0.475 ms; scopes 0/8/32/1023 locals 0.180→0.175 / 0.747→0.723 / 0.677→0.657 / 0.735→0.721 ms. Official `frontend-bench.mjs` (six alternating process medians): all widths faster (e.g. 0 locals 0.914→0.850; 1023 locals 0.763→0.701). Project pair (`pair-bench.mjs`, 15 fresh / 21 edit, 32×2000):

| Mode | Jobs | Metric | Baseline ms | New ms |
| --- | ---: | --- | ---: | ---: |
| Fresh | 1 | wall / read+parse / link / index | 21.846 / 15.519 / 2.528 / 1.625 | 21.237 / 14.978 / 2.510 / 1.588 |
| Fresh | 8 | wall / read+parse / link / index | 9.274 / 3.445 / 2.271 / 1.443 | 9.276 / 3.387 / 2.247 / 1.419 |
| One-file edit | 1 | wall / read+parse / link | 3.761 / 1.930 / 0.043 | 3.724 / 1.983 / 0.043 |
| One-file edit | 8 | wall / read+parse / link | 2.619 / 0.788 / 0.038 | 2.691 / 0.807 / 0.042 |

Fresh read+parse ≈3.5% j1 / ≈1.7% j8; walls track or stay flat. Edit read+parse within a few percent noise. Limits: unary/paren paths still recurse; absolute ms move with load—use paired runs. Does not change diagnostics or depth-limit behavior.

# Project compile: space / statement dispatch (pre-speed26)

Evidence: `sample` on an infinite `--bench` of a project-like 2000-export unit showed top-of-stack time in `expression`, `identifier`, `block`, and `skip_trivia`. Formatted sources hit newline/indent through `space` → cold `skip_trivia`, and ordinary assignments (`state = …`) probed every statement keyword via `take` before parsing the name.

Change: keep the single-space fast path; strip whitespace runs (space/newline/tab/cr) inline in `space` and only enter cold `skip_trivia` for comments; gate `block` keywords on the lead character (`return`/`if`/`while`/`let`/`const`/`break`/`continue`/memory stores); inline `leb` / `constant`; pre-size `calls` / `records` from input length. Diagnostics, full-byte watch compares, and Wasm layout unchanged.

Baseline `.tools/pre-speed26` SHA-256 `53b6a24dcf194eaaba5caa76140371a81a2adc27283a7202be16d45088a2a2b2`; new `64329d8da06cef2b6919bd0352cfcc19f1cb1666fa423e3706cb42cff29d2043`. `node test.mjs` (lead-char / CR-LF / near-miss `const` edges), `node native-test.mjs`, `node project-test.mjs`, `node stress.mjs`, and ASan+UBSan `./.tools/bolt-asan` on those suites passed. Fresh project Wasm matched baseline byte-for-byte; watch outputs matched clean `--project` rebuilds; in-memory `--bench` Wasm matched on every frontend-bench width.

Paired alternating vs baseline (Apple M4, sequential j1 then j8, medians of 15 fresh / 21 edit samples, 32×2000 corpus). Edit loop times watch rebuilds only; wall includes worker IPC. Quiet re-check after disk pressure cleared (earlier absolute ms were load-inflated):

| Mode | Jobs | Metric | Baseline ms | New ms |
| --- | ---: | --- | ---: | ---: |
| Fresh | 1 | wall / read+parse / link / index | 24.281 / 16.609 / 2.608 / 1.657 | 23.270 / 15.701 / 2.628 / 1.659 |
| Fresh | 8 | wall / read+parse / link / index | 11.088 / 3.707 / 2.338 / 1.409 | 11.077 / 3.406 / 2.374 / 1.495 |
| One-file edit | 1 | wall / read+parse / link | 5.226 / 2.057 / 0.046 | 5.613 / 2.057 / 0.046 |
| One-file edit | 8 | wall / read+parse / link | 4.486 / 0.832 / 0.044 | 4.398 / 0.813 / 0.041 |

Fresh read+parse ≈5% j1 / ≈8% j8; j1 fresh wall tracks it, j8 wall flat. Edit read+parse flat-to-slightly better; j1 edit wall noise with identical rp. In-memory `--bench` (paired `frontend-bench.mjs`): 8 locals 0.741→0.727 ms; 32 locals 0.692→0.665 ms; 1023 locals 0.762→0.725 ms; 0 locals within ~3% noise. Isolated 20-pair 1023 check: 0.746→0.736 ms. Project-like unit `--bench` 24-pair: 0.470→0.440 ms (~6%).

Limits: does not flatten expression recursion (still the largest stack leaf); absolute ms move with machine load—use paired runs. Whitespace fast path does not change comment or diagnostic behavior.

# Project compile: persistent per-worker read scratch (pre-speed25)

Evidence: after dropping mtime reuse, one-file `--watch-project` edits still paid for a full content read/`memcmp` on every unit, and each unit’s `pending.text` kept a second full copy of unchanged files across rebuilds. Workers also reallocated that scratch every rebuild when capacity lived only on short-lived thread locals.

Change: keep full-byte compares against the immutable `saved` snapshot (no metadata short-circuit, no live file mappings). Give each project a persistent per-worker read buffer (`Project.scratches`); workers read into that scratch, `memcmp` against `saved`, and only transfer ownership into `pending` when bytes differ. Unchanged units no longer retain a duplicate buffer. Rejected: chunked stream-compare (extra syscalls regressing j8 edits) and replacing `fread` with `open`/`read` globally (no stable win).

Baseline `.tools/pre-speed25` SHA-256 `e1c7576cf0fe357f15da41f9a7653bb59320470496a7a62955a75bbff1b90deb`; new `53b6a24dcf194eaaba5caa76140371a81a2adc27283a7202be16d45088a2a2b2`. `node test.mjs`, `node native-test.mjs`, `node project-test.mjs` (restored-mtime / atomic replace / deletions / diagnostics / fresh equivalence), `node stress.mjs`, and ASan+UBSan `./.tools/bolt-asan` on those suites passed. Fresh project Wasm matched baseline byte-for-byte; final watch outputs matched clean `--project` rebuilds.

Paired alternating vs baseline (Apple M4, sequential j1 then j8, medians of 15 fresh / 21 edit samples, 32×2000 corpus). Edit loop times watch rebuilds only (no per-edit clean rebuild in the timer); wall includes worker IPC:

| Mode | Jobs | Metric | Baseline ms | New ms |
| --- | ---: | --- | ---: | ---: |
| Fresh | 1 | wall / total / read+parse / link / index | 73.453 / 67.583 / 43.117 / 7.842 / 5.583 | 74.372 / 66.404 / 42.746 / 6.046 / 4.335 |
| Fresh | 8 | wall / total / read+parse / link / index | 36.145 / 30.340 / 8.127 / 7.403 / 5.140 | 34.354 / 28.790 / 7.261 / 8.032 / 5.282 |
| One-file edit | 1 | wall / total / read+parse / link | 22.120 / 21.292 / 5.496 / 0.167 | 19.920 / 19.694 / 5.127 / 0.162 |
| One-file edit | 8 | wall / total / read+parse / link | 15.808 / 15.292 / 1.909 / 0.096 | 13.442 / 13.124 / 1.610 / 0.087 |

Edit wall ≈10% j1 / ≈15% j8 in this run; read+parse tracks the same direction. Fresh stays within load noise. Absolute ms move with machine load—use paired runs. Limits: still reads and byte-compares every file; does not hash contents or trust timestamps.

# Project compile: drop unsafe mtime skip (pre-speed24)

Audit: speed23’s `st_mtime`+`st_size` short-circuit skipped `fopen`/`fread`/`memcmp`. Same-size in-place edits and same-size atomic renames that restore the exact prior mtime (nsec via `touch -r` / `utimes`) reused stale snapshots—watch Wasm lagged a clean `--project` rebuild while `reused_files` stayed at the full set. Coarse stamps are not special-cased; metadata is simply not trusted for content identity.

Change: remove stamp reuse; always read and byte-compare (safe fallback). Keep denser index (`exports` ×24 pre-size, signature single-byte fast path, call-hash lookups). Export unchecked LEB reserve widened to `name.len + 11` (len LEB + name + kind + index LEB). `symbol_slot` already matches full names on hash collisions (`fn2edec56f` / `fnn1ade11dc` covered). Signature pre-size stays `declarations` bytes with checked `leb` growth when a type index needs multi-byte encoding.

Baseline `.tools/pre-speed24` SHA-256 `89f365467fb2341476b8b2f1f7cfcd512294a45e60f343ecd18ebe2e005a0db4` (speed23 result); also compared to `.tools/pre-speed23` `dd3f6d226e3c0ed89108347cd1cfd966f5233bd70c29f0a6a339daef2decabff`. New `e1c7576cf0fe357f15da41f9a7653bb59320470496a7a62955a75bbff1b90deb`. `node test.mjs`, `node native-test.mjs`, `node project-test.mjs` (incl. same-size+restored-mtime and atomic+restored-mtime regressions), `node stress.mjs`, and ASan+UBSan `./.tools/bolt-asan` on those suites passed. Fresh project Wasm matched both baselines byte-for-byte.

Paired alternating vs baselines (Apple M4, sequential j1 then j8, medians of 15 fresh / 21 edit samples, 32×2000 corpus):

| Mode | Jobs | Metric | pre-speed23 ms | pre-speed24 ms | New ms |
| --- | ---: | --- | ---: | ---: | ---: |
| Fresh | 1 | wall / read+parse / link / index | 31.392 / 20.295 / 3.078 / 2.117 | 30.908 / 20.161 / 2.940 / 1.922 | 30.886 / 19.682 / 2.744 / 1.780 |
| Fresh | 8 | wall / read+parse / link / index | 11.330 / 4.138 / 2.603 / 1.693 | 11.328 / 4.326 / 2.552 / 1.608 | 10.979 / 4.114 / 2.475 / 1.604 |
| One-file edit | 1 | wall / read+parse / link | 4.816 / 2.413 / 0.049 | 3.306 / 0.659 / 0.031 | 5.063 / 2.375 / 0.050 |
| One-file edit | 8 | wall / read+parse / link | 3.087 / 0.909 / 0.045 | 2.866 / 0.693 / 0.032 | 3.175 / 0.909 / 0.045 |

Tradeoff: correctness over the speed23 edit win (~31% j1 / ~7% j8 wall vs pre-speed23 in this run; prior writeup 36% / 9%). Edit cost returns to content-compare territory; denser index link/index gains vs pre-speed23 remain on fresh builds. Absolute ms move with load—use paired runs.

# Project compile: mtime reuse + denser index (pre-speed23)

Evidence: on the 14,162,444-byte / 64,000-export `project-bench` corpus, fresh builds spent ~2 ms of link time in `index_project` (export/signature emission + symbol insert). One-file `--watch-project` edits re-read and `memcmp`’d every file (~2–3 ms of `read_parse_ns`) even when 31/32 units were unchanged.

Change: skip `fopen`/`fread`/`memcmp` when a unit’s saved `st_mtime`+`st_size` still match the current `stat` (content compare remains the fallback when the stamp moves). Index path pre-sizes the export buffer (`×24`), writes signatures/exports with an unchecked LEB fast path, and threads Call hashes into `link_calls` / reuse checks so lookups do not rehash names. Wasm layout, interface invalidation, and diagnostics are unchanged.

Baseline `.tools/pre-speed23` SHA-256 `dd3f6d226e3c0ed89108347cd1cfd966f5233bd70c29f0a6a339daef2decabff`; new `89f365467fb2341476b8b2f1f7cfcd512294a45e60f343ecd18ebe2e005a0db4`. `node test.mjs`, `node native-test.mjs`, `node project-test.mjs`, and `node stress.mjs` passed. Fresh project Wasm matched baseline byte-for-byte; cold `--watch-project` matched a clean `--project` rebuild; one-file edits matched clean rebuilds; deleted inputs still error. In-memory `--bench` Wasm matched baseline on every frontend-bench width.

Paired alternating vs baseline (Apple M4, sequential jobs, medians of ≥15 fresh / ≥21 edit samples):

| Mode | Jobs | Metric | Baseline ms | New ms |
| --- | ---: | --- | ---: | ---: |
| Fresh | 1 | wall / read+parse / link / index | 28.765 / 20.343 / 3.366 / 2.317 | 29.145 / 20.836 / 3.161 / 2.177 |
| Fresh | 8 | wall / read+parse / link / index | 12.222 / 4.322 / 2.754 / 1.891 | 11.826 / 4.338 / 2.562 / 1.759 |
| One-file edit | 1 | wall / read+parse / link | 5.300 / 2.741 / 0.037 | 3.369 / 0.747 / 0.061 |
| One-file edit | 8 | wall / read+parse / link | 3.910 / 1.360 / 0.028 | 3.559 / 0.866 / 0.028 |

Reproduce: snapshot at `.tools/pre-speed23`; `sh build.sh`; paired `BOLT=./bolt` vs baseline on the same 32×2000 corpus (`--project` / `--watch-project`, alternating order). Absolute ms move with load—use paired runs.

Limits: mtime+size reuse trusts the filesystem stamp (same-size rewrite with an unchanged timestamp would be missed; APFS + `writeFileSync` updates nsec mtimes here). Fresh parse still dominates at 1 job; at 8 jobs parse ≈ link+write. After the stamp skip, one-file edit cost is mostly re-parsing the changed unit. Does not add content hashing or parallel indexing.

# Same-host native execute (Bolt JIT / Bun / rustc -O)

Closes the prior gap where rivals only timed Node-hosted Wasm/JS. `node native-bench.mjs --host` runs identical mix / branches / calls kernels on three native hosts: Bolt ARM64 `--bench-run` JIT, Bun’s own runtime (`native-control.mjs`, not Node), and `rustc -O -C target-cpu=native` (`native-control.rs`). Independent JS reference checksums must match Wasm and every host sample. Each host process warms up outside the timer, doubles batch until ≥100 µs (cap 65,536), takes 31 samples, and reports per-call `median_ns`—startup, parse, and compilation/JIT setup are excluded. Runner order rotates each of six sequential rounds; reported values are the median of those six process medians plus min–max range.

Apple M4, macOS arm64, Bun 1.4.2, rustc 1.97.0, Bolt SHA-256 `dd3f6d226e3c0ed89108347cd1cfd966f5233bd70c29f0a6a339daef2decabff`. Reproduce: `node native-bench.mjs --host` (optional `HOST_ROUNDS=6 BUN=bun BOLT=./bolt`).

### Execute medians (ms) and variability

| Workload | Hot work | Checksum | Bolt JIT median (range) | Bun runtime median (range) | rustc -O median (range) | Bolt code |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| mix | 1e6 rounds | 1830168592 | 1.325 (1.263–1.483) | 1.639 (1.603–1.689) | 1.640 (1.606–1.668) | 132 B |
| branches | 5e5 iters | 4894 | 0.958 (0.938–0.985) | 3.440 (3.331–3.744) | 0.908 (0.872–0.978) | 140 B |
| calls | 2e5 iters | 1873839665 | 0.409 (0.403–0.430) | 1.689 (1.629–2.176) | 0.401 (0.401–0.403) | 140 B |

All checksums matched (JS reference, Wasm, Bolt, Bun, rustc) on every timed sample.

### Limitations

- Kernels are the narrow integer subset Bolt accepts; not a general TypeScript/Rust/Bun ranking.
- Bolt emits ARM64 from Wasm; Bun runs JS (JSC); rustc emits a native Mach-O binary—IRs and ABIs differ even when the loop bodies match.
- Anti-elision differs: Bolt restores args and checks results; Rust uses `black_box`; Bun XORs into a live sink. Warm-up count is generous for Bun but cannot force a specific JSC tier.
- `performance.now()` (Bun) vs `Instant` (Rust) vs mach-time nanos (Bolt) are comparable at these durations but not identical clocks.
- Process medians still move with machine load; prefer paired rotations over single-shot claims.
- Does not measure CLI startup, source parse, or Bolt `jit_ns` / rustc compile / Bun process boot.

Calls stay within noise of `rustc -O`. Branches are ~1.05× rustc after bitmask `tst` (was ~1.16×). Mix remains within noise. Bun’s branch and call paths remain the slow outliers (~3–4× rustc). Remaining branches gap vs rustc is mostly loop shape (`cmp`/`b.gt` vs `subs`/`b.ne`) and arm ordering—not safe to mirror without changing signed `count > 0` semantics.

## ARM64 bitmask and / select tst (pre-speed22)

Evidence: rustc `-O` branches loop used `tst wN, #1` then `csel`; Bolt emitted `movz #1` + `and` + `cmp` before `csel` (and still used register `and` because logical immediates were not lowered). Emitted Bolt words confirmed the three-instruction bit test; host gap was branches-only after constant-mul work.

Change: encode ARM64 bitmask immediates for `i32.and` / `or` / `xor`, and when `and #imm` feeds Wasm `select`, emit `tst` (`ands wzr, …`) and skip the redundant `cmp`. Traps, spills, tails, and non-select paths unchanged. A shift-into-and/or/xor fold matched rustc’s `eor …, lsr` but **rejected**: it serialized mix’s parallel `lsr`∥`add` and slowed mix ~30% in paired runs (same failure mode as the earlier broad shifted-ALU attempt).

Baseline `.tools/pre-speed22` SHA-256 `c7e83c6f35dd20cd84a94b0edc986400af60de9af767976f4876546a6883b673`; new `dd3f6d226e3c0ed89108347cd1cfd966f5233bd70c29f0a6a339daef2decabff`. `node test.mjs`, `node native-test.mjs` (differential `andMask` / `shiftXor` / `branchesEdge`), `node project-test.mjs`, and `node stress.mjs` passed. In-memory `--bench` Wasm matched baseline on every width; compile medians flat within noise.

Paired alternating vs baseline (Apple M4, 24 process samples, central mean):

| Lane | Baseline | New |
| --- | ---: | ---: |
| native branches | 1.065 ms / 148 B | 0.941 ms / 140 B |
| native mix / calls / fibonacci | 1.311 ms / 132 B · 0.408 ms / 140 B · 0.615 ms / 188 B | 1.296 ms / 132 B · 0.420 ms / 140 B · 0.616 ms / 188 B |
| in-memory `--bench` (0/8/32/1023 locals) | flat within noise; Wasm identical | |

Host re-run (`node native-bench.mjs --host`): branches Bolt 0.958 vs rustc 0.908; calls 0.409 vs 0.401; mix within noise of Bun/rustc this run.

Limits: only bitmask-encodable immediates use `and`/`orr`/`eor` imm; other constants still `mov`+reg. `tst` applies only when `and #imm` is the select condition. Does not adopt rustc’s unsigned `subs` countdown (would change negative `count` behavior). Absolute ms still move with load—use paired runs.

## ARM64 constant multiply (pre-speed21)

Evidence: `jit_functions=1` on the calls kernel — `step` was already leaf-inlined, so the 0.56 vs 0.41 ms gap was not call overhead. Bolt’s hot loop emitted `movz #31` + `mul` (+ separate `lsr`/`add`); `rustc -O` emitted `lsl #5` / `sub` / `add …, lsr #7` for `x*31+(x>>>7)`, and `add …, lsl #1` for `x*3` in branches.

Change: when an `i32.const` feeds `i32.mul`, lower with strength reduction — `0`/`1`, `2^n` → `lsl`, `2^n+1` → shifted `add`, `2^n-1` → `lsl`+`sub`, two-bit constants → two shifts + `add`, else `mov`+`mul`. Traps, register spills, tails, and non-mul paths unchanged. A shifted-register ALU fold was tried and **rejected**: it serialized rotate-style `lsl`∥`lsr` pairs and regressing mix ~24%.

Baseline `.tools/pre-speed21` SHA-256 `040a8c9416ba6e32a8b186aff6044dd708832206723924e367a368a9699b89c8`; new `c7e83c6f35dd20cd84a94b0edc986400af60de9af767976f4876546a6883b673`. `node test.mjs`, `node native-test.mjs` (differential `mulConst` / `shiftAdd` / `callsEdge` edges), `node project-test.mjs`, and `node stress.mjs` passed. Wasm bytes unchanged on in-memory `--bench` widths.

Paired alternating vs baseline (Apple M4, 24 process medians, central mean):

| Lane | Baseline | New |
| --- | ---: | ---: |
| native calls | 0.562 ms / 140 B | 0.419 ms / 140 B |
| native branches | 1.094 ms / 152 B | 1.022 ms / 148 B |
| native mix / fibonacci | 1.377 ms / 132 B · 0.616 ms / 188 B | 1.445 ms / 132 B · 0.616 ms / 188 B |
| in-memory `--bench` (0/8/32/1023 locals) | flat within noise; Wasm identical | |

Host re-run (`node native-bench.mjs --host`): calls Bolt 0.409 vs rustc 0.401; branches 1.027 vs 0.888; mix within noise of rustc.

Limits: only constant multiplies on the immediate Wasm path are rewritten; variable `mul` still uses `mul`. Does not invent `madd`/`ror` or cross-op lea trees like LLVM. Mix/fibonacci code size unchanged; absolute ms still move with load—use paired runs.

# Bolt / Bun / rustc rivals fairness (multi-workload)

`node rivals.mjs` compares equivalent TypeScript and `no_std` Rust programs across three deterministic workloads: rotate-mix, branch-heavy, and helper-calls. Each export is checked against an independent JS reference folded into an FNV-1a checksum (all cases, all exports) before timed execution. CLI compile (process startup + disk I/O) and Node-hosted execute are timed separately; tool order rotates each round; reported values are medians.

Apple M4, macOS arm64, Node v25.3.0, Bun 1.4.2, rustc 1.97.0, Bolt SHA-256 `040a8c9416ba6e32a8b186aff6044dd708832206723924e367a368a9699b89c8`. Eight measured compile rounds after one warm-up; execute median of 31 samples after five warm-ups. Reproduce: `RIVALS_ROUNDS=8 RIVALS_COUNTS=4,256 node rivals.mjs`.

### CLI compile medians (ms)

| Workload | Exports | Bolt→Wasm | Bun→JS | rustc→Wasm | rustc-O→Wasm |
| --- | ---: | ---: | ---: | ---: | ---: |
| rotate | 4 | 4.173 | 13.585 | 75.271 | 79.367 |
| rotate | 256 | 4.957 | 16.943 | 195.507 | 644.034 |
| branches | 4 | 6.501 | 11.859 | 69.402 | 84.225 |
| branches | 256 | 5.432 | 20.047 | 216.959 | 931.538 |
| calls | 4 | 4.940 | 18.722 | 87.733 | 91.483 |
| calls | 256 | 5.402 | 22.496 | 227.471 | 629.966 |

### Node-hosted execute medians (ms) and artifact bytes

| Workload | Exports | Hot work | Bolt ms / bytes | Bun ms / bytes | rustc ms / bytes | rustc-O ms / bytes |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| rotate | 256 | 1e6 rounds | 1.628 / 15,907 | 1.650 / 50,770 | 4.109 / 659,265 | 1.631 / 39,221 |
| branches | 256 | 5e5 iters | 0.984 / 17,922 | 5.216 / 59,711 | 2.437 / 661,796 | 0.991 / 46,821 |
| calls | 256 | 2e5 iters | 0.432 / 18,395 | 2.249 / 56,088 | 0.803 / 667,395 | 0.422 / 33,832 |

Checksums matched on every artifact (warm-ups included). Independent FNV at 256 exports: rotate `2431003325`, branches `735076468`, calls `1822938849`.

### Scope labels and remaining gaps

- Artifacts differ: Bolt and rustc emit Wasm; Bun emits JavaScript executed on Node/V8, not Bun’s runtime.
- rustc unoptimized Wasm is dominated by `no_std`/panic machinery (~600 KiB); size and compile time are not comparable to Bolt without `-O`.
- Execute in this section still measures Node-hosted Wasm/JS only; same-host native execute is covered above (`node native-bench.mjs --host`).
- CLI compile includes startup and file I/O; it is not an in-memory compiler-core comparison (see AssemblyScript section and `frontend-bench.mjs`).
- Workloads stay inside Bolt’s narrow integer dialect. This is not a general TypeScript or Rust ranking.
- Branch-heavy Node Wasm is within noise of `rustc -O` Wasm after select folding (see below). Remaining artifact gap: call-heavy Wasm sizes still differ. Native host calls track `rustc -O` after constant-mul lowering; branches are ~1.05× rustc after bitmask `tst` (see table above).

## Branch select fold (pre-speed19)

Evidence: rivals branch-heavy Wasm from pre-select Bolt used `if`/`else` for `if (cond) { x = pure; } else { x = pure; }`, while `rustc -O` emitted `select`. A Node microbench of the same loop was 1.59 ms (`if`) vs 0.98 ms (`select`).

Change: after emitting if/else, fold same-local arms made only of nontrapping ops (`local.get` / `i32.const`, add/sub/mul, bitwise/shifts/rotr, eqz/compares) into `select` + `local.set`, stripping a trailing `!= 0` on the condition. Div/rem, calls, stores, multi-statement arms, mismatched locals, and control stay branched so traps and side effects stay lazy. ARM64 JIT lowers Wasm `select` (`0x1b`) with `cmp`+`csel` (keeps the older if/else CSEL path for unfolded branches).

Baseline `.tools/pre-speed19` SHA-256 `55ba901fe99dff9b4a3a610c9b75a1692b31b770e04a52cd7527c999376d3b57`; new `040a8c9416ba6e32a8b186aff6044dd708832206723924e367a368a9699b89c8`. `node test.mjs` (includes differential select + near-miss cases), `node native-test.mjs`, `node project-test.mjs`, and `node stress.mjs` passed.

Paired alternating vs baseline (Apple M4):

| Lane | Metric | Baseline | New |
| --- | --- | ---: | ---: |
| branches×256 Wasm | CLI compile median | 4.774 ms | 4.870 ms |
| branches×256 Wasm | Node execute median | 1.490 ms | 0.983 ms |
| branches×256 Wasm | bytes | 19,971 | 17,922 |
| rotate×256 / calls×256 Wasm | bytes | unchanged | unchanged |
| native `--bench-run` branches | median / code | 1.335 ms / 156 B | 1.132 ms / 152 B |
| native calls / fibonacci / mix | code bytes | unchanged | unchanged |
| in-memory `--bench` (0/8/32/1023 locals) | median ms | 2.359 / 1.822 / 1.670 / 1.784 | 2.384 / 1.815 / 1.651 / 1.784 |

Limits: fold is local and pattern-based (≤12 ops/arm); it does not unroll loops or speculate like LLVM. Eager `select` evaluation forbids folding trapping or effectful arms—intentional. Compile throughput and non-branch workloads stayed flat within run noise; Wasm identity vs baseline is not expected for this codegen change.

# Bolt and AssemblyScript: same source, same target

On the 1,065,836-byte input, Bolt took **8.157 ms** median versus **1,437.698 ms** for `asc`. Bolt emitted 5,029 fewer bytes (1.7%). These are fresh CLI invocations, not compiler-core or Wasm execution speeds.

## Compile throughput (primary / space)

Apple M4, macOS arm64, Zig 0.17.1 `cc -O3`. In-memory `--bench` medians (31 builds after one warm-up per process). Twelve alternating fresh processes per width; reported value is the mean of the two central process medians. Baseline `.tools/pre-speed17` SHA-256 `64092a8a3375b3663f7536631ed11585647cfee6dfc176dc71e3a72455c84bb6`; new `55ba901fe99dff9b4a3a610c9b75a1692b31b770e04a52cd7527c999376d3b57`. Wasm bytes matched the baseline on every width. `node test.mjs`, `node native-test.mjs`, `node project-test.mjs`, and `node stress.mjs` passed.

Change: parse digits and identifiers first in `primary` (unary/`(`/memory only on miss); predict single-space `space` and mark `skip_trivia` cold. Diagnostics and Wasm semantics unchanged. Rejected a multi-whitespace `space` rewrite that slowed tiny scopes ~20%.

| Extra locals per function | Functions | Baseline ms | New ms | Speedup |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 10,000 | 2.5170 | 2.4520 | 2.6% |
| 8 | 1,112 | 1.9615 | 1.8465 | 5.9% |
| 32 | 304 | 1.8125 | 1.7005 | 6.2% |
| 128 | 78 | 1.7355 | 1.6230 | 6.5% |
| 512 | 20 | 1.8170 | 1.7695 | 2.6% |
| 1,023 | 10 | 1.9160 | 1.8075 | 5.7% |

Limitation: absolute ms move with machine load; use paired alternating runs. Expression recursion and keyword/`take` paths remain next.

## Compile throughput (ident-hash)

Apple M4, macOS arm64, Zig 0.17.1 `cc -O3`. In-memory `--bench` medians (31 builds after one warm-up per process). Twelve alternating fresh processes per width; reported value is the mean of the two central process medians. Baseline `.tools/pre-speed15` SHA-256 `2fbf6f5aa3e19af35af2953fbaf7327d1287715f48db71ba336dd694b223ed20`; new `64092a8a3375b3663f7536631ed11585647cfee6dfc176dc71e3a72455c84bb6`. Wasm bytes matched the baseline on every width. `node test.mjs`, `node native-test.mjs`, and `node project-test.mjs` passed.

Change: hash each identifier while scanning so local/symbol lookup does not rescans the name. Semantics unchanged.

| Extra locals per function | Functions | Baseline ms | New ms | Speedup |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 10,000 | 2.7305 | 2.6750 | 2.1% |
| 8 | 1,112 | 2.1225 | 1.9595 | 8.3% |
| 32 | 304 | 1.9040 | 1.7795 | 7.0% |
| 128 | 78 | 1.8600 | 1.7295 | 7.6% |
| 512 | 20 | 2.0815 | 1.8580 | 12.0% |
| 1,023 | 10 | 2.1680 | 1.9055 | 13.8% |

Isolating only this change against `.tools/pre-speed16` (native tail fix, same frontend as pre-speed15): 0 locals 0.9%, 32 locals 3.9%, 1,023 locals 7.8%. Limitation: absolute ms differ across machine load; use paired alternating runs. Parser `expression` / `space` remain dominant on tiny scopes.

## ARM64 nested tail calls

Non-self `call` + `return` inside a nested block used to `return` from `native_body`, skipping sibling paths (else / code after `if`). Fall-through crashed (SIGILL) when the callee was not leaf-inlined. Fix: after a nested tail, restore `top` and keep lowering; only exit `native_body` at function level. `condTail` / `bothTail` / `afterTail` covered in `native-test.mjs`.

## Compile throughput (pre-speed15)

Prior round on the same harness. Baseline `.tools/pre-speed15`; then-new `fdb6f65cec16c4cdd8355f54b2026cc6d207899b955fe05433be2544ee0de7b3`. Wasm matched. Changes then: compile-time token lengths with a single-byte fast path; small `leb` / `i32.const` fast paths; first-byte reject in `same`; cached local hashes for the scoped index; first-fill symbol-table pre-size; declaration interface hash prefilter in `project.h`.

| Extra locals per function | Functions | Baseline ms | New ms | Speedup |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 10,000 | 3.0755 | 2.9665 | 3.7% |
| 8 | 1,112 | 2.3900 | 2.3005 | 3.9% |
| 32 | 304 | 2.2375 | 2.1475 | 4.2% |
| 128 | 78 | 2.1650 | 2.1180 | 2.2% |
| 512 | 20 | 2.3675 | 2.2940 | 3.2% |
| 1,023 | 10 | 2.5290 | 2.3220 | 8.9% |

| Exported functions | Source bytes | Bolt ms, median (min–max) | asc ms, median (min–max) | Bolt Wasm bytes | asc Wasm bytes |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 4 | 1,050 | 4.520 (3.358–7.311) | 938.765 (898.189–1,023.931) | 304 | 338 |
| 400 | 105,712 | 4.769 (3.797–7.453) | 1,063.962 (1,018.732–1,169.699) | 28,736 | 29,265 |
| 4,000 | 1,065,836 | 8.157 (7.160–8.578) | 1,437.698 (1,290.943–1,629.327) | 293,337 | 298,366 |

## In-memory full rebuilds

| Exported functions | Bolt ms, median / p95 | asc ms, median / p95 |
| ---: | ---: | ---: |
| 4 | 0.003 / 0.004 | 72.934 / 110.911 |
| 400 | 0.274 / 0.400 | 111.930 / 146.715 |
| 4,000 | 3.085 / 3.369 | 437.697 / 796.147 |

One warm-up, then 31 full compiles per tool per size, not interleaved. Bolt times its internal compiler with reusable buffers and no function cache. AssemblyScript times its public `main` API with in-memory input and output callbacks, including option parsing and compiler setup on each invocation. Neither timer includes process launch, loading the user source from disk, writing the module to disk, or executing the module. These boundaries are not identical: this is not an isolated parser comparison. The smallest Bolt sample is near the timer resolution. The warm harness checks a separate Bolt CLI build of matching size and every asc artifact against the reference functions.

## Reproduce

From the project root, with Node.js, npm and a C compiler:

```sh
sh build.sh
npm install --prefix .tools --no-save --no-package-lock --ignore-scripts --no-audit --no-fund assemblyscript@0.28.8
node compare.mjs
node compare.mjs --warm
```

Snapshot: Apple M4, macOS 26.0.1 arm64, Node v25.3.0, AssemblyScript 0.28.8. Bolt executable SHA-256: `b07c39cae6c77e0839b2b0329a4bcec8a903dd0927be9c4319ddf44bc09355b3`. The harness rejects a changed binary mid-run.

## Method

Each size uses one unchanged `input.ts` with native `i32` annotations, no type alias or compiler-specific prelude. Each group defines a private mixer before its caller and four exports: an eight-round wrapping hash, Euclidean GCD, set-bit counting and modular exponentiation by squaring. Scaling repeats the group with distinct names and constants. No forward calls.

The harness runs `./bolt input.ts output.wasm` and `.tools/node_modules/.bin/asc input.ts --runtime stub -o output.wasm` with distinct temporary output paths. No optimization flags are passed to `asc`; the kernels allocate no heap objects. Each tool gets one excluded warm-up per size, then ten sequential fresh processes per tool, alternating which goes first. Wall time covers process launch through exit including file I/O. No cache flushing. Sizes are raw module lengths, stable across builds.

Outside the timer, Node compiled and instantiated all 66 modules without imports. Every expected function returned the reference value for nine inputs including zero, negative values and both signed i32 limits. **871,992 checks passed**, including warm-ups. References use JavaScript `Math.imul` and bitwise wrapping for the hash, divisor search for GCD, binary string counting for popcount and direct BigInt exponentiation for modular power.

The tiny case already costs `asc` nearly a second here. Node startup and compiler initialization are included in the fresh CLI timings. AssemblyScript also supports a much broader language than Bolt. Repeating integer kernels tests scaling within their shared subset, not project builds, optimized output, general TypeScript compatibility or exhaustive correctness.
