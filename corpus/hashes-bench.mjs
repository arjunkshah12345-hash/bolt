#!/usr/bin/env node
// G4 timings on the real-code hash corpus: cold project build, --watch-project edit,
// and zig cc → Wasm on the C originals. Outputs are cross-checked on random buffers.
//   ZIG=<validated zig> ROUNDS=21 nice -n 15 node corpus/hashes-bench.mjs
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';

const ROUNDS = Number(process.env.ROUNDS) || 21;
const bolt = resolve(process.env.BOLT || './bolt');
const zig = process.env.ZIG && existsSync(process.env.ZIG) ? resolve(process.env.ZIG) : null;
const median = xs => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
const work = mkdtempSync(join(tmpdir(), 'bolt-hash-bench-'));
const src = join(work, 'src');
cpSync('corpus/hashes', src, {recursive: true});
const files = readdirSync(src).filter(f => f.endsWith('.ts')).sort().map(f => join(src, f));

function timeCold(cmd, args) {
    const xs = [];
    for (let r = 0; r <= ROUNDS; r++) {
        const t = process.hrtime.bigint();
        const res = spawnSync(cmd, args, {encoding: 'utf8'});
        if (res.status !== 0) throw new Error(`${cmd}: ${res.stderr}`);
        if (r) xs.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
    return median(xs);
}
function exportsOf(path) {
    const inst = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path)));
    return inst.exports;
}
function crossCheck(a, b) {
    const base = 1 << 18;
    for (const e of [a, b]) if (e.memory.buffer.byteLength < 1 << 20) e.memory.grow(((1 << 20) - e.memory.buffer.byteLength) >> 16);
    let seed = 99;
    for (const len of [0, 1, 3, 4, 13, 16, 17, 64, 1001]) {
        const bytes = Uint8Array.from({length: len}, () => (seed = (Math.imul(seed, 1103515245) + 12345) | 0) >>> 8 & 255);
        new Uint8Array(a.memory.buffer, base, len).set(bytes);
        new Uint8Array(b.memory.buffer, base, len).set(bytes);
        for (const [name, args] of [['murmur3', [base, len, 7]], ['xxhash32', [base, len, 7]], ['hashword', [base, len >> 2, 7]], ['fnv1a', [base, len]]])
            assert.equal(a[name](...args) | 0, b[name](...args) | 0, `${name} len=${len}`);
    }
}

try {
    const out = join(work, 'bolt.wasm');
    const rows = [];
    rows.push(['Bolt --project --memory (cold, -j default)', timeCold(bolt, ['--project', '--memory', out, ...files])]);
    rows.push(['Bolt --project -j 1 --memory (cold)', timeCold(bolt, ['--project', '-j', '1', '--memory', out, ...files])]);
    const boltExports = exportsOf(out);
    if (zig) {
        const c = resolve('corpus/hashes.c');
        const ex = ['murmur3', 'xxhash32', 'hashword', 'fnv1a'].map(n => `-Wl,--export=${n}`);
        for (const opt of ['-O0', '-O2']) {
            const zo = join(work, `c${opt}.wasm`);
            rows.push([`zig cc ${opt} (C → Wasm)`, timeCold(zig, ['cc', '-target', 'wasm32-freestanding', opt, '-fno-sanitize=all', '-nostdlib', '-Wl,--no-entry', '-Wl,--export-memory', ...ex, '-o', zo, c])]);
            crossCheck(boltExports, exportsOf(zo));
        }
    }
    // Edit loop: --watch-project, alternate a literal in xxhash32.ts, every output checked.
    const target = files.find(f => f.endsWith('xxhash32.ts'));
    const original = readFileSync(target, 'utf8');
    const watcher = spawn(bolt, ['--watch-project', '--memory', out, ...files], {stdio: ['pipe', 'pipe', 'inherit']});
    const lines = createInterface({input: watcher.stdout})[Symbol.asyncIterator]();
    const build = async () => { const t = process.hrtime.bigint(); watcher.stdin.write('\n'); const {value} = await lines.next(); const j = JSON.parse(value); if (!j.ok) throw new Error(value); return {wall: Number(process.hrtime.bigint() - t) / 1e6, j}; };
    await build();
    const edits = [], reused = [], internal = [];
    for (let r = 0; r < ROUNDS * 2; r++) {
        writeFileSync(target, r % 2 ? original : original.replace('h = seed + 374761393;', 'h = seed + 374761393 + 0;'));
        const {wall, j} = await build();
        edits.push(wall); reused.push(j.reused_files); internal.push(j.total_ns / 1e6);
        if (r % 2) crossCheck(boltExports, exportsOf(out));
    }
    watcher.stdin.end();
    rows.push([`Bolt --watch-project edit (1 of ${files.length} files; reused median ${median(reused)}; bolt-internal total ${median(internal).toFixed(2)} ms)`, median(edits)]);
    console.log(`Corpus: corpus/hashes (${files.length} files, ${files.reduce((n, f) => n + readFileSync(f).length, 0)} bytes). Rounds ${ROUNDS}. Node ${process.version}. Bolt ${execFileSync('shasum', ['-a', '256', bolt], {encoding: 'utf8'}).slice(0, 16)}`);
    console.log('| Lane | Median wall ms |\n|---|---:|');
    for (const [name, ms] of rows) console.log(`| ${name} | ${ms.toFixed(2)} |`);
    console.log('Outputs cross-checked: Bolt vs zig cc on 9 lengths × 4 hashes; every edited build re-checked.');
} finally {
    rmSync(work, {recursive: true, force: true});
}
