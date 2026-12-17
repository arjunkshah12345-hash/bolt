import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';

const compilers = [process.env.BASELINE, process.env.BOLT || './bolt'].filter(Boolean);
const dir = mkdtempSync(`${tmpdir()}/bolt-front-`);
const input = `${dir}/case.ts`, output = `${dir}/case.wasm`;
try {
    for (const width of [0, 4, 6, 8, 12, 32, 128, 512, 1023]) {
        const count = Math.ceil(10000 / (width + 1));
        const locals = Array.from({length:width}, (_, index) =>
            `let slot${index} = value + ${index};`).join('\n');
        const updates = Array.from({length:width}, (_, index) =>
            `value = value + slot${index};`).join('\n');
        const source = Array.from({length:count}, (_, index) =>
            `export function fn${index}(value: i32): i32 {\n${locals}\n${updates}\nreturn ((value * 31 + ${index}) ^ (value >> 3)) | 0;\n}\n`).join('');
        writeFileSync(input, source);
        const runs = compilers.map(compiler => ({compiler, samples:[]}));
        let reference;
        for (const run of runs) {
            execFileSync(run.compiler, [input, output]);
            const bytes = readFileSync(output);
            reference ??= bytes;
            assert.deepEqual(bytes, reference);
            const exports = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
            for (let index = 0; index < count; index++) {
                const value = (-17 * (width + 1) + width * (width - 1) / 2) | 0;
                assert.equal(exports[`fn${index}`](-17), (Math.imul(value,31) + index) ^ (value >> 3));
            }
        }
        for (let pass = 0; pass < 6; pass++) {
            for (const run of runs) {
                const stats = JSON.parse(execFileSync(run.compiler, ['--bench', input]));
                assert.equal(stats.functions, count);
                run.samples.push(stats.median_ns);
            }
            runs.reverse();
        }
        for (const run of runs) {
            const sorted = run.samples.sort((left,right) => left-right);
            console.log(width, 'locals', run.compiler, ((sorted[2]+sorted[3])/2e6).toFixed(4), 'ms');
        }
    }
} finally {
    rmSync(dir, {recursive:true, force:true});
}
