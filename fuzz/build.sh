#!/bin/sh
# Build the coverage-instrumented ASan+UBSan fuzz target at .tools/bolt-fuzz.
set -eu
cd "$(dirname "$0")/.."
ZIG="${ZIG:-.toolchain-private/ziglang-0.17.1/extract/ziglang/zig}"
mkdir -p .tools/fuzz-build
"$ZIG" cc -O2 -c fuzz/cov.c -o .tools/fuzz-build/cov.o
"$ZIG" cc -std=c11 -O1 -g -pthread -fno-omit-frame-pointer \
    -fsanitize=address,undefined -fno-sanitize-recover=all \
    -fsanitize-coverage=trace-pc-guard \
    bolt.c .tools/fuzz-build/cov.o -o .tools/bolt-fuzz
echo built .tools/bolt-fuzz
