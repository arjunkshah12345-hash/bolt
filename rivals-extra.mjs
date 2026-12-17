#!/usr/bin/env node
// G3: rivals beyond Bun/rustc on the practical app-suite.
//   ZIG=<validated zig> ROUNDS=15 nice -n 15 node rivals-extra.mjs
// Cold lanes spawn a fresh process per round (median after one warm-up).
// Same-target lanes emit Wasm and must match Bolt's results on every export over a
// fixed argument grid. Transpile-only lanes (esbuild, swc) emit JS, have JS number
// semantics, and are labeled "not same-target": they bound the cost of a type-strip.
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir, platform, arch, cpus} from 'node:os';
import {join, resolve} from 'node:path';

const ROUNDS = Number(process.env.ROUNDS) || 15;
const bolt = resolve(process.env.BOLT || './bolt');
const tools = resolve('.tools/node_modules');
const require = createRequire(join(tools, 'noop.js'));
const zig = process.env.ZIG && existsSync(process.env.ZIG) ? resolve(process.env.ZIG) : null;
const ts = resolve('app-suite.ts'), c = resolve('app-suite.c');
const work = mkdtempSync(join(tmpdir(), 'bolt-rivals-extra-'));
const median = xs => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

function run(cmd, args) {
    const r = spawnSync(cmd, args, {encoding: 'utf8', timeout: 120000});
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} → ${r.status}\n${r.stderr}`);
}
function timeCold(steps) {
    const samples = [];
    for (let round = 0; round <= ROUNDS; round++) {
        const start = process.hrtime.bigint();
        for (const [cmd, args] of steps) run(cmd, args);
        if (round) samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    return median(samples);
}
function timeWarm(fn, iterations = 200) {
    for (let i = 0; i < 20; i++) fn();
    const samples = [];
    for (let i = 0; i < iterations; i++) {
        const start = process.hrtime.bigint();
        fn();
        samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    return median(samples);
}
function results(wasmPath) {
    const {exports} = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasmPath)));
    const out = {};
    for (const name of Object.keys(exports).sort()) {
        if (typeof exports[name] !== 'function') continue;
        const grid = [0, 1, 2, 7, 29, 64, -1, -13, 400, 1999];
        const values = [];
        for (let i = 0; i < grid.length; i++) {
            const args = Array.from({length: exports[name].length}, (_, k) => grid[(i + 3 * k) % grid.length]);
            try { values.push(exports[name](...args) | 0); } catch (error) { values.push(`trap:${error.message}`); }
        }
        out[name] = values.join(',');
    }
    return out;
}

try {
    const lanes = [];
    const boltOut = join(work, 'bolt.wasm');
    lanes.push({name: 'Bolt', output: 'Wasm', ms: timeCold([[bolt, [ts, boltOut]]]), wasm: boltOut});
    const asc = join(tools, '.bin/asc');
    if (existsSync(asc)) {
        const o0 = join(work, 'asc.wasm'), o3 = join(work, 'asc-O3.wasm');
        lanes.push({name: 'AssemblyScript (asc)', output: 'Wasm', ms: timeCold([[asc, [ts, '--runtime', 'stub', '-o', o0]]]), wasm: o0});
        lanes.push({name: 'AssemblyScript (asc -O3)', output: 'Wasm', ms: timeCold([[asc, [ts, '--runtime', 'stub', '-O3', '-o', o3]]]), wasm: o3});
    }
    if (zig) {
        const exportsList = [...readFileSync(ts, 'utf8').matchAll(/export function (\w+)/g)].map(m => `-Wl,--export=${m[1]}`);
        const z0 = join(work, 'zig-O0.wasm');
        lanes.push({name: 'zig cc -O0 (C)', output: 'Wasm', ms: timeCold([[zig, ['cc', '-target', 'wasm32-freestanding', '-O0', '-fno-sanitize=all', '-nostdlib', '-Wl,--no-entry', ...exportsList, '-o', z0, c]]]), wasm: z0});
    }
    const wasmOpt = join(tools, '.bin/wasm-opt');
    if (existsSync(wasmOpt)) {
        const opt = join(work, 'bolt-opt.wasm');
        lanes.push({name: 'Bolt + wasm-opt -O2', output: 'Wasm', ms: timeCold([[bolt, [ts, boltOut]], [wasmOpt, ['-O2', boltOut, '-o', opt]]]), wasm: opt});
    }
    const esbuildBin = join(tools, '.bin/esbuild');
    if (existsSync(esbuildBin)) {
        lanes.push({name: 'esbuild CLI (TS→JS strip)', output: 'JS, not same-target', ms: timeCold([[esbuildBin, [ts, `--outfile=${join(work, 'esbuild.js')}`, '--log-level=error']]])});
    }

    const expected = results(boltOut);
    for (const lane of lanes) {
        if (!lane.wasm) { lane.check = 'n/a (JS)'; continue; }
        const got = results(lane.wasm);
        const keys = Object.keys(expected);
        const ok = keys.every(k => got[k] === expected[k]);
        if (!ok) throw new Error(`${lane.name}: results differ from Bolt`);
        lane.check = `match (${keys.length} exports × 10 vectors)`;
        lane.bytes = readFileSync(lane.wasm).length;
    }

    const warm = [];
    const benchJson = JSON.parse(execFileSync(bolt, ['--bench', ts], {encoding: 'utf8'}));
    warm.push({name: 'Bolt (--bench, in-process)', ms: benchJson.median_ns / 1e6, output: 'Wasm'});
    const source = readFileSync(ts, 'utf8');
    try {
        const esbuild = require('esbuild');
        warm.push({name: 'esbuild transformSync', ms: timeWarm(() => esbuild.transformSync(source, {loader: 'ts'})), output: 'JS, not same-target'});
    } catch (error) { warm.push({name: 'esbuild transformSync', ms: NaN, output: `unavailable: ${error.message}`}); }
    try {
        const swc = require('@swc/core');
        warm.push({name: 'swc transformSync', ms: timeWarm(() => swc.transformSync(source, {jsc: {parser: {syntax: 'typescript'}, target: 'es2022'}})), output: 'JS, not same-target'});
    } catch (error) { warm.push({name: 'swc transformSync', ms: NaN, output: `unavailable: ${error.message}`}); }

    console.log(JSON.stringify({host: `${platform()} ${arch()} ${cpus()[0]?.model ?? ''}`.trim(), node: process.version, rounds: ROUNDS,
        bolt: execFileSync('shasum', ['-a', '256', bolt], {encoding: 'utf8'}).slice(0, 16)}));
    console.log('\nCold CLI (fresh process, median ms)\n| Tool | Output | Median ms | Bytes | Results vs Bolt |\n|---|---|---:|---:|---|');
    for (const l of lanes) console.log(`| ${l.name} | ${l.output} | ${l.ms.toFixed(2)} | ${l.bytes ?? ''} | ${l.check} |`);
    console.log('\nWarm in-process (median ms)\n| Tool | Output | Median ms |\n|---|---|---:|');
    for (const w of warm) console.log(`| ${w.name} | ${w.output} | ${Number.isNaN(w.ms) ? 'n/a' : w.ms.toFixed(4)} |`);
} finally {
    rmSync(work, {recursive: true, force: true});
}
