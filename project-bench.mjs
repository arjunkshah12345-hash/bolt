import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {crc32} from 'node:zlib';
import {createHash} from 'node:crypto';

const compiler = process.env.BOLT || './bolt';
const dir = mkdtempSync(`${tmpdir()}/bolt-scale-`);
const output = `${dir}/bench.wasm`;
const median = samples => samples.toSorted((left, right) => left-right)[samples.length >> 1];
const load = bytes => new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;

function scaling(perFile) {
    let size = 0;
    const files = Array.from({length:32}, (_, group) => {
        const path = `${dir}/file${group}.ts`;
        const source = `function mix${group}(arg:i32):i32{return arg*31+${group};}\n` +
            Array.from({length:perFile}, (_, pos) => `export function kernel${group}_${pos}(value:i32):i32 {
    let state = value ^ ${pos};
    let rounds = 4;
    while (rounds > 0) {
        state = mix${(group + 1) % 32}(state) ^ (state >>> 7);
        rounds = rounds - 1;
    }
    return state;
}\n`).join('');
        writeFileSync(path, source);
        size += source.length;
        return path;
    });
    const jobs = [1, 2, 4, 8];
    const samples = new Map(jobs.map(count => [count, []]));
    let reference;
    for (let round = 0; round <= 9; round++) {
        for (let slot = 0; slot < jobs.length; slot++) {
            const count = jobs[(slot + round) % jobs.length];
            const start = performance.now();
            const result = execFileSync(compiler, ['--project', '-j', `${count}`, output, ...files]);
            const elapsed = performance.now() - start;
            const report = JSON.parse(result);
            assert.equal(report.jobs, count);
            if (round) samples.get(count).push([elapsed, report.read_parse_ns / 1e6, report.link_ns / 1e6]);
            const bytes = readFileSync(output);
            if (reference) assert.deepEqual(bytes, reference);
            else {
                reference = bytes;
                const api = load(bytes);
                for (let group = 0; group < 32; group++) {
                    for (let pos = 0; pos < perFile; pos++) {
                        let state = 123456 ^ pos;
                        for (let step = 0; step < 4; step++) state = (Math.imul(state, 31) + (group + 1) % 32) ^ (state >>> 7);
                        assert.equal(api[`kernel${group}_${pos}`](123456), state);
                    }
                }
            }
        }
    }
    console.log(`${size} source bytes, ${32 * perFile} exports, ${reference.length} Wasm bytes, ms: wall / read+parse / link`);
    for (const [count, rows] of samples) {
        console.log(`${count} jobs:`, ...[0, 1, 2].map(col => median(rows.map(row => row[col])).toFixed(3)));
    }
}

function runChecksums() {
    const control = `${dir}/control.ts`;
    writeFileSync(control, 'export function slice8(start:i32,length:i32,seed:i32):i32{return finishCrc(start,start+length,~seed);}');
    execFileSync(compiler, ['--project', '--memory', output, 'checksums/crc.ts', 'checksums/table.ts', control]);
    const api = load(readFileSync(output));
    const offset = api.initTable();
    const data = Buffer.alloc(1024 * 1024);
    data.fill(readFileSync('bolt.c'));
    api.memory.grow(16);
    new Uint8Array(api.memory.buffer, offset).set(data);
    for (const size of [64, 128, 4096, 1048576]) {
        const input = data.subarray(0, size);
        const expected = crc32(input);
        const tools = [['Bolt', () => api.crc32(offset, size, 0) >>> 0, []],
            ['Slice8', () => api.slice8(offset, size, 0) >>> 0, []], ['Node zlib', () => crc32(input), []]];
        const batch = Math.max(1, 65536 / size);
        for (let round = 0; round < 72; round++) {
            for (const [, run, samples] of tools) {
                const start = performance.now();
                let sum = 0;
                for (let step = 0; step < batch; step++) sum += run();
                const elapsed = performance.now() - start;
                assert.equal(sum, expected * batch);
                if (round >= 9) samples.push(elapsed / batch);
            }
            tools.push(tools.shift());
        }
        console.log(`${size} bytes CRC-32 ns/call:`, tools.map(([name, , samples]) => `${name} ${(median(samples)*1e6).toFixed(1)}`).join(', '));
    }
}

try {
    console.log('Compiler SHA-256:', createHash('sha256').update(readFileSync(compiler)).digest('hex'));
    scaling(4);
    scaling(2000);
    runChecksums();
} finally {
    rmSync(dir, {recursive:true, force:true});
}
