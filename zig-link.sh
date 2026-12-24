#!/bin/sh
set -eu
exec "${ZIG:-$(dirname "$0")/.tools/ziglang/zig}" cc "$@"
