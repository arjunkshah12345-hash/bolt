#!/bin/sh
# Builds site/bolt.wasm, the compiler the site's playground runs. Needs zig (as build.sh finds it)
# or a clang with the wasm32-wasi target and wasi-libc.
set -eu
cd "$(dirname "$0")/.."
cc_cmd=""
for zig in .tools/ziglang/zig .toolchain-private/ziglang-0.17.1/extract/ziglang/zig; do
    if [ -x "$zig" ] && [ -s "$zig" ]; then cc_cmd="$zig cc -target wasm32-wasi"; break; fi
done
[ -n "$cc_cmd" ] || cc_cmd="${CC:-clang} --target=wasm32-wasi"
# shellcheck disable=SC2086
$cc_cmd -std=c11 -Oz -s -mexec-model=reactor -Iplayground/include -D_WASI_EMULATED_PROCESS_CLOCKS \
    playground/bolt-wasm.c -o site/bolt.wasm
