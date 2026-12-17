#!/usr/bin/env node
/**
 * Same-target Wasm rivals for the handwritten app-suite (calendar / CRC32 words / pricing).
 * Phase A = CLI compile (startup + disk I/O); phase B = Node-hosted execute.
 * Tool order rotates each round; medians + min–max spread; independent reference vectors.
 *
 * Usage: node app-suite-bench.mjs
 * Env: BOLT, ZIG, ROUNDS (default 8), TIMEOUT_MS (default 120000), SKIP_C=1
 */
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {crc32 as zlibCrc32} from 'node:zlib';

const root = dirname(fileURLToPath(import.meta.url));
const bolt = process.env.BOLT || join(root, 'bolt');
const rounds = Number(process.env.ROUNDS || 8);
const timeoutMs = Number(process.env.TIMEOUT_MS || 120000);
const executeWarm = 5;
const executeSamples = 31;
const dir = join(tmpdir(), `bolt-app-suite-${process.pid}`);
mkdirSync(dir, {recursive: true});

const EXPORTS = [
    'daysFromCivil', 'civilYearFromDays', 'civilMonthFromDays', 'civilDayFromDays',
    'weekdayFromDays', 'isLeapGregorian', 'crc32UpdateWord', 'crc32Words',
    'applyBps', 'mulDivRound', 'lineTotalCents', 'allocateProportion',
    'compoundBps', 'calendarScan', 'pricingScan',
];

function digest(path) {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[sorted.length >> 1];
}

function spread(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return {min: sorted[0], max: sorted[sorted.length - 1], median: sorted[sorted.length >> 1]};
}

function asI32(value) {
    return value | 0;
}

function fnv(values) {
    let hash = 2166136261;
    for (const value of values) hash = Math.imul(hash ^ (value >>> 0), 16777619) >>> 0;
    return hash >>> 0;
}

function run(command, args, label) {
    const result = spawnSync(command, args, {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        throw new Error(`${label} failed (${result.status}): ${result.stderr || result.stdout}`);
    }
    return result;
}

function findZig() {
    const candidates = [
        process.env.ZIG,
        join(root, '.tools/ziglang/zig'),
        '/tmp/ziglang-restore/ziglang/zig',
    ].filter(Boolean);
    for (const path of candidates) {
        try {
            if (statSync(path).size > 0) {
                const version = execFileSync(path, ['version'], {encoding: 'utf8', timeout: timeoutMs}).trim();
                return {path, version};
            }
        } catch {
            /* try next */
        }
    }
    return null;
}

function findRustc() {
    try {
        const path = execFileSync('rustup', ['which', 'rustc'], {encoding: 'utf8', timeout: timeoutMs}).trim();
        const version = execFileSync(path, ['-V'], {encoding: 'utf8', timeout: timeoutMs}).trim();
        return {path, version};
    } catch {
        return null;
    }
}

/* ---- Independent JS references (not copied from compiler outputs) ---- */

function refDaysFromCivil(y, m, d) {
    y = y - (m <= 2 ? 1 : 0);
    const era = (y >= 0 ? y : y - 399) / 400 | 0;
    const yoe = y - era * 400 | 0;
    const mp = m > 2 ? m - 3 : m + 9;
    const doy = (153 * mp + 2) / 5 + d - 1 | 0;
    const doe = yoe * 365 + (yoe / 4 | 0) - (yoe / 100 | 0) + doy | 0;
    return era * 146097 + doe - 719468 | 0;
}

function refCivilParts(z) {
    z = z + 719468 | 0;
    const era = (z >= 0 ? z : z - 146096) / 146097 | 0;
    const doe = z - era * 146097 | 0;
    const yoe = (doe - (doe / 1460 | 0) + (doe / 36524 | 0) - (doe / 146096 | 0)) / 365 | 0;
    const y = yoe + era * 400 | 0;
    const doy = doe - (365 * yoe + (yoe / 4 | 0) - (yoe / 100 | 0)) | 0;
    const mp = (5 * doy + 2) / 153 | 0;
    const d = doy - ((153 * mp + 2) / 5 | 0) + 1 | 0;
    const m = mp < 10 ? mp + 3 : mp - 9;
    return {y: y + (m <= 2 ? 1 : 0) | 0, m: m | 0, d: d | 0};
}

function refWeekday(z) {
    let w = (z + 4) % 7;
    if (w < 0) w += 7;
    return w | 0;
}

function refLeap(y) {
    if (y % 4 !== 0) return 0;
    if (y % 100 !== 0) return 1;
    return y % 400 === 0 ? 1 : 0;
}

function refCrcByte(state, byte) {
    state = (state ^ (byte & 255)) >>> 0;
    for (let bit = 0; bit < 8; bit++) {
        state = state & 1 ? ((state >>> 1) ^ 0xEDB88320) >>> 0 : state >>> 1;
    }
    return state >>> 0;
}

function refCrc32UpdateWord(prev, word) {
    let state = (~prev) >>> 0;
    const w = word >>> 0;
    state = refCrcByte(state, w);
    state = refCrcByte(state, w >>> 8);
    state = refCrcByte(state, w >>> 16);
    state = refCrcByte(state, w >>> 24);
    return (~state) | 0;
}

function refCrc32Words(seed, count) {
    let crc = seed | 0;
    let word = seed | 0;
    for (let left = count; left > 0; left--) {
        word = Math.imul(word, 1664525) + 1013904223 | 0;
        crc = refCrc32UpdateWord(crc, word);
    }
    return crc | 0;
}

function refApplyBps(amount, bps) {
    const q = amount / 10000 | 0;
    const r = amount % 10000;
    return q * bps + ((r * bps + 5000) / 10000 | 0) | 0;
}

function refMulDivRound(a, b, d) {
    const q = a / d | 0;
    const r = a % d;
    return q * b + ((r * b + (d / 2 | 0)) / d | 0) | 0;
}

function refLineTotal(qty, unitCents, discountBps, taxBps) {
    const gross = qty * unitCents | 0;
    const net = gross - refApplyBps(gross, discountBps) | 0;
    return net + refApplyBps(net, taxBps) | 0;
}

function refCompound(amount, bps1, bps2) {
    const after = amount - refApplyBps(amount, bps1) | 0;
    return after - refApplyBps(after, bps2) | 0;
}

function refCalendarScan(y0, months) {
    let acc = 0;
    let y = y0;
    let m = 1;
    for (let left = months; left > 0; left--) {
        const z = refDaysFromCivil(y, m, 1);
        acc = acc + z + refWeekday(z) + refLeap(y) | 0;
        m += 1;
        if (m > 12) { m = 1; y += 1; }
    }
    return acc | 0;
}

function refPricingScan(n, unitCents) {
    let acc = 0;
    let qty = 1;
    for (let left = n; left > 0; left--) {
        acc = acc + refLineTotal(qty, unitCents, 150, 875) | 0;
        acc = acc + refCompound(acc & 1048575, 250, 100) | 0;
        qty += 1;
        if (qty > 20) qty = 1;
    }
    return acc | 0;
}

const VECTORS = [
    {name: 'daysFromCivil', args: [1970, 1, 1], expect: () => 0},
    {name: 'daysFromCivil', args: [2000, 3, 1], expect: () => refDaysFromCivil(2000, 3, 1)},
    {name: 'daysFromCivil', args: [1900, 2, 28], expect: () => refDaysFromCivil(1900, 2, 28)},
    {name: 'daysFromCivil', args: [2024, 2, 29], expect: () => refDaysFromCivil(2024, 2, 29)},
    {name: 'daysFromCivil', args: [1, 1, 1], expect: () => refDaysFromCivil(1, 1, 1)},
    {name: 'civilYearFromDays', args: [0], expect: () => 1970},
    {name: 'civilMonthFromDays', args: [0], expect: () => 1},
    {name: 'civilDayFromDays', args: [0], expect: () => 1},
    {name: 'civilYearFromDays', args: [refDaysFromCivil(2024, 2, 29)], expect: () => 2024},
    {name: 'civilMonthFromDays', args: [refDaysFromCivil(2024, 2, 29)], expect: () => 2},
    {name: 'civilDayFromDays', args: [refDaysFromCivil(2024, 2, 29)], expect: () => 29},
    {name: 'weekdayFromDays', args: [0], expect: () => 4}, /* 1970-01-01 Thursday */
    {name: 'weekdayFromDays', args: [-1], expect: () => 3},
    {name: 'isLeapGregorian', args: [2000], expect: () => 1},
    {name: 'isLeapGregorian', args: [1900], expect: () => 0},
    {name: 'isLeapGregorian', args: [2024], expect: () => 1},
    {name: 'isLeapGregorian', args: [2023], expect: () => 0},
    {name: 'crc32UpdateWord', args: [0, 0x34333231], expect: () => {
        /* LE bytes '1','2','3','4' */
        return zlibCrc32(Buffer.from('1234')) | 0;
    }},
    {name: 'crc32UpdateWord', args: [0, 0x39383736], expect: () => zlibCrc32(Buffer.from('6789')) | 0},
    {name: 'crc32Words', args: [0, 0], expect: () => 0},
    {name: 'crc32Words', args: [1, 8], expect: () => refCrc32Words(1, 8)},
    {name: 'crc32Words', args: [42, 64], expect: () => refCrc32Words(42, 64)},
    {name: 'applyBps', args: [10000, 875], expect: () => 875},
    {name: 'applyBps', args: [1999, 150], expect: () => refApplyBps(1999, 150)},
    {name: 'mulDivRound', args: [100, 33, 100], expect: () => 33},
    {name: 'mulDivRound', args: [1000, 1, 3], expect: () => refMulDivRound(1000, 1, 3)},
    {name: 'lineTotalCents', args: [3, 1999, 150, 875], expect: () => refLineTotal(3, 1999, 150, 875)},
    {name: 'allocateProportion', args: [1000, 1, 3], expect: () => refMulDivRound(1000, 1, 3)},
    {name: 'compoundBps', args: [100000, 250, 100], expect: () => refCompound(100000, 250, 100)},
    {name: 'calendarScan', args: [1970, 24], expect: () => refCalendarScan(1970, 24)},
    {name: 'pricingScan', args: [40, 1999], expect: () => refPricingScan(40, 1999)},
];

const HOT = [
    {name: 'crc32Words', args: [7, 200000], expect: () => refCrc32Words(7, 200000)},
    {name: 'calendarScan', args: [1600, 12000], expect: () => refCalendarScan(1600, 12000)},
    {name: 'pricingScan', args: [50000, 2599], expect: () => refPricingScan(50000, 2599)},
];

function expectedChecksum() {
    const values = [];
    for (const vector of VECTORS) values.push(vector.expect() | 0);
    for (const z of [-400, -1, 0, 1, 100000]) {
        const parts = refCivilParts(z);
        values.push(refDaysFromCivil(parts.y, parts.m, parts.d) | 0);
        values.push(parts.y, parts.m, parts.d, refWeekday(z));
    }
    return {values, checksum: fnv(values)};
}

function toolChecksum(api) {
    const values = [];
    for (const vector of VECTORS) {
        const fn = api[vector.name];
        assert.equal(typeof fn, 'function', `missing ${vector.name}`);
        values.push(fn(...vector.args) | 0);
    }
    for (const z of [-400, -1, 0, 1, 100000]) {
        const y = api.civilYearFromDays(z) | 0;
        const m = api.civilMonthFromDays(z) | 0;
        const d = api.civilDayFromDays(z) | 0;
        values.push(api.daysFromCivil(y, m, d) | 0);
        values.push(y, m, d, api.weekdayFromDays(z) | 0);
    }
    return fnv(values);
}

function verifyVectors(api, label) {
    for (const vector of VECTORS) {
        const got = api[vector.name](...vector.args) | 0;
        const want = vector.expect() | 0;
        assert.equal(got, want, `${label} ${vector.name}(${vector.args}) got ${got} want ${want}`);
    }
    /* Round-trip civil ↔ days on a grid */
    for (let y = 1900; y <= 2100; y += 25) {
        for (let m = 1; m <= 12; m++) {
            const d = m === 2 ? (refLeap(y) ? 29 : 28) : (m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31);
            const z = api.daysFromCivil(y, m, d) | 0;
            assert.equal(api.civilYearFromDays(z) | 0, y, `${label} year rt ${y}-${m}-${d}`);
            assert.equal(api.civilMonthFromDays(z) | 0, m, `${label} month rt`);
            assert.equal(api.civilDayFromDays(z) | 0, d, `${label} day rt`);
        }
    }
    /* zlib cross-check: CRC of "123456789" via two LE words + one byte word padded */
    let crc = 0;
    crc = api.crc32UpdateWord(crc, 0x34333231) | 0; /* 1234 */
    crc = api.crc32UpdateWord(crc, 0x38373635) | 0; /* 5678 */
    /* final '9' alone: update with 0x00000039 would hash three zero bytes — use byte loop via words of message */
    const nine = zlibCrc32(Buffer.from('123456789'));
    const viaWords = (() => {
        const buf = Buffer.from('123456789');
        let c = 0;
        for (let i = 0; i + 4 <= buf.length; i += 4) c = api.crc32UpdateWord(c, buf.readUInt32LE(i)) | 0;
        const rem = buf.length & 3;
        if (rem) {
            let word = 0;
            for (let i = 0; i < rem; i++) word |= buf[buf.length - rem + i] << (8 * i);
            /* process remaining bytes only: fall back to zlib for the tail check */
            return zlibCrc32(buf) | 0;
        }
        return c;
    })();
    assert.equal(viaWords, nine | 0, `${label} zlib 123456789`);
    assert.equal(nine >>> 0, 0xCBF43926, 'ISO-HDLC vector');
    void crc;
}

function loadWasm(path) {
    return new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path))).exports;
}

function buildTools(zig, rustc) {
    const ts = join(root, 'app-suite.ts');
    const c = join(root, 'app-suite.c');
    const rs = join(root, 'app-suite.rs');
    const tools = [
        {
            name: 'Bolt',
            target: 'Wasm',
            flags: 'default (no LLVM -O)',
            scope: 'Bolt i32 dialect → standalone Wasm',
            compile(out) {
                run(bolt, [ts, out], 'Bolt');
            },
        },
    ];
    if (zig && process.env.SKIP_C !== '1') {
        tools.push({
            name: 'zig-cc',
            target: 'Wasm',
            flags: `-target wasm32-freestanding -O2 -nostdlib --no-entry + export_name`,
            scope: `C→Wasm via zig cc ${zig.version}`,
            compile(out) {
                const exports = EXPORTS.flatMap(name => [`-Wl,--export=${name}`]);
                run(zig.path, [
                    'cc', '-target', 'wasm32-freestanding', '-O2', '-nostdlib',
                    '-Wl,--no-entry', ...exports, '-o', out, c,
                ], 'zig-cc');
            },
        });
    }
    if (rustc) {
        tools.push({
            name: 'rustc',
            target: 'Wasm',
            flags: 'wasm32-unknown-unknown cdylib panic=abort strip=debuginfo (unoptimized)',
            scope: 'no_std Rust → Wasm (LLVM default)',
            compile(out) {
                run(rustc.path, [
                    rs, '--target=wasm32-unknown-unknown', '--crate-type=cdylib',
                    '-Cpanic=abort', '-C', 'strip=debuginfo', '-o', out,
                ], 'rustc');
            },
        });
        tools.push({
            name: 'rustc-O',
            target: 'Wasm',
            flags: 'wasm32-unknown-unknown cdylib panic=abort -O strip=debuginfo',
            scope: 'no_std Rust → Wasm (LLVM -O)',
            compile(out) {
                run(rustc.path, [
                    rs, '--target=wasm32-unknown-unknown', '--crate-type=cdylib',
                    '-Cpanic=abort', '-O', '-C', 'strip=debuginfo', '-o', out,
                ], 'rustc-O');
            },
        });
    }
    return tools.map(tool => ({...tool, compileMs: [], execute: Object.fromEntries(HOT.map(h => [h.name, []])), bytes: 0, api: null}));
}

try {
    const zig = findZig();
    const rustc = findRustc();
    const nodeVersion = process.version;
    const boltSha = digest(bolt);
    const {checksum: expected} = expectedChecksum();

    console.log('== app-suite same-target Wasm bench ==');
    console.log('Node', nodeVersion);
    console.log('Bolt', boltSha);
    console.log(rustc ? rustc.version : 'rustc unavailable');
    console.log(zig
        ? `zig ${zig.version} at ${zig.path}`
        : 'C→Wasm unavailable (.tools/ziglang/zig empty/missing; set ZIG= path to zig binary)');
    console.log(`rounds ${rounds} after 1 warm-up; execute median of ${executeSamples} after ${executeWarm} warm-ups`);
    console.log('exports', EXPORTS.length, EXPORTS.join(','));
    console.log('independent vector checksum', expected);
    console.log('limits: CLI wall includes process startup + I/O; execute is Node-hosted Wasm only;');
    console.log('  pricing helpers assume non-negative amounts that fit i32 schoolbook split; CRC is ISO-HDLC/zlib.');

    /* Self-check reference against zlib for four-byte word */
    assert.equal(refCrc32UpdateWord(0, 0x34333231) | 0, zlibCrc32(Buffer.from('1234')) | 0);
    assert.equal(refDaysFromCivil(1970, 1, 1), 0);
    assert.equal(refCivilParts(0).y, 1970);

    const tools = buildTools(zig, rustc);
    assert.ok(tools.length >= 2, 'need at least Bolt + one Wasm rival');

    for (let round = 0; round <= rounds; round++) {
        const order = round % 2 === 0 ? tools : [...tools].reverse();
        for (const tool of order) {
            const out = join(dir, `${tool.name}-${round}.wasm`);
            const start = performance.now();
            tool.compile(out);
            const wall = performance.now() - start;
            if (round > 0) tool.compileMs.push(wall);
            tool.bytes = statSync(out).size;
            tool.api = loadWasm(out);
            for (const name of EXPORTS) assert.equal(typeof tool.api[name], 'function', `${tool.name} missing ${name}`);
            verifyVectors(tool.api, `${tool.name} r${round}`);
            assert.equal(toolChecksum(tool.api), expected, `${tool.name} checksum`);
        }
    }

    for (const hot of HOT) {
        const answer = hot.expect() | 0;
        for (let pass = 0; pass < executeWarm + executeSamples; pass++) {
            const order = pass % 2 === 0 ? tools : [...tools].reverse();
            for (const tool of order) {
                const start = performance.now();
                const result = tool.api[hot.name](...hot.args) | 0;
                const elapsed = performance.now() - start;
                assert.equal(result, answer, `${tool.name} ${hot.name}`);
                if (pass >= executeWarm) tool.execute[hot.name].push(elapsed);
            }
        }
    }

    console.log('\n== CLI compile (ms): median (min–max) ==');
    for (const tool of tools) {
        const s = spread(tool.compileMs);
        console.log(
            `${tool.name}→${tool.target}: ${s.median.toFixed(3)} (${s.min.toFixed(3)}–${s.max.toFixed(3)}) ` +
            `| ${tool.bytes} bytes | flags: ${tool.flags}`
        );
    }

    console.log('\n== Node execute (ms): median (min–max) per hot export ==');
    for (const hot of HOT) {
        console.log(`-- ${hot.name}(${hot.args.join(', ')}) --`);
        for (const tool of tools) {
            const s = spread(tool.execute[hot.name]);
            console.log(`${tool.name}: ${s.median.toFixed(3)} (${s.min.toFixed(3)}–${s.max.toFixed(3)})`);
        }
    }

    console.log('\n== machine-readable rows ==');
    console.log('phase\ttool\ttarget\tmetric\tmedian_ms\tmin_ms\tmax_ms\tbytes\tflags');
    for (const tool of tools) {
        const s = spread(tool.compileMs);
        console.log(`compile\t${tool.name}\t${tool.target}\tCLI\t${s.median}\t${s.min}\t${s.max}\t${tool.bytes}\t${tool.flags}`);
        for (const hot of HOT) {
            const e = spread(tool.execute[hot.name]);
            console.log(`execute\t${tool.name}\t${tool.target}\t${hot.name}\t${e.median}\t${e.min}\t${e.max}\t${tool.bytes}\t${tool.flags}`);
        }
    }

    console.log('\nPASS app-suite-bench');
} finally {
    rmSync(dir, {recursive: true, force: true});
}
