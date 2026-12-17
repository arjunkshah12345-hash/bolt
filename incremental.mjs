import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createInterface} from 'node:readline';
import {once} from 'node:events';

const dir = mkdtempSync(`${tmpdir()}/bolt-edits-`);
const input = `${dir}/edit.ts`;
const output = `${dir}/edit.wasm`;
const clean = `${dir}/clean.wasm`;
const compiler = process.env.BOLT || './bolt';
const worker = spawn(compiler, ['--watch', input, output]);
const closed = once(worker, 'close');
const replies = createInterface({input:worker.stdout})[Symbol.asyncIterator]();
let diagnostics = '';
worker.stderr.on('data', chunk => diagnostics += chunk);

async function edit(text, expectedReuse, valid = true) {
    writeFileSync(input, text);
    const before = valid ? null : readFileSync(output);
    worker.stdin.write('\n');
    const result = await replies.next();
    assert(!result.done, diagnostics);
    const report = JSON.parse(result.value);
    assert.equal(report.ok, valid, diagnostics);
    if (!valid) return assert.deepEqual(readFileSync(output), before);
    if (expectedReuse !== undefined) assert.equal(report.reused, expectedReuse);
    return report;
}

function verify() {
    execFileSync(compiler, [input, clean]);
    const bytes = readFileSync(output);
    assert.deepEqual(bytes, readFileSync(clean));
    return new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
}

try {
    const even = 'export function even(num:i32):i32 { if(num==0){return 1;} return odd(num-1); }';
    const odd = 'function odd(num:i32):i32 { if(num==0){return 0;} return even(num-1); }';
    const filler = 'function other():i32 {return 9;}';
    await edit(even + odd + filler, 0);
    assert.equal(verify().even(14), 1);
    await edit(even + filler + odd, 1);
    assert.equal(verify().even(13), 0);
    await edit(even + filler, 0, false);
    await edit(even + filler + odd.replace('num:i32', 'num:i32, more:i32'), 0, false);
    await edit(even + '/*', 0, false);
    await edit(even + filler + odd + '\0', 0, false);
    await edit(`// moved\n${even} /* gap */ ${filler} ${odd}`, 3);
    assert.equal(verify().even(15), 0);
    assert.match(diagnostics, /unknown function/);
    assert.match(diagnostics, /wrong argument count/);
    const chain = Array.from({length:180}, (_, index) =>
        `export function step${index}(num:i32):i32{return ${index ? `step${index-1}(num)` : 'num'}+${index};}`);
    let seed = 11;
    for (let round = 0; round < 50; round++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        const pos = seed % chain.length;
        const other = (seed >>> 12) % chain.length;
        [chain[pos], chain[other]] = [chain[other], chain[pos]];
        await edit(chain.join('\n'));
        assert.equal(verify().step179(1), 16111);
    }
    console.log('PASS: incremental and clean binaries identical through 50 permutations, invalid edits, recovery, mutual recursion');

    const corpus = Array.from({length:10000}, (_, index) =>
        `export function fn${index}(value: i32): i32 { return ((value * 31 + ${index}) ^ (value >> 3)) | 0; }\n`);
    await edit(corpus.join(''), 0);
    const samples = [];
    for (let round = 0; round < 31; round++) {
        const index = (round * 317) % corpus.length;
        corpus[index] = corpus[index].replace(`+ ${index}`, `+ ${10000 + index}`);
        samples.push(await edit(corpus.join(''), 9999));
        const mod = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(output)));
        assert.equal(mod.exports[`fn${index}`](0), 10000 + index);
    }
    verify();
    for (const metric of ['compile_ns', 'total_ns']) {
        const times = samples.map(row => row[metric]).sort((left, right) => left-right);
        console.log(`1 of 10000 changed, ${metric}: median ${times[15]}, p95 ${times[29]}`);
    }
    console.log('Full in-memory rebuild:', execFileSync(compiler, ['--bench', input], {encoding:'utf8'}).trim());
} finally {
    worker.stdin.end();
    const [status] = await closed;
    rmSync(dir, {recursive:true, force:true});
    assert.equal(status, 0, diagnostics);
}
