#!/bin/sh
# Run inside a Linux container with the repo mounted at /src:
#   docker run --rm -v "$PWD":/src -w /src silkeh/clang:18 sh fuzz/linux-fuzz.sh [seconds] [jobs]
# Builds the libFuzzer target with real ASan+UBSan and fuzzes for [seconds] (default 600).
set -eu
SECONDS_BUDGET="${1:-600}"
JOBS="${2:-4}"
OUT=/tmp/bolt-fuzz-out
mkdir -p "$OUT" fuzz/corpus fuzz/crashes
clang --version | head -1
clang -std=c11 -O1 -g -pthread -fno-omit-frame-pointer \
    -fsanitize=fuzzer,address,undefined -fno-sanitize-recover=all \
    fuzz/libfuzzer.c -o "$OUT/bolt-libfuzzer"
"$OUT/bolt-libfuzzer" -runs=0 fuzz/seeds >/dev/null 2>&1 && echo "seeds: clean"
"$OUT/bolt-libfuzzer" -dict=fuzz/bolt.dict -max_len=4096 -timeout=5 -rss_limit_mb=2048 \
    -close_fd_mask=2 -jobs="$JOBS" -workers="$JOBS" -max_total_time="$SECONDS_BUDGET" \
    -artifact_prefix=fuzz/crashes/ -print_final_stats=1 \
    fuzz/corpus fuzz/seeds > "$OUT/log.txt" 2>&1 || true
cat fuzz-*.log 2>/dev/null | grep -E "^#[0-9]+.*(DONE|pulse)|stat::|ERROR|SUMMARY|deadly|crash-|timeout-|leak-" | tail -40
rm -f fuzz-*.log
echo "corpus: $(ls fuzz/corpus | wc -l) files; crashes: $(ls fuzz/crashes | wc -l)"
