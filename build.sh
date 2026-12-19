#!/bin/sh
set -eu
# Prefer the pinned local zig; skip empty placeholder files (an empty "zig" exits 0 and builds nothing).
cc_cmd=""
for zig in .tools/ziglang/zig .toolchain-private/ziglang-0.17.1/extract/ziglang/zig; do
    if [ -x "$zig" ] && [ -s "$zig" ]; then cc_cmd="$zig cc"; break; fi
done
[ -n "$cc_cmd" ] || cc_cmd="${CC:-cc}"
# shellcheck disable=SC2086
exec $cc_cmd "$@" -std=c11 -O3 -pthread -Wall -Wextra -Werror bolt.c -o bolt
