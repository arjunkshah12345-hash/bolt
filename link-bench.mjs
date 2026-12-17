import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createInterface} from 'node:readline';
import {createHash} from 'node:crypto';

const dir = mkdtempSync(`${tmpdir()}/bolt-link-`);
const sources = Array.from({length:32}, (_, group) =>
    `function step${group}(value:i32):i32{return value*31+${group};}\n` +
    Array.from({length:2000}, (_, index) => `export function compute${group}_${index}(value:i32):i32 {
    let state = value ^ ${index};
    let rounds = 4;
    while (rounds > 0) {
        state = step${(group+1)%32}(state) ^ (state >>> 7);
        rounds = rounds - 1;
    }
    return state;
}\n`).join(''));
const files = sources.map((text, index) => {
    const path = `${dir}/${index}.ts`;
    writeFileSync(path, text);
    return path;
});
const compilers = [process.env.BASELINE, process.env.BOLT || './bolt'].filter(Boolean);
const workers = [];
const jobs = process.env.JOBS || '8';
const sample = (report, start) => [performance.now() - start, report.link_ns / 1e6, report.index_ns / 1e6];
const ordered = (items, round) => round % 2 ? [...items].reverse() : items;
const clean = `${dir}/clean.wasm`;
const multipliers = Array(32).fill(31);
function verify(bytes) {
    const api = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
    assert.equal(Object.keys(api).length, 64000);
    for (let group = 0; group < 32; group++) {
        const helper = (group + 1) % 32;
        for (let index = 0; index < 2000; index++) {
            const input = Math.imul(index + 1, 0x9e3779b1);
            let state = input ^ index;
            for (let round = 0; round < 4; round++) state = (Math.imul(state, multipliers[helper]) + helper) ^ (state >>> 7);
            assert.equal(api[`compute${group}_${index}`](input), state);
        }
    }
}
function build(compiler) {
    const start = performance.now();
    const report = JSON.parse(execFileSync(compiler, ['--project', '-j', jobs, clean, ...files]));
    return sample(report, start);
}
function summary(rows) {
    return ['wall', 'link', 'index'].slice(0, Number.isFinite(rows[0][2]) ? 3 : 2).map((label, col) => {
        const sorted = rows.map(row => row[col]).sort((left,right) => left-right);
        return `${label} median ${sorted[sorted.length >> 1].toFixed(3)} p95 ${sorted[Math.ceil(sorted.length*0.95)-1].toFixed(3)}`;
    }).join('; ');
}
try {
    console.log(`${sources.join('').length} bytes, ${jobs} jobs, milliseconds`);
    const runs = compilers.map(compiler => ({compiler, fresh:[], edits:[]}));
    for (let round = 0; round <= 11; round++) {
        for (const run of ordered(runs, round)) {
            const timing = build(run.compiler);
            if (round) run.fresh.push(timing);
            const bytes = readFileSync(clean);
            if (!round) {
                run.reference = bytes;
                verify(bytes);
            } else assert(bytes.equals(run.reference), `clean output mismatch: ${run.compiler}, round ${round}`);
        }
    }
    for (const [index, run] of runs.entries()) {
        const output = `${dir}/worker-${index}.wasm`;
        const child = spawn(run.compiler, ['--watch-project', '-j', jobs, output, ...files], {stdio:['pipe','pipe','inherit']});
        workers.push({child, output, run, closed:once(child, 'close'), replies:createInterface({input:child.stdout})[Symbol.asyncIterator]()});
    }
    for (let round = 0; round <= 31; round++) {
        if (round) {
            const index = (Math.floor((round - 1) / 3) * 7) % 32;
            multipliers[index] = round%2 ? 37 : 17001;
            writeFileSync(files[index], sources[index].replace('value*31', `value*${multipliers[index]}`));
            for (const run of ordered(runs, round)) {
                build(run.compiler);
                run.reference = readFileSync(clean);
            }
        }
        for (const worker of ordered(workers, round)) {
            const start = performance.now();
            worker.child.stdin.write('\n');
            const report = JSON.parse((await worker.replies.next()).value);
            const timing = sample(report, start);
            assert.equal(report.reused_files, round ? 31 : 0);
            assert(readFileSync(worker.output).equals(worker.run.reference), `edit mismatch: ${worker.run.compiler}, round ${round}`);
            if (round) worker.run.edits.push(timing);
        }
    }
    for (const run of runs) {
        verify(run.reference);
        console.log(run.compiler, createHash('sha256').update(readFileSync(run.compiler)).digest('hex'));
        console.log('fresh:', summary(run.fresh));
        console.log('edits:', summary(run.edits));
    }
} finally {
    for (const worker of workers) worker.child.stdin.end();
    await Promise.all(workers.map(worker => worker.closed));
    rmSync(dir, {recursive:true, force:true});
}
