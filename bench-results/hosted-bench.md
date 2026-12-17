# Hosted-runner benchmark smoke (G8 / G15)

GitHub Actions run 49959078570, job `bench` in `.github/workflows/ci.yml`. Command: `node bench.mjs` (10 rounds, first dropped, median of 9; every output checked on 5 vectors per export). Bun type-strips to JS; Bolt and rustc (`-C opt-level=0`) emit Wasm.

### ubuntu-24.04 (x86_64)
```
Linux runnervmdxvd2 7.0.0-1020-azure #21~24.04.2-Ubuntu SMP PREEMPT Tue Nov 10 01:36:36 UTC 2026 x86_64 x86_64 x86_64 GNU/Linux
v22.23.5
1.4.2
rustc 1.100.1 (20ddd0171 2026-11-25)
1 exports; TS 106 bytes; Rust 96 bytes
Bolt median 1.977 ms, range 1.898–3.351 ms
Bun median 4.068 ms, range 3.412–5.229 ms
rustc median 44.457 ms, range 43.885–54.017 ms
1000 exports; TS 90799 bytes; Rust 99780 bytes
Bolt median 3.375 ms, range 3.313–4.479 ms
Bun median 10.183 ms, range 8.908–10.982 ms
rustc median 158.338 ms, range 156.475–175.779 ms
10000 exports; TS 927799 bytes; Rust 1017780 bytes
Bolt median 6.072 ms, range 5.982–6.329 ms
Bun median 43.913 ms, range 42.278–45.501 ms
rustc median 1310.119 ms, range 1292.132–1335.142 ms
```
### ubuntu-24.04-arm (aarch64)
```
Linux runnervmhf5zu 7.0.0-1020-azure #21~24.04.2-Ubuntu SMP PREEMPT Tue Nov 10 01:19:17 UTC 2026 aarch64 aarch64 aarch64 GNU/Linux
v22.23.5
1.4.2
rustc 1.100.1 (20ddd0171 2026-11-25)
1 exports; TS 106 bytes; Rust 96 bytes
Bolt median 2.275 ms, range 1.597–4.012 ms
Bun median 3.866 ms, range 2.746–5.765 ms
rustc median 43.237 ms, range 39.859–48.096 ms
1000 exports; TS 90799 bytes; Rust 99780 bytes
Bolt median 2.869 ms, range 2.413–3.441 ms
Bun median 7.059 ms, range 6.450–9.337 ms
rustc median 179.725 ms, range 176.210–184.839 ms
10000 exports; TS 927799 bytes; Rust 1017780 bytes
Bolt median 6.319 ms, range 6.149–9.375 ms
Bun median 36.268 ms, range 33.852–42.005 ms
rustc median 1493.770 ms, range 1441.302–1517.316 ms
```
### macos-15 (arm64)
```
Darwin dsm12-dh251-954d8a62-367a-4c77-9a8b-a17ed259bc54-3E6D4797F4DC.local 24.6.0 Darwin Kernel Version 24.6.0: Sun Oct 11 23:44:11 PDT 2026; root:xnu-11417.140.69.713.47~2/RELEASE_ARM64_VMAPPLE arm64
v22.23.5
1.4.2
rustc 1.100.1 (20ddd0171 2026-11-25)
1 exports; TS 106 bytes; Rust 96 bytes
Bolt median 2.356 ms, range 1.921–2.976 ms
Bun median 6.200 ms, range 5.287–6.777 ms
rustc median 47.725 ms, range 41.207–51.067 ms
1000 exports; TS 90799 bytes; Rust 99780 bytes
Bolt median 2.259 ms, range 2.099–2.547 ms
Bun median 7.161 ms, range 6.010–7.583 ms
rustc median 148.166 ms, range 139.920–160.519 ms
10000 exports; TS 927799 bytes; Rust 1017780 bytes
Bolt median 4.120 ms, range 3.748–4.625 ms
Bun median 20.503 ms, range 20.158–27.663 ms
rustc median 1202.742 ms, range 1118.909–1338.087 ms
```
