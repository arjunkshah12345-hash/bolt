import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const dir = mkdtempSync(`${tmpdir()}/bolt-bench-`);
const rustc = execFileSync('rustup', ['which', 'rustc'], {encoding:'utf8'}).trim();
const commands = [
    ['Bolt', './bolt', [`${dir}/input.ts`, `${dir}/bolt.wasm`]],
    ['Bun', 'bun', ['build', `${dir}/input.ts`, '--no-bundle', '--outfile', `${dir}/bun.mjs`]],
    ['rustc', rustc, ['--target', 'wasm32-unknown-unknown', '--crate-type=cdylib', '-C', 'opt-level=0',
        '-C', 'overflow-checks=no', `${dir}/input.rs`, '-o', `${dir}/rust.wasm`]],
];

async function benchmark(count) {
    const indices = Array.from({length:count}, (_, index) => index);
    const formula = index => `((value * 31 + ${index}) ^ (value >> 3)) | 0`;
    writeFileSync(`${dir}/input.ts`, 'type i32 = number;\n' + indices.map(index =>
        `export function fn${index}(value: i32): i32 { return ${formula(index)}; }\n`).join(''));
    writeFileSync(`${dir}/input.rs`, indices.map(index =>
        `#[no_mangle] pub extern "C" fn fn${index}(value: i32) -> i32 { ${formula(index)} }\n`).join(''));
    const times = commands.map(() => []);
    for (let round = 0; round <= 9; round++) {
        for (let position = 0; position < commands.length; position++) {
            const slot = (position + round) % commands.length;
            const [, command, args] = commands[slot];
            const start = performance.now();
            execFileSync(command, args, {stdio:['ignore','ignore','inherit']});
            if (round) times[slot].push(performance.now() - start);
        }
    }
    const wasm = name => new WebAssembly.Instance(new WebAssembly.Module(readFileSync(`${dir}/${name}.wasm`))).exports;
    const modules = [wasm('bolt'), await import(`${pathToFileURL(`${dir}/bun.mjs`)}?count=${count}`), wasm('rust')];
    for (const mod of modules) {
        for (const index of indices) {
            for (const value of [-2147483648, -17, 0, 123456, 2147483647]) {
                assert.equal(mod[`fn${index}`](value), (Math.imul(value, 31) + index) ^ (value >> 3));
            }
        }
    }
    console.log(`${count} exports; TS ${statSync(`${dir}/input.ts`).size} bytes; Rust ${statSync(`${dir}/input.rs`).size} bytes`);
    times.forEach((samples, slot) => {
        samples.sort((left, right) => left - right);
        console.log(`${commands[slot][0]} median ${samples[4].toFixed(3)} ms, range ${samples[0].toFixed(3)}–${samples[8].toFixed(3)} ms`);
    });
}

try {
    for (const count of [1, 1000, 10000]) await benchmark(count);
} finally {
    rmSync(dir, {recursive:true, force:true});
}
