import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';

const bolt = process.env.BOLT || './bolt';
const compilers = [process.env.BASELINE, bolt].filter(Boolean);
const compareRust = process.argv.includes('--rust');
const compareHost = process.argv.includes('--host');
const bunBin = process.env.BUN || 'bun';
const hostRounds = Number(process.env.HOST_ROUNDS || 6);

function asI32(value) {
    return value | 0;
}

function refMix(value, count) {
    value |= 0;
    count |= 0;
    while (count > 0) {
        value = (value << 4) | (value >>> 28);
        value = (value + 262148) ^ (value >>> 11);
        count = count - 1;
    }
    return asI32(value);
}

function refBranches(count) {
    count |= 0;
    let state = 17;
    while (count > 0) {
        if (state & 1) state = state * 3 + count;
        else state = (state >>> 1) ^ count;
        count = count - 1;
    }
    return asI32(state);
}

function refStep(value) {
    return asI32(value * 31 + (value >>> 7));
}

function refCalls(count) {
    count |= 0;
    let state = 11;
    while (count > 0) {
        state = count ^ refStep(state);
        count = count - 1;
    }
    return asI32(state);
}

function median(values) {
    const sorted = [...values].sort((left, right) => left - right);
    return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

function formatNs(ns) {
    return ns < 1000 ? `${ns.toFixed(3)} ns` : `${(ns / 1e6).toFixed(6)} ms`;
}

function rotate(list, offset) {
    const copy = [...list];
    const n = ((offset % copy.length) + copy.length) % copy.length;
    return copy.slice(n).concat(copy.slice(0, n));
}

const cases = [
    ['mix', [-123456789, 1000000], `export function mix(value:i32, count:i32):i32 {
        while(count>0){value=(value<<4)|(value>>>28);value=(value+262148)^(value>>>11);count=count-1;}return value;}`],
    ['sum', [1000000], `export function sum(count:i32):i32 {
        let result=0;while(count>0){result=result+count;count=count-1;}return result;}`],
    ['branches', [500000], `export function branches(count:i32):i32 {
        let state=17;while(count>0){if(state&1){state=state*3+count;}else{state=(state>>>1)^count;}count=count-1;}return state;}`],
    ['calls', [200000], `function step(value:i32):i32{return value*31+(value>>>7);}
        export function calls(count:i32):i32 {let state=11;while(count>0){state=count^step(state);count=count-1;}return state;}`],
    ['fibonacci', [25], readFileSync('example.ts', 'utf8')],
];

const hostCases = {
    mix: {args: [-123456789, 1000000], reference: refMix, source: cases[0][2]},
    branches: {args: [500000], reference: refBranches, source: cases[2][2]},
    calls: {args: [200000], reference: refCalls, source: cases[3][2]},
};

const dir = mkdtempSync(`${tmpdir()}/bolt-native-bench-`);
const input = `${dir}/input.ts`, wasm = `${dir}/out.wasm`;
try {
    const rust = `${dir}/native-control`;
    if (compareRust || compareHost) {
        // Link through zig cc when available: ZIG=path, or a non-empty .tools/ziglang/zig.
        const bundled = '.tools/ziglang/zig';
        const useZig = process.env.ZIG || (existsSync(bundled) && statSync(bundled).size > 0);
        const linker = useZig ? ['-C', 'linker=./zig-link.sh'] : [];
        console.log(execFileSync('rustc', ['-V'], {encoding: 'utf8'}).trim());
        execFileSync('rustc', ['-O', '-C', 'target-cpu=native', ...linker, 'native-control.rs', '-o', rust]);
    }

    if (compareHost) {
        const bunVersion = execFileSync(bunBin, ['--version'], {encoding: 'utf8'}).trim();
        console.log('host compare: Bolt ARM64 JIT / Bun runtime / rustc -O');
        console.log('bun', bunVersion);
        console.log('bolt', createHash('sha256').update(readFileSync(bolt)).digest('hex'));
        console.log('rounds', hostRounds, '(order rotates each round; timings exclude startup/compile)');

        const runners = [
            {
                label: 'Bolt ARM64 JIT',
                invoke: (name, args) => {
                    writeFileSync(input, hostCases[name].source);
                    return JSON.parse(execFileSync(bolt, ['--bench-run', input, name, ...args.map(String)], {encoding: 'utf8'}));
                },
            },
            {
                label: 'Bun runtime',
                invoke: (name, args) =>
                    JSON.parse(execFileSync(bunBin, ['native-control.mjs', name, ...args.map(String)], {encoding: 'utf8'})),
            },
            {
                label: 'rustc -O',
                invoke: (name, args) =>
                    JSON.parse(execFileSync(rust, [name, ...args.map(String)], {encoding: 'utf8'})),
            },
        ];

        for (const name of Object.keys(hostCases)) {
            const {args, reference} = hostCases[name];
            const expected = reference(...args);
            // Independent checksums: JS reference, Wasm, and each host runner.
            writeFileSync(input, hostCases[name].source);
            execFileSync(bolt, [input, wasm]);
            const wasmResult = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasm))).exports[name](...args);
            assert.equal(wasmResult, expected, `${name}: wasm vs independent JS`);

            const series = Object.fromEntries(runners.map(runner => [runner.label, []]));
            let bytes;
            for (let pass = 0; pass < hostRounds; pass++) {
                for (const runner of rotate(runners, pass)) {
                    const report = runner.invoke(name, args);
                    assert.equal(report.result, expected, `${name}/${runner.label}: result`);
                    assert(report.median_ns > 0, `${name}/${runner.label}: unresolved timer`);
                    series[runner.label].push(report.median_ns);
                    if (report.code_bytes !== undefined) bytes = report.code_bytes;
                }
            }

            console.log(`\n${name} args=${JSON.stringify(args)} checksum=${expected}${bytes !== undefined ? ` bolt_code=${bytes}B` : ''}`);
            for (const runner of runners) {
                const samples = series[runner.label];
                const mid = median(samples);
                const lo = Math.min(...samples);
                const hi = Math.max(...samples);
                const spread = ((hi - lo) / mid) * 100;
                console.log(
                    `  ${runner.label.padEnd(16)} median ${formatNs(mid)}  ` +
                    `range ${formatNs(lo)}–${formatNs(hi)}  (±${spread.toFixed(1)}% of median)  ` +
                    `n=${samples.length}`,
                );
            }
        }
        process.exit(0);
    }

    for (const compiler of compilers) console.log(compiler, createHash('sha256').update(readFileSync(compiler)).digest('hex'));
    for (const [name, args, text] of cases) {
        writeFileSync(input, text);
        execFileSync(compilers[0], [input, wasm]);
        const api = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasm))).exports;
        const expected = api[name](...args);
        const runs = compilers.map(compiler => ({compiler, samples: []}));
        if (compareRust) runs.push({compiler: rust, samples: []});
        for (let pass = 0; pass < 4; pass++) {
            for (const run of runs) {
                const prefix = run.compiler === rust ? [] : ['--bench-run', input];
                const report = JSON.parse(execFileSync(run.compiler, [...prefix, name, ...args.map(String)]));
                assert.equal(report.result, expected, name);
                assert(report.median_ns > 0, `${name}: unresolved timer`);
                run.samples.push(report.median_ns);
                run.bytes = report.code_bytes;
            }
            runs.reverse();
        }
        for (const run of runs) {
            const sorted = run.samples.sort((left, right) => left - right);
            const label = run.compiler === rust ? 'rustc -O' : `${run.compiler} ${run.bytes} bytes`;
            const mid = (sorted[1] + sorted[2]) / 2;
            console.log(name, label, mid < 1000 ? `${mid.toFixed(3)} ns` : `${(mid / 1e6).toFixed(6)} ms`);
        }
    }
    writeFileSync(input, Array.from({length: 10000}, (_, index) =>
        `export function fn${index}(value:i32):i32{return ((value*31+${index})^(value>>3))|0;}`).join('\n'));
    const runs = compilers.map(compiler => ({compiler, samples: []}));
    for (let pass = 0; pass <= 20; pass++) {
        for (const run of runs) {
            const start = performance.now();
            const output = execFileSync(run.compiler, ['--run', input, 'fn9999', '12345']);
            const elapsed = performance.now() - start;
            assert.equal(Number(output), (12345 * 31 + 9999) ^ (12345 >> 3));
            if (pass) run.samples.push(elapsed);
        }
        runs.reverse();
    }
    for (const run of runs) {
        const report = JSON.parse(execFileSync(run.compiler, ['--bench-run', input, 'fn9999', '12345']));
        if (report.jit_functions !== undefined) assert.equal(report.jit_functions, 1);
        const times = run.samples.sort((left, right) => left - right);
        console.log('10000 exports, one entry', run.compiler, report.code_bytes, 'bytes', ((times[9] + times[10]) / 2).toFixed(4), 'ms CLI');
    }
} finally {
    rmSync(dir, {recursive: true, force: true});
}
