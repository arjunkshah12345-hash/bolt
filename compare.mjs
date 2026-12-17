import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const asc = './.tools/node_modules/.bin/asc';
const inputs = [-2147483648, -123456789, -1, 0, 1, 2, 270, 65535, 2147483647];
const rounds = 10;
const boltHash = () => createHash('sha256').update(readFileSync('./bolt')).digest('hex');
const originalHash = boltHash();

function kernels(index) {
    return `function mix${index}(value: i32): i32 {
    return (value ^ (value >> 13)) * ${31 + 2 * index};
}
export function hash${index}(value: i32): i32 {
    let count: i32 = 8;
    while (count > 0) {
        value = mix${index}(value) + count;
        count = count - 1;
    }
    return value;
}
export function gcd${index}(value: i32): i32 {
    let divisor: i32 = ${192 + index};
    value = value & 2147483647;
    while (divisor != 0) {
        const remainder: i32 = value % divisor;
        value = divisor;
        divisor = remainder;
    }
    return value;
}
export function bits${index}(value: i32): i32 {
    value = value ^ ${index};
    let total: i32 = 0;
    while (value != 0) {
        value = value & (value - 1);
        total = total + 1;
    }
    return total;
}
export function power${index}(value: i32): i32 {
    let exponent: i32 = ${17 + index};
    let result: i32 = 1;
    value = value & 255;
    while (exponent > 0) {
        if ((exponent & 1) != 0) {
            result = (result * value) % 257;
        }
        value = (value * value) % 257;
        exponent = exponent >> 1;
    }
    return result;
}
`;
}

function references(index, input) {
    let hash = input;
    for (let count = 8; count > 0; count--) {
        hash = (Math.imul(hash ^ (hash >> 13), 31 + 2 * index) + count) | 0;
    }
    let gcd = 192 + index;
    while ((input & 2147483647) % gcd || (192 + index) % gcd) gcd--;
    const bits = ((input ^ index) >>> 0).toString(2).replaceAll('0', '').length;
    const power = Number(BigInt(input & 255) ** BigInt(17 + index) % 257n);
    return {hash, gcd, bits, power};
}

function verify(bytes, expected, tool) {
    const {exports} = new WebAssembly.Instance(new WebAssembly.Module(bytes));
    expected.forEach((cases, index) => {
        inputs.forEach((value, position) => {
            for (const [kernel, result] of Object.entries(cases[position])) {
                const name = kernel + index;
                assert.equal(exports[name](value), result, `${tool} ${name}(${value})`);
            }
        });
    });
}

async function warm(input, source, expected) {
    const {main} = await import('./.tools/node_modules/assemblyscript/dist/asc.js');
    const stats = JSON.parse(execFileSync('./bolt', ['--bench', input], {encoding:'utf8'}));
    const output = input + '.wasm';
    execFileSync('./bolt', [input, output]);
    const bytes = readFileSync(output);
    assert.equal(stats.wasm_bytes, bytes.length);
    verify(bytes, expected, 'Bolt');
    const times = [];
    for (let round = 0; round <= 31; round++) {
        let artifact;
        const start = performance.now();
        const {error} = await main(['input.ts', '--runtime', 'stub', '-o', 'out.wasm'], {
            readFile:name => name === 'input.ts' ? source : null,
            listFiles:() => [],
            writeFile:(name, data) => { if (name === 'out.wasm') artifact = data; },
        });
        const elapsed = performance.now() - start;
        if (error) throw error;
        if (round) times.push(elapsed);
        verify(artifact, expected, 'asc');
    }
    times.sort((left, right) => left-right);
    assert.equal(boltHash(), originalHash);
    console.log(`${stats.functions} functions, ${stats.input_bytes} bytes, in-memory median / p95 ms`);
    console.log(`Bolt ${stats.median_ns / 1e6} / ${stats.p95_ns / 1e6}; asc ${times[15].toFixed(4)} / ${times[29].toFixed(4)}`);
}

async function benchmark(dir, count) {
    const indices = Array.from({length:count}, (_, index) => index);
    const source = indices.map(kernels).join('');
    const input = join(dir, 'input.ts');
    writeFileSync(input, source);
    const expected = indices.map(index => inputs.map(value => references(index, value)));
    if (process.argv.includes('--warm')) return warm(input, source, expected);
    const tools = [
        {name:'Bolt', command:'./bolt', args:[input], times:[]},
        {name:'asc', command:asc, args:[input, '--runtime', 'stub', '-o'], times:[]},
    ];
    for (let round = 0; round <= rounds; round++) {
        for (const tool of tools) {
            const output = join(dir, `${tool.name}-${count}-${round}.wasm`);
            const args = [...tool.args, output];
            const start = performance.now();
            execFileSync(tool.command, args, {stdio:['ignore', 'ignore', 'inherit']});
            const elapsed = performance.now() - start;
            assert.equal(boltHash(), originalHash, 'Bolt changed during benchmark; rerun');
            if (round) tool.times.push(elapsed);
            const bytes = readFileSync(output);
            if (tool.size !== undefined) assert.equal(bytes.length, tool.size);
            tool.size = bytes.length;
            verify(bytes, expected, tool.name);
        }
        if (round) tools.reverse();
    }
    console.log(`${count * 4} exports, ${Buffer.byteLength(source)} source bytes, ${count * 4 * inputs.length} checks per build`);
    for (const {name, times, size} of tools) {
        times.sort((left, right) => left - right);
        const median = (times[rounds / 2 - 1] + times[rounds / 2]) / 2;
        console.log(`${name}: ${size} Wasm bytes, median ${median.toFixed(3)} ms, range ${times[0].toFixed(3)}–${times.at(-1).toFixed(3)} ms`);
    }
}

console.log(`Node ${process.version}, ${process.platform}/${process.arch}, asc ${execFileSync(asc, ['--version'], {encoding:'utf8'}).trim()}`);
console.log(`Bolt SHA-256: ${originalHash}`);
const dir = mkdtempSync(join(tmpdir(), 'bolt-compare-'));
try {
    for (const count of [1, 100, 1000]) await benchmark(dir, count);
} finally {
    rmSync(dir, {recursive:true, force:true});
}
