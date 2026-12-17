import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync, writeFileSync, linkSync, mkdirSync, renameSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createInterface} from 'node:readline';
import {crc32, deflateSync} from 'node:zlib';

function writeSameSizeRestoringMtime(path, text) {
    const prior = readFileSync(path);
    assert.equal(Buffer.byteLength(text), prior.length, 'same-size edit requires equal UTF-8 length');
    const stamp = `${path}.mtime`;
    assert.equal(spawnSync('cp', ['-p', path, stamp]).status, 0);
    writeFileSync(path, text);
    assert.equal(spawnSync('touch', ['-r', stamp, path]).status, 0);
    unlinkSync(stamp);
}

function atomicReplaceRestoringMtime(path, text) {
    const prior = readFileSync(path);
    assert.equal(Buffer.byteLength(text), prior.length, 'same-size atomic replace requires equal UTF-8 length');
    const stamp = `${path}.mtime`;
    const temp = `${path}.tmp`;
    assert.equal(spawnSync('cp', ['-p', path, stamp]).status, 0);
    writeFileSync(temp, text);
    assert.equal(spawnSync('touch', ['-r', stamp, temp]).status, 0);
    renameSync(temp, path);
    unlinkSync(stamp);
}

const compiler = process.env.BOLT || './bolt';
const dir = mkdtempSync(`${tmpdir()}/bolt-project-`);
const output = `${dir}/project.wasm`;
const file = (name, text) => {
    const path = `${dir}/${name}.ts`;
    writeFileSync(path, text);
    return path;
};
function build(files, jobs, error, options = [], destination = output) {
    const result = spawnSync(compiler, ['--project', '-j', String(jobs), ...options, destination, ...files], {encoding:'utf8'});
    assert.ifError(result.error);
    if (error) {
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, error);
        return;
    }
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).files, files.length);
    return readFileSync(destination);
}
const instantiate = bytes => new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;

async function edits() {
    const first = file('caller', 'export function main():i32{return helper(21);}');
    const second = file('callee', 'function helper(arg:i32):i32{return arg*2;}');
    const files = [first, second];
    const worker = spawn(compiler, ['--watch-project', '-j', '2', output, ...files]);
    const closed = once(worker, 'close');
    const replies = createInterface({input:worker.stdout})[Symbol.asyncIterator]();
    let errors = '';
    worker.stderr.on('data', chunk => errors += chunk);
    async function request(reused, expected, relinked) {
        const prior = expected === undefined && readFileSync(output);
        worker.stdin.write('\n');
        const result = await replies.next();
        assert(!result.done, errors);
        const report = JSON.parse(result.value);
        if (expected === undefined) {
            assert.equal(report.ok, false);
            assert.deepEqual(readFileSync(output), prior);
        } else {
            assert.equal(report.reused_files, reused, errors);
            assert.equal(report.relinked_files, relinked, errors);
            const bytes = readFileSync(output);
            assert.equal(instantiate(bytes).main(), expected);
            assert.deepEqual(bytes, build(files, 1, null, [], `${dir}/clean.wasm`));
        }
    }
    try {
        await request(0, 42, 2);
        await request(2, 42, 0);
        for (const value of [1, 400000, 2, 70000]) {
            writeFileSync(second, `function helper(arg:i32):i32{return arg*${value};}`);
            await request(1, 21 * value, 1);
        }
        writeFileSync(second, 'function helper(arg:i32):i32{return arg*3;}');
        await request(1, 63, 1);
        writeSameSizeRestoringMtime(second, 'function helper(arg:i32):i32{return arg*5;}');
        await request(1, 105, 1);
        atomicReplaceRestoringMtime(second, 'function helper(arg:i32):i32{return arg*7;}');
        await request(1, 147, 1);
        writeFileSync(second, 'function helper(arg:i32):i32{return arg*70000;}');
        await request(1, 1470000, 1);
        writeFileSync(first, 'export function main():i32{return missing(21);}');
        await request();
        writeFileSync(first, 'export function main():i32{return helper(21);}');
        await request(2, 1470000, 2);
        writeFileSync(second, 'export function helper(arg:i32):i32{return arg*2;}');
        await request(1, 42, 2);
        assert.equal(instantiate(readFileSync(output)).helper(3), 6);
        renameSync(output, `${output}.bak`);
        mkdirSync(output);
        writeFileSync(second, 'export function helper(arg:i32):i32{return arg*3;}');
        worker.stdin.write('\n');
        assert.equal(JSON.parse((await replies.next()).value).ok, false);
        rmSync(output, {recursive:true});
        renameSync(`${output}.bak`, output);
        await request(1, 63, 2);
        writeFileSync(second, 'function helper():i32{return 0;}');
        await request();
        writeFileSync(second, 'function invalid():i32{ return ; }');
        await request();
        writeFileSync(second, 'function other():i32{return 1;}');
        await request();
        writeFileSync(second, 'function extra():i32{return 5;} function helper(arg:i32):i32{return arg+extra();}');
        await request(1, 26, 2);
        writeFileSync(second, 'function helper(arg:i32):i32{return arg+extra();} function extra():i32{return 6;}');
        await request(1, 27, 2);
        writeFileSync(first, 'export function main():i32{return fn2edec56f()-fnn1ade11dc();}');
        writeFileSync(second, 'function fn2edec56f():i32{return 51;} function fnn1ade11dc():i32{return 9;}');
        await request(0, 42, 2);
        writeFileSync(second, 'function fn2edec56f():i32{return 13;} function fnn1ade11dc():i32{return 8;}');
        await request(1, 5, 1);
        writeFileSync(second, 'function fnn1ade11dc():i32{return 8;} function fn2edec56f():i32{return 13;}');
        await request(1, 5, 2);
        writeFileSync(second, 'function fnn1ade11dc():i32{return 8;} function fnn1ade11dc():i32{return 13;}');
        await request();
        assert.match(errors, /caller.ts:1:\d+: wrong argument count/);
        assert.match(errors, /callee.ts:1:\d+: expected identifier/);
        assert.match(errors, /caller.ts:1:\d+: unknown function/);
        const alias = `${dir}/alias.wasm`;
        linkSync(first, alias);
        build(files, 2, /output must differ/, [], alias);
        build([first, first], 2, /duplicate function/);
    } finally {
        worker.stdin.end();
        assert.equal((await closed)[0], 0, errors);
    }
}

try {
    const files = ['checksums/crc.ts', 'checksums/adler.ts', 'checksums/table.ts',
        file('memory', `export function write(address:i32,value:i32):i32{store8(address,value);return load8(address);}
            export function word(address:i32,value:i32):i32{store32(address,value);return load32(address);}`)];
    const serial = build(files, 1, null, ['--memory']);
    for (const jobs of [2, 3, 4, 64]) assert.deepEqual(build(files, jobs, null, ['--memory']), serial);
    const api = instantiate(serial);
    assert.equal(api.write(65535, -1), 255);
    assert.equal(api.word(1025, -12345), -12345);
    assert.throws(() => api.word(65533, 0), WebAssembly.RuntimeError);
    assert.throws(() => api.write(-1, 0), WebAssembly.RuntimeError);
    assert.throws(() => api.crc32(65535, 2, 0), WebAssembly.RuntimeError);
    const start = api.initTable();
    api.memory.grow(16);
    const pattern = Buffer.from(Array.from({length:4096}, (_, index) => Math.imul(index + 29, 2654435761) >>> 24));
    new Uint8Array(api.memory.buffer, start).set(pattern);
    for (let length = 0; length <= 513; length++) {
        const offset = length % 13;
        const seed = Math.imul(length, 978317) >>> 0;
        const expected = crc32(pattern.subarray(offset, offset + length), seed);
        assert.equal(api.crc32(start + offset, length, seed) >>> 0, expected);
        const split = length >> 1;
        const prefix = api.crc32(start + offset, split, seed);
        assert.equal(api.crc32(start + offset + split, length - split, prefix) >>> 0, expected);
    }
    for (const data of [Buffer.alloc(0), Buffer.from('123456789'), readFileSync('bolt.c'), Buffer.alloc(1048576, 255)]) {
        new Uint8Array(api.memory.buffer, start).set(data);
        assert.equal(api.crc32(start, data.length, 0) >>> 0, crc32(data));
        const compressed = deflateSync(data);
        assert.equal(api.adler32(start, data.length, 1) >>> 0, compressed.readUInt32BE(compressed.length - 4));
    }
    build([file('conflict', 'export function memory():i32{return 0;}')], 1, /reserved memory/, ['--memory']);
    const chain = Array.from({length:24}, (_, group) => file(`chain${group}`,
        Array.from({length:11}, (_, pos) => {
            const index = group * 11 + pos;
            return `export function fun${index}(arg:i32):i32{return ${index ? `fun${index-1}(arg)+1` : 'arg'};}`;
        }).join('\n'))).reverse();
    const reference = build(chain, 1);
    assert.equal(instantiate(reference).fun263(7), 270);
    for (const jobs of [2, 4, 8, 16]) assert.deepEqual(build(chain, jobs), reference);

    function skewedFailingUnits() {
        const small = file('diag_small', 'export function a():i32{return ;}');
        const mid = file('diag_mid',
            'function pad(x:i32):i32{return x;}\n' +
            Array.from({length: 180}, (_, index) =>
                `export function mid${index}(x:i32):i32{return pad(x)+${index};}`).join('\n') +
            '\nexport function midbad():i32{return ;}');
        const large = file('diag_large',
            'function pad(x:i32):i32{return x;}\n' +
            Array.from({length: 1100}, (_, index) =>
                `export function large${index}(x:i32):i32{return pad(x)+${index};}`).join('\n') +
            '\nexport function largebad():i32{return ;}');
        return [small, mid, large];
    }
    function assertManifestDiagOrder(stderr) {
        const lines = stderr.trim().split('\n').filter(Boolean);
        assert.equal(lines.length, 3, stderr);
        assert.match(lines[0], /diag_small\.ts:\d+:\d+: expected identifier/);
        assert.match(lines[1], /diag_mid\.ts:\d+:\d+: expected identifier/);
        assert.match(lines[2], /diag_large\.ts:\d+:\d+: expected identifier/);
    }
    async function stderrSince(getErrors, before, count, deadlineMs = 5000) {
        const start = Date.now();
        for (;;) {
            const slice = getErrors().slice(before);
            if (slice.trim().split('\n').filter(Boolean).length >= count) return slice;
            assert.ok(Date.now() - start < deadlineMs, `stderr timeout: ${getErrors().slice(before)}`);
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }
    const diagFiles = skewedFailingUnits();
    for (let round = 0; round < 24; round++) {
        for (const jobs of [1, 8]) {
            const result = spawnSync(compiler,
                ['--project', '-j', String(jobs), `${dir}/diag-${jobs}.wasm`, ...diagFiles],
                {encoding: 'utf8', timeout: 120000});
            assert.ifError(result.error);
            assert.equal(result.status, 1, result.stderr);
            assertManifestDiagOrder(result.stderr);
        }
    }

    function mixedMissingParseUnits() {
        const small = file('mix_small', 'export function a():i32{return ;}');
        const missing = `${dir}/mix_missing.ts`;
        try { unlinkSync(missing); } catch {}
        const large = file('mix_large',
            'function pad(x:i32):i32{return x;}\n' +
            Array.from({length: 1100}, (_, index) =>
                `export function large${index}(x:i32):i32{return pad(x)+${index};}`).join('\n') +
            '\nexport function largebad():i32{return ;}');
        return [small, missing, large];
    }
    function assertMixedMissingParseOrder(stderr) {
        const lines = stderr.trim().split('\n').filter(Boolean);
        assert.equal(lines.length, 3, stderr);
        assert.match(lines[0], /mix_small\.ts:\d+:\d+: expected identifier/);
        assert.match(lines[1], /mix_missing\.ts: No such file or directory/);
        assert.match(lines[2], /mix_large\.ts:\d+:\d+: expected identifier/);
    }
    const mixedFiles = mixedMissingParseUnits();
    for (let round = 0; round < 24; round++) {
        try { unlinkSync(mixedFiles[1]); } catch {}
        writeFileSync(mixedFiles[0], 'export function a():i32{return ;}');
        writeFileSync(mixedFiles[2],
            'function pad(x:i32):i32{return x;}\n' +
            Array.from({length: 1100}, (_, index) =>
                `export function large${index}(x:i32):i32{return pad(x)+${index};}`).join('\n') +
            '\nexport function largebad():i32{return ;}');
        for (const jobs of [1, 8]) {
            const result = spawnSync(compiler,
                ['--project', '-j', String(jobs), `${dir}/mix-${jobs}.wasm`, ...mixedFiles],
                {encoding: 'utf8', timeout: 120000});
            assert.ifError(result.error);
            assert.equal(result.status, 1, result.stderr);
            assertMixedMissingParseOrder(result.stderr);
        }
    }

    async function watchDiagRecovery() {
        const files = skewedFailingUnits();
        const destination = `${dir}/watch-diag.wasm`;
        const worker = spawn(compiler, ['--watch-project', '-j', '8', destination, ...files]);
        const closed = once(worker, 'close');
        const replies = createInterface({input: worker.stdout})[Symbol.asyncIterator]();
        let errors = '';
        worker.stderr.on('data', chunk => errors += chunk);
        try {
            for (let round = 0; round < 8; round++) {
                writeFileSync(files[0], 'export function a():i32{return ;}');
                writeFileSync(files[1],
                    'function pad(x:i32):i32{return x;}\n' +
                    Array.from({length: 180}, (_, index) =>
                        `export function mid${index}(x:i32):i32{return pad(x)+${index};}`).join('\n') +
                    '\nexport function midbad():i32{return ;}');
                writeFileSync(files[2],
                    'function pad(x:i32):i32{return x;}\n' +
                    Array.from({length: 1100}, (_, index) =>
                        `export function large${index}(x:i32):i32{return pad(x)+${index};}`).join('\n') +
                    '\nexport function largebad():i32{return ;}');
                const before = errors.length;
                worker.stdin.write('\n');
                const failed = await replies.next();
                assert(!failed.done, errors);
                assert.equal(JSON.parse(failed.value).ok, false);
                assertManifestDiagOrder(await stderrSince(() => errors, before, 3));
                writeFileSync(files[0], 'export function a():i32{return 1;}');
                writeFileSync(files[1], 'export function b():i32{return 2;}');
                writeFileSync(files[2], 'export function c():i32{return 3;}');
                worker.stdin.write('\n');
                const ok = await replies.next();
                assert(!ok.done, errors);
                const report = JSON.parse(ok.value);
                assert.equal(report.ok, true, errors);
                assert.equal(instantiate(readFileSync(destination)).a(), 1);
                assert.deepEqual(readFileSync(destination),
                    build(files, 1, null, [], `${dir}/watch-diag-clean.wasm`));
            }
        } finally {
            worker.stdin.end();
            assert.equal((await closed)[0], 0, errors);
        }
    }

    async function watchMixedMissingParseRecovery() {
        const files = mixedMissingParseUnits();
        const destination = `${dir}/watch-mix.wasm`;
        const worker = spawn(compiler, ['--watch-project', '-j', '8', destination, ...files]);
        const closed = once(worker, 'close');
        const replies = createInterface({input: worker.stdout})[Symbol.asyncIterator]();
        let errors = '';
        worker.stderr.on('data', chunk => errors += chunk);
        try {
            for (let round = 0; round < 8; round++) {
                writeFileSync(files[0], 'export function a():i32{return ;}');
                try { unlinkSync(files[1]); } catch {}
                writeFileSync(files[2],
                    'function pad(x:i32):i32{return x;}\n' +
                    Array.from({length: 1100}, (_, index) =>
                        `export function large${index}(x:i32):i32{return pad(x)+${index};}`).join('\n') +
                    '\nexport function largebad():i32{return ;}');
                const before = errors.length;
                worker.stdin.write('\n');
                const failed = await replies.next();
                assert(!failed.done, errors);
                assert.equal(JSON.parse(failed.value).ok, false);
                assertMixedMissingParseOrder(await stderrSince(() => errors, before, 3));
                writeFileSync(files[0], 'export function a():i32{return 1;}');
                writeFileSync(files[1], 'export function b():i32{return 2;}');
                writeFileSync(files[2], 'export function c():i32{return 3;}');
                worker.stdin.write('\n');
                const ok = await replies.next();
                assert(!ok.done, errors);
                const report = JSON.parse(ok.value);
                assert.equal(report.ok, true, errors);
                assert.equal(instantiate(readFileSync(destination)).a(), 1);
                assert.deepEqual(readFileSync(destination),
                    build(files, 1, null, [], `${dir}/watch-mix-clean.wasm`));
            }
        } finally {
            worker.stdin.end();
            assert.equal((await closed)[0], 0, errors);
        }
    }

    await edits();
    await watchDiagRecovery();
    await watchMixedMissingParseRecovery();
    console.log('PASS: deterministic parallel linking, cross-file edits, diagnostics, memory traps, CRC-32 and Adler-32');
} finally {
    rmSync(dir, {recursive:true, force:true});
}
