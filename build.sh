#!/bin/sh
set -eu
if [ -x .tools/ziglang/zig ]; then
    set -- .tools/ziglang/zig cc "$@"
else
    set -- "${CC:-cc}" "$@"
fi
exec "$@" -std=c11 -O3 -pthread -Wall -Wextra -Werror bolt.c -o bolt
