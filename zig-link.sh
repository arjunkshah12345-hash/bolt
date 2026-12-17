#!/bin/sh
set -eu
exec "$(dirname "$0")/.tools/ziglang/zig" cc "$@"
