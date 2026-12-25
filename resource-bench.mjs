#!/usr/bin/env node
// G6 resource metrics: peak RSS + wall time per compiler on fixed corpora.
//   node resource-bench.mjs            (ROUNDS=7, ZIG=path for the C lane, BOLT=./bolt)
// Peak RSS comes from /usr/bin/time (-l on macOS, -v on Linux), which reports the
// child's own rusage. rustc is resolved to the sysroot binary, not the rustup shim,
// so the measured process is the real compiler. Every Wasm artifact is validated.
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir, cpus, platform, arch, homedir} from 'node:os';
import {join} from 'node:path';

const ROUNDS = Number(process.env.ROUNDS) || 7;
const bolt = process.env.BOLT || './bolt';
const timeoutMs = Number(process.env.TIMEOUT_MS) || 120000;
const darwin = platform() === 'darwin';
const timeBin = '/usr/bin/time';
if (!existsSync(timeBin)) { console.error('resource-bench: /usr/bin/time not found'); process.exit(2); }

function which(name) {
    const r = spawnSync('sh', ['-c', `command -v ${name}`], {encoding: 'utf8'});
    return r.status === 0 ? r.stdout.trim() : null;
}
function realRustc() {
    if (!which('rustc')) return null;
    try {
        const sysroot = execFileSync('rustc', ['--print', 'sysroot'], {encoding: 'utf8', timeout: timeoutMs}).trim();
        const bin = join(sysroot, 'bin', 'rustc');
        const targets = execFileSync(bin, ['--print', 'target-libdir', '--target=wasm32-unknown-unknown'], {encoding: 'utf8'}).trim();
        return existsSync(targets) ? bin : null;
    } catch { return null; }
}

function measure(command, args) {
    const flag = darwin ? '-l' : '-v';
    const started = process.hrtime.bigint();
    const r = spawnSync(timeBin, [flag, command, ...args], {encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 << 20});
    const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`${command} exited ${r.status}: ${r.stderr.slice(-2000)}`);
    let rssBytes;
    if (darwin) {
        const m = r.stderr.match(/(\d+)\s+maximum resident set size/);
        rssBytes = m && Number(m[1]);
    } else {
        const m = r.stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/);
        rssBytes = m && Number(m[1]) * 1024;
    }
    if (!rssBytes) throw new Error(`could not parse RSS for ${command}`);
    return {wallMs, rssBytes};
}

const median = xs => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
const mib = b => (b / 1048576).toFixed(1);

// Large synthetic corpus: 4000 exported functions with calls + loops (Bolt and Rust variants).
function largeCorpus(dir) {
    const N = 4000;
    let ts = 'type i32 = number;\n', rs = '#![no_std]\n#[panic_handler] fn p(_: &core::panic::PanicInfo) -> ! { loop {} }\n';
    for (let i = 0; i < N; i++) {
        const prev = i ? `f${i - 1}(x & 255)` : 'x';
        ts += `export function f${i}(x: i32): i32 { let a = x * ${i % 97 + 3}; let n = 0; while (n < (x & 7)) { a = a ^ (a << 1) + ${i}; n = n + 1; } return a + ${prev}; }\n`;
        rs += `#[no_mangle] pub extern "C" fn f${i}(x: i32) -> i32 { let mut a = x.wrapping_mul(${i % 97 + 3}); let mut n = 0; while n < (x & 7) { a = a ^ (a << 1).wrapping_add(${i}); n += 1; } a.wrapping_add(${i ? `f${i - 1}(x & 255)` : 'x'}) }\n`;
    }
    writeFileSync(join(dir, 'large.ts'), ts);
    writeFileSync(join(dir, 'large.rs'), rs);
    return {ts: join(dir, 'large.ts'), rs: join(dir, 'large.rs'), functions: N};
}

const work = mkdtempSync(join(tmpdir(), 'bolt-rss-'));
try {
    const rustc = realRustc();
    const zig = process.env.ZIG && existsSync(process.env.ZIG) ? process.env.ZIG : null;
    const bun = which('bun');
    const large = largeCorpus(work);
    const appExports = [...readFileSync('app-suite.ts', 'utf8').matchAll(/export function (\w+)/g)].map(m => m[1]);
    const corpora = [
        {name: 'app-suite', ts: 'app-suite.ts', rs: 'app-suite.rs', c: 'app-suite.c', exports: appExports},
        {name: `large-${large.functions}`, ts: large.ts, rs: large.rs, c: null, exports: null},
    ];
    const rows = [];
    for (const corpus of corpora) {
        const lanes = [{name: 'Bolt', kind: 'Wasm', cmd: bolt, args: out => [corpus.ts, out]}];
        if (rustc) {
            const base = out => [corpus.rs, '--target=wasm32-unknown-unknown', '--crate-type=cdylib', '-Cpanic=abort', '-C', 'strip=debuginfo', '-o', out];
            lanes.push({name: 'rustc', kind: 'Wasm', cmd: rustc, args: base});
            lanes.push({name: 'rustc -O', kind: 'Wasm', cmd: rustc, args: out => [...base(out), '-O']});
        }
        if (zig && corpus.c) lanes.push({name: 'zig cc -O2', kind: 'Wasm', cmd: zig, args: out => ['cc', '-target', 'wasm32-freestanding', '-O2', '-nostdlib', '-Wl,--no-entry', ...corpus.exports.map(e => `-Wl,--export=${e}`), '-o', out, corpus.c]});
        if (bun) lanes.push({name: 'bun build', kind: 'JS (not same-target)', cmd: bun, args: out => ['build', corpus.ts, '--outfile', out, '--target=node']});
        for (const lane of lanes) {
            const rss = [], wall = [];
            const out = join(work, `${corpus.name}-${lane.name.replace(/\W+/g, '_')}.${lane.kind === 'Wasm' ? 'wasm' : 'js'}`);
            for (let round = 0; round < ROUNDS + 1; round++) {
                rmSync(out, {force: true});
                const m = measure(lane.cmd, lane.args(out));
                if (round) { rss.push(m.rssBytes); wall.push(m.wallMs); } // round 0 = warm-up
            }
            if (lane.kind === 'Wasm' && !WebAssembly.validate(readFileSync(out))) throw new Error(`${lane.name} produced invalid Wasm`);
            rows.push({corpus: corpus.name, tool: lane.name, output: lane.kind, medianRssMiB: Number(mib(median(rss))), maxRssMiB: Number(mib(Math.max(...rss))), medianWallMs: Number(median(wall).toFixed(2)), bytes: readFileSync(out).length});
        }
    }
    const header = {host: `${platform()} ${arch()} ${cpus()[0]?.model ?? ''}`.trim(), node: process.version, rounds: ROUNDS, bolt, rustc, zig, bun};
    console.log(JSON.stringify(header));
    console.log('| Corpus | Tool | Output | Peak RSS median (MiB) | Peak RSS max | Wall median (ms) | Bytes |');
    console.log('|---|---|---|---:|---:|---:|---:|');
    for (const r of rows) console.log(`| ${r.corpus} | ${r.tool} | ${r.output} | ${r.medianRssMiB} | ${r.maxRssMiB} | ${r.medianWallMs} | ${r.bytes} |`);
    if (process.env.JSON_OUT) writeFileSync(process.env.JSON_OUT, JSON.stringify({header, rows}, null, 2).split(homedir()).join('~'));
} finally {
    rmSync(work, {recursive: true, force: true});
}
