#!/bin/sh
# Linux portability run (G12). From the repo root on any Docker host:
#   docker run --rm -v "$PWD":/src:ro node:22-bookworm sh /src/ci/linux-local.sh
#   docker run --rm --platform linux/amd64 -v "$PWD":/src:ro node:22-bookworm sh /src/ci/linux-local.sh
# Copies the tree (read-only mount), builds with the system cc, runs the non-JIT suites.
set -eu
rm -rf /work && mkdir /work
cd /src && tar --exclude=./.tools --exclude=./.toolchain-private --exclude=./fuzz/corpus --exclude=./bolt -cf - . | tar -C /work -xf -
cd /work
echo "== $(uname -sm) | $(cc --version | head -1) | node $(node --version)"
CC=cc sh build.sh
sha256sum bolt
for suite in test.mjs project-test.mjs stress.mjs incremental.mjs "diff-oracle.mjs --seed 3237998145" corpus/hashes-check.mjs; do
    printf '%s ... ' "$suite"
    if node $suite > /tmp/suite.log 2>&1; then echo pass; else echo FAIL; tail -30 /tmp/suite.log; exit 1; fi
done
echo "linux suites: all pass"
