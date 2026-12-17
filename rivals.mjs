import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

const bolt = process.env.BOLT || './bolt';
const rust = execFileSync('rustup', ['which', 'rustc'], {encoding: 'utf8'}).trim();
const dir = mkdtempSync(`${tmpdir()}/bolt-rivals-`);
const measuredRounds = Number(process.env.RIVALS_ROUNDS || 8);
const executeWarm = 5;
const executeSamples = 31;
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');

function median(values) {
    const sorted = [...values].sort((left, right) => left - right);
    return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

function asI32(value) {
    return Number(BigInt.asIntN(32, BigInt(value >>> 0)));
}

function fnv(values) {
    let hash = 2166136261;
    for (const value of values) hash = Math.imul(hash ^ (value >>> 0), 16777619) >>> 0;
    return hash >>> 0;
}

const workloads = {
    rotate: {
        label: 'rotate-mix (shift/or/add/xor loops)',
        cases: [[0, 0], [-1, 1], [-2147483648, 3], [2147483647, 17], [123456789, 32]],
        hot: {index: 3, args: [-123456789, 1000000]},
        typescript(index) {
            const shift = index % 31 + 1;
            const salt = Math.imul(index + 1, 65537) >>> 0;
            return `export function work${index}(value:i32, rounds:i32):i32 {
    while (rounds > 0) {
        value = (value << ${shift}) | (value >>> ${32 - shift});
        value = ((value + ${salt}) ^ (value >>> 11)) | 0;
        rounds = rounds - 1;
    }
    return value;
}`;
        },
        rust(index) {
            const shift = index % 31 + 1;
            const salt = Math.imul(index + 1, 65537) >>> 0;
            return `#[no_mangle] pub extern "C" fn work${index}(mut value:u32, mut rounds:i32) -> u32 {
    while rounds > 0 {
        value = (value << ${shift}) | (value >> ${32 - shift});
        value = value.wrapping_add(${salt}) ^ (value >> 11);
        rounds -= 1;
    }
    value
}`;
        },
        reference(index, value, rounds) {
            const shift = index % 31 + 1;
            const salt = BigInt(index + 1) * 65537n;
            let state = BigInt(value >>> 0);
            for (let step = 0; step < rounds; step++) {
                state = BigInt.asUintN(32, (state << BigInt(shift)) | (state >> BigInt(32 - shift)));
                state = BigInt.asUintN(32, (state + salt) ^ (state >> 11n));
            }
            return asI32(Number(state));
        },
    },
    branches: {
        label: 'branch-heavy (data-dependent if/else)',
        cases: [[0], [1], [7], [64], [1000]],
        hot: {index: 1, args: [500000]},
        typescript(index) {
            const seed = 17 + index;
            return `export function work${index}(count:i32):i32 {
    let state:i32 = ${seed};
    while (count > 0) {
        if ((state & 1) != 0) { state = state * 3 + count; }
        else { state = (state >>> 1) ^ count; }
        count = count - 1;
    }
    return state;
}`;
        },
        rust(index) {
            const seed = 17 + index;
            return `#[no_mangle] pub extern "C" fn work${index}(mut count:i32) -> i32 {
    let mut state:i32 = ${seed};
    while count > 0 {
        if state & 1 != 0 { state = state.wrapping_mul(3).wrapping_add(count); }
        else { state = ((state as u32 >> 1) as i32) ^ count; }
        count -= 1;
    }
    state
}`;
        },
        reference(index, count) {
            let state = (17 + index) | 0;
            for (let left = count | 0; left > 0; left--) {
                if (state & 1) state = Math.imul(state, 3) + left | 0;
                else state = ((state >>> 1) ^ left) | 0;
            }
            return state;
        },
    },
    calls: {
        label: 'helper-calls (non-inline-looking call per iter)',
        cases: [[0], [1], [8], [64], [1000]],
        hot: {index: 2, args: [200000]},
        typescript(index) {
            const mul = 31 + index;
            const seed = 11 + index;
            return `function step${index}(value:i32):i32 { return value * ${mul} + (value >>> 7); }
export function work${index}(count:i32):i32 {
    let state:i32 = ${seed};
    while (count > 0) {
        state = count ^ step${index}(state);
        count = count - 1;
    }
    return state;
}`;
        },
        rust(index) {
            const mul = 31 + index;
            const seed = 11 + index;
            return `#[inline(never)] fn step${index}(value:u32) -> u32 { value.wrapping_mul(${mul}).wrapping_add(value >> 7) }
#[no_mangle] pub extern "C" fn work${index}(mut count:i32) -> i32 {
    let mut state:u32 = ${seed};
    while count > 0 {
        state = (count as u32) ^ step${index}(state);
        count -= 1;
    }
    state as i32
}`;
        },
        reference(index, count) {
            const mul = 31 + index;
            let state = (11 + index) >>> 0;
            for (let left = count | 0; left > 0; left--) {
                const stepped = Math.imul(state, mul) + (state >>> 7) >>> 0;
                state = ((left >>> 0) ^ stepped) >>> 0;
            }
            return asI32(state);
        },
    },
};

function generate(name, count) {
    const workload = workloads[name];
    const typescript = [];
    const rustCode = [`#![no_std]
#[panic_handler] fn panic(_: &core::panic::PanicInfo) -> ! { core::arch::wasm32::unreachable() }`];
    for (let index = 0; index < count; index++) {
        typescript.push(workload.typescript(index));
        rustCode.push(workload.rust(index));
    }
    const source = `${dir}/${name}-${count}.ts`;
    const equivalent = `${dir}/${name}-${count}.rs`;
    writeFileSync(source, typescript.join('\n'));
    writeFileSync(equivalent, rustCode.join('\n'));
    return {source, equivalent, workload};
}

function expectedChecksum(workload, count) {
    const values = [];
    for (let index = 0; index < count; index++) {
        for (const args of workload.cases) values.push(workload.reference(index, ...args) | 0);
    }
    return {values, checksum: fnv(values)};
}

function toolChecksum(api, workload, count) {
    const values = [];
    for (let index = 0; index < count; index++) {
        const fn = api[`work${index}`];
        assert.equal(typeof fn, 'function', `missing work${index}`);
        for (const args of workload.cases) values.push(fn(...args) | 0);
    }
    return fnv(values);
}

function toolsFor(source, equivalent) {
    return [
        {
            name: 'Bolt',
            artifact: 'Wasm',
            scope: 'narrow i32 dialect → standalone Wasm',
            command: bolt,
            args: [source],
            kind: 'wasm',
        },
        {
            name: 'Bun',
            artifact: 'JS',
            scope: 'TS transpile --no-bundle → JS (Node host)',
            command: 'bun',
            args: ['build', source, '--no-bundle', '--outfile'],
            kind: 'js',
        },
        {
            name: 'rustc',
            artifact: 'Wasm',
            scope: 'no_std cdylib, unoptimized LLVM',
            command: rust,
            args: [equivalent, '--target=wasm32-unknown-unknown', '--crate-type=cdylib', '-Cpanic=abort', '-o'],
            kind: 'wasm',
        },
        {
            name: 'rustc-O',
            artifact: 'Wasm',
            scope: 'no_std cdylib, -O LLVM',
            command: rust,
            args: [equivalent, '--target=wasm32-unknown-unknown', '--crate-type=cdylib', '-Cpanic=abort', '-O', '-o'],
            kind: 'wasm',
        },
    ].map(tool => ({...tool, compile: [], execute: []}));
}

async function loadArtifact(tool, path) {
    if (tool.kind === 'js') return (await import(`${pathToFileURL(path).href}?t=${Date.now()}`));
    return new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path))).exports;
}

async function compare(name, count) {
    const {source, equivalent, workload} = generate(name, count);
    const tsBytes = readFileSync(source).length;
    const rsBytes = readFileSync(equivalent).length;
    const {checksum: expected} = expectedChecksum(workload, count);
    const tools = toolsFor(source, equivalent);
    console.log(`\n== ${name}: ${workload.label} ==`);
    console.log(`${count} exports; TS ${tsBytes} bytes, Rust ${rsBytes} bytes; independent checksum ${expected >>> 0}`);
    console.log('phase A = CLI compile (process startup + disk I/O); phase B = Node-hosted execute of one hot export');
    console.log('artifacts: Bolt→Wasm, Bun→JS, rustc→Wasm, rustc-O→Wasm (not same pipeline)');

    for (let round = 0; round <= measuredRounds; round++) {
        for (const tool of tools) {
            const path = `${dir}/${tool.name}-${name}-${count}-${round}.${tool.kind === 'js' ? 'mjs' : 'wasm'}`;
            const start = performance.now();
            execFileSync(tool.command, [...tool.args, path], {stdio: ['ignore', 'ignore', 'inherit']});
            const elapsed = performance.now() - start;
            if (round) tool.compile.push(elapsed);
            tool.size = readFileSync(path).length;
            tool.api = await loadArtifact(tool, path);
            assert.equal(toolChecksum(tool.api, workload, count), expected, `${tool.name} checksum`);
        }
        tools.push(tools.shift());
    }

    const hotName = `work${workload.hot.index}`;
    const answer = workload.reference(workload.hot.index, ...workload.hot.args);
    for (let pass = 0; pass < executeWarm + executeSamples; pass++) {
        for (const tool of tools) {
            const start = performance.now();
            const result = tool.api[hotName](...workload.hot.args);
            const elapsed = performance.now() - start;
            assert.equal(result | 0, answer | 0, `${tool.name} ${hotName}`);
            if (pass >= executeWarm) tool.execute.push(elapsed);
        }
        tools.push(tools.shift());
    }

    const order = ['Bolt', 'Bun', 'rustc', 'rustc-O'];
    const ranked = [...tools].sort((left, right) => order.indexOf(left.name) - order.indexOf(right.name));
    for (const tool of ranked) {
        console.log(
            `${tool.name}→${tool.artifact}: compile ${median(tool.compile).toFixed(3)} ms, ` +
            `${tool.size} ${tool.artifact} bytes, execute ${median(tool.execute).toFixed(3)} ms ` +
            `[${tool.scope}]`
        );
    }
    return ranked.map(tool => ({
        workload: name,
        count,
        tool: tool.name,
        artifact: tool.artifact,
        compileMs: median(tool.compile),
        executeMs: median(tool.execute),
        bytes: tool.size,
        tsBytes,
        rsBytes,
        checksum: expected,
    }));
}

try {
    console.log(
        'Node', process.version,
        'Bun', execFileSync('bun', ['--version']).toString().trim(),
        execFileSync(rust, ['-V']).toString().trim(),
        'Bolt', digest(bolt)
    );
    console.log(`measured compile rounds ${measuredRounds} after 1 warm-up; execute median of ${executeSamples} after ${executeWarm} warm-ups; order rotates each round`);
    const counts = (process.env.RIVALS_COUNTS || '4,256').split(',').map(Number);
    const names = (process.env.RIVALS_WORKLOADS || 'rotate,branches,calls').split(',');
    const rows = [];
    for (const name of names) {
        assert.ok(workloads[name], `unknown workload ${name}`);
        for (const count of counts) rows.push(...await compare(name, count));
    }
    console.log('\n== median table (CLI compile ms / Node execute ms / artifact bytes) ==');
    for (const row of rows) {
        console.log(
            `${row.workload}\t${row.count}\t${row.tool}→${row.artifact}\t` +
            `${row.compileMs.toFixed(3)}\t${row.executeMs.toFixed(3)}\t${row.bytes}`
        );
    }
} finally {
    rmSync(dir, {recursive: true, force: true});
}
