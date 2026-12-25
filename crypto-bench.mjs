// Runtime of real code: the crypto corpus (corpus/crypto + corpus/crypto-bench.ts driver) on
// Bolt's ARM64 JIT, Node/V8 Wasm, and the same source translated to Rust (bolt-to-rust.mjs)
// under rustc -O -C target-cpu=native. Every runner must return the same checksum.
// Usage: node crypto-bench.mjs [rounds]   (ZIG=path links the Rust build through zig cc)
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';

const bolt = process.env.BOLT || './bolt';
const rounds = Number(process.argv[2] || 7);
const files = ['blake2s', 'chacha20', 'common', 'md5', 'sha1', 'sha256'].map(name => `corpus/crypto/${name}.ts`)
    .concat('corpus/crypto-bench.ts');
const cases = [['benchSha256', 16384, 4], ['benchSha1', 16384, 4], ['benchMd5', 16384, 4],
    ['benchBlake2s', 16384, 4], ['benchChacha20', 16384, 4]];
const dir = mkdtempSync(`${tmpdir()}/bolt-crypto-bench-`);
try {
    const wasm = `${dir}/crypto.wasm`, rust = `${dir}/crypto.rs`, binary = `${dir}/crypto-rs`;
    execFileSync(bolt, ['--project', '--memory', wasm, ...files], {stdio: 'ignore'});
    execFileSync('node', ['bolt-to-rust.mjs', rust, ...files]);
    const linker = process.env.ZIG ? ['-C', 'linker=./zig-link.sh'] : [];
    execFileSync('rustc', ['-O', '-C', 'target-cpu=native', ...linker, rust, '-o', binary], {stdio: ['ignore', 'ignore', 'pipe']});
    const module = new WebAssembly.Module(readFileSync(wasm));
    const runners = {
        'Bolt ARM64 JIT': (name, args) => JSON.parse(execFileSync(bolt, ['--bench-run', wasm, name, ...args.map(String)], {encoding: 'utf8'})),
        'rustc -O': (name, args) => JSON.parse(execFileSync(binary, [name, ...args.map(String)], {encoding: 'utf8'})),
        'Node Wasm (V8)': (name, args) => {
            const fn = new WebAssembly.Instance(module).exports[name];
            const result = fn(...args);
            for (let i = 0; i < 20; i++) fn(...args);
            const samples = [];
            for (let i = 0; i < 31; i++) {
                const start = process.hrtime.bigint();
                fn(...args);
                samples.push(Number(process.hrtime.bigint() - start));
            }
            samples.sort((a, b) => a - b);
            return {result, median_ns: samples[15]};
        },
    };
    console.log(`rounds ${rounds} (order rotates; each sample is a process median of 31 runs)`);
    for (const [name, ...args] of cases) {
        const expected = new WebAssembly.Instance(module).exports[name](...args);
        const times = Object.fromEntries(Object.keys(runners).map(label => [label, []]));
        for (let round = 0; round < rounds; round++) {
            const labels = Object.keys(runners);
            for (let i = 0; i < labels.length; i++) {
                const label = labels[(i + round) % labels.length];
                const {result, median_ns} = runners[label](name, args);
                if (result !== expected) throw new Error(`${label} ${name}: ${result} != ${expected}`);
                times[label].push(median_ns);
            }
        }
        console.log(`\n${name}(${args}) checksum=${expected}`);
        for (const [label, list] of Object.entries(times)) {
            list.sort((a, b) => a - b);
            console.log(`  ${label.padEnd(16)} median ${(list[list.length >> 1] / 1e3).toFixed(1)} us  range ${(list[0] / 1e3).toFixed(1)}–${(list.at(-1) / 1e3).toFixed(1)} us`);
        }
    }
} finally {
    rmSync(dir, {recursive: true, force: true});
}
