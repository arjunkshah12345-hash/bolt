import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

const bolt = process.env.BOLT || './bolt';
const boltJobs = Number(process.env.BOLT_JOBS || 1);
const bunBin = process.env.BUN || 'bun';
const rust = execFileSync('rustup', ['which', 'rustc'], {encoding: 'utf8'}).trim();
const root = mkdtempSync(`${tmpdir()}/bolt-rivals-project-`);
const measuredRounds = Number(process.env.RIVALS_PROJECT_ROUNDS || 8);
const groups = Number(process.env.RIVALS_PROJECT_GROUPS || 8);
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');

function median(values) {
    const sorted = [...values].sort((left, right) => left - right);
    return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

function spread(values) {
    const sorted = [...values].sort((left, right) => left - right);
    return {min: sorted[0], max: sorted[sorted.length - 1]};
}

function asI32(value) {
    return Number(BigInt.asIntN(32, BigInt(value >>> 0)));
}

function fnv(values) {
    let hash = 2166136261;
    for (const value of values) hash = Math.imul(hash ^ (value >>> 0), 16777619) >>> 0;
    return hash >>> 0;
}

const cases = [[0, 0], [-1, 1], [-2147483648, 3], [2147483647, 17], [123456789, 32]];

function shiftFor(index) {
    return index % 31 + 1;
}

function saltFor(index) {
    return Math.imul(index + 1, 65537) >>> 0;
}

function mixGroup(group, value) {
    let state = value >>> 0;
    state = ((state << 7) | (state >>> 25)) >>> 0;
    return ((state + (group + 1)) ^ (state >>> 9)) >>> 0;
}

function reference(index, nextGroup, value, rounds) {
    const shift = shiftFor(index);
    const salt = BigInt(saltFor(index));
    let state = BigInt(value >>> 0);
    for (let step = 0; step < rounds; step++) {
        state = BigInt.asUintN(32, (state << BigInt(shift)) | (state >> BigInt(32 - shift)));
        state = BigInt.asUintN(32, (state + salt) ^ (state >> 11n));
        state = BigInt(mixGroup(nextGroup, Number(state)));
    }
    return asI32(Number(state));
}

function expectedChecksum(counts) {
    const values = [];
    let index = 0;
    for (let group = 0; group < counts.length; group++) {
        const next = (group + 1) % counts.length;
        for (let local = 0; local < counts[group]; local++, index++) {
            for (const args of cases) values.push(reference(index, next, ...args) | 0);
        }
    }
    return fnv(values);
}

function toolChecksum(api, count) {
    const values = [];
    for (let index = 0; index < count; index++) {
        const fn = api[`work${index}`];
        assert.equal(typeof fn, 'function', `missing work${index}`);
        for (const args of cases) values.push(fn(...args) | 0);
    }
    return fnv(values);
}

function exportCounts(layout, total) {
    if (layout === 'uniform') {
        const base = Math.floor(total / groups);
        const counts = Array.from({length: groups}, () => base);
        for (let index = 0; index < total - base * groups; index++) counts[index]++;
        return counts;
    }
    if (layout !== 'uneven') throw new Error(`unknown layout ${layout}`);
    const largeCount = Math.max(1, Math.min(groups - 1, Number(process.env.LARGE_COUNT || 4)));
    const largeShare = Math.min(0.9, Math.max(0.5, Number(process.env.LARGE_SHARE || 0.75)));
    const largeEach = Math.max(Math.floor(total / groups) + 1, Math.floor((total * largeShare) / largeCount));
    const remain = total - largeEach * largeCount;
    const smallFiles = groups - largeCount;
    const smallEach = Math.floor(remain / smallFiles);
    let leftover = remain - smallEach * smallFiles;
    const counts = Array.from({length: groups}, () => smallEach);
    const largeIdx = Array.from({length: largeCount}, (_, index) => groups - largeCount + index);
    for (const index of largeIdx) counts[index] = largeEach;
    const smallIdx = [...Array(groups).keys()].filter(index => !largeIdx.includes(index));
    for (let index = 0; leftover > 0; index++, leftover--) counts[smallIdx[index % smallIdx.length]]++;
    const sum = counts.reduce((left, right) => left + right, 0);
    if (sum !== total) counts[counts.length - 1] += total - sum;
    return counts;
}

function generate(layout, total) {
    const counts = exportCounts(layout, total);
    assert.equal(counts.reduce((left, right) => left + right, 0), total);
    const dir = `${root}/${layout}-${total}`;
    mkdirSync(dir, {recursive: true});
    const boltFiles = [];
    const bunFiles = [];
    const rustMods = [];
    let global = 0;
    const starts = [];

    for (let group = 0; group < groups; group++) {
        starts.push(global);
        const next = (group + 1) % groups;
        const boltLines = [
            `function mix${group}(value:i32):i32 {`,
            `    value = (value << 7) | (value >>> 25);`,
            `    return ((value + ${group + 1}) ^ (value >>> 9)) | 0;`,
            `}`,
        ];
        const bunLines = [
            `import { mix${next} } from "./g${next}.ts";`,
            `export function mix${group}(value: number): number {`,
            `    value = (value << 7) | (value >>> 25);`,
            `    return ((value + ${group + 1}) ^ (value >>> 9)) | 0;`,
            `}`,
        ];
        const rustLines = [
            `use crate::g${next}::mix${next};`,
            `#[inline(never)] pub(crate) fn mix${group}(value: u32) -> u32 {`,
            `    let value = value.rotate_left(7);`,
            `    value.wrapping_add(${group + 1}) ^ (value >> 9)`,
            `}`,
        ];

        for (let local = 0; local < counts[group]; local++, global++) {
            const shift = shiftFor(global);
            const salt = saltFor(global);
            boltLines.push(`export function work${global}(value:i32, rounds:i32):i32 {
    while (rounds > 0) {
        value = (value << ${shift}) | (value >>> ${32 - shift});
        value = ((value + ${salt}) ^ (value >>> 11)) | 0;
        value = mix${next}(value);
        rounds = rounds - 1;
    }
    return value;
}`);
            bunLines.push(`export function work${global}(value: number, rounds: number): number {
    while (rounds > 0) {
        value = (value << ${shift}) | (value >>> ${32 - shift});
        value = ((value + ${salt}) ^ (value >>> 11)) | 0;
        value = mix${next}(value);
        rounds = rounds - 1;
    }
    return value;
}`);
            rustLines.push(`#[no_mangle] pub extern "C" fn work${global}(mut value: u32, mut rounds: i32) -> u32 {
    while rounds > 0 {
        value = (value << ${shift}) | (value >> ${32 - shift});
        value = value.wrapping_add(${salt}) ^ (value >> 11);
        value = mix${next}(value);
        rounds -= 1;
    }
    value
}`);
        }

        const boltPath = `${dir}/bolt-g${group}.ts`;
        const bunPath = `${dir}/g${group}.ts`;
        const rustPath = `${dir}/g${group}.rs`;
        writeFileSync(boltPath, boltLines.join('\n'));
        writeFileSync(bunPath, bunLines.join('\n'));
        writeFileSync(rustPath, rustLines.join('\n'));
        boltFiles.push(boltPath);
        bunFiles.push(bunPath);
        rustMods.push(`mod g${group};`);
    }

    const entry = `${dir}/entry.ts`;
    writeFileSync(entry, counts.map((_, group) => {
        const names = [];
        for (let local = 0; local < counts[group]; local++) names.push(`work${starts[group] + local}`);
        return `export { ${names.join(', ')} } from "./g${group}.ts";`;
    }).join('\n'));

    const rustRoot = `${dir}/lib.rs`;
    writeFileSync(rustRoot, [
        '#![no_std]',
        '#[panic_handler] fn panic(_: &core::panic::PanicInfo) -> ! { core::arch::wasm32::unreachable() }',
        ...rustMods,
    ].join('\n'));

    const tsBytes = boltFiles.reduce((sum, path) => sum + readFileSync(path).length, 0);
    const bunBytes = bunFiles.reduce((sum, path) => sum + readFileSync(path).length, 0) + readFileSync(entry).length;
    const rsBytes = rustMods.reduce((sum, _, group) => sum + readFileSync(`${dir}/g${group}.rs`).length, 0) +
        readFileSync(rustRoot).length;

    return {dir, boltFiles, entry, rustRoot, counts, tsBytes, bunBytes, rsBytes};
}

async function loadArtifact(tool, path) {
    if (tool.kind === 'js') return import(`${pathToFileURL(path).href}?t=${Date.now()}`);
    return new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path))).exports;
}

function toolsFor(corpus) {
    return [
        {
            name: 'Bolt',
            artifact: 'Wasm',
            scope: `narrow i32 dialect → --project -j ${boltJobs} linked Wasm (shared namespace, no imports)`,
            opt: 'Bolt default (no LLVM -O)',
            command: bolt,
            args: ['--project', '-j', String(boltJobs), null, ...corpus.boltFiles],
            outfileAt: 3,
            kind: 'wasm',
        },
        {
            name: 'Bun',
            artifact: 'JS',
            scope: 'TS ESM ring imports → bun build bundle → JS (Node host, not Bun runtime)',
            opt: 'Bun transpile/bundle (not LLVM)',
            command: bunBin,
            args: ['build', corpus.entry, '--outfile', null],
            outfileAt: 3,
            kind: 'js',
        },
        {
            name: 'rustc',
            artifact: 'Wasm',
            scope: 'no_std multi-mod cdylib, unoptimized LLVM',
            opt: 'rustc default (no -O)',
            command: rust,
            args: [corpus.rustRoot, '--target=wasm32-unknown-unknown', '--crate-type=cdylib', '-Cpanic=abort', '-o', null],
            outfileAt: 5,
            kind: 'wasm',
        },
        {
            name: 'rustc-O',
            artifact: 'Wasm',
            scope: 'no_std multi-mod cdylib, -O LLVM',
            opt: 'rustc -O',
            command: rust,
            args: [corpus.rustRoot, '--target=wasm32-unknown-unknown', '--crate-type=cdylib', '-Cpanic=abort', '-O', '-o', null],
            outfileAt: 6,
            kind: 'wasm',
        },
    ].map(tool => ({...tool, compile: []}));
}

async function compare(layout, total) {
    const corpus = generate(layout, total);
    const expected = expectedChecksum(corpus.counts);
    const tools = toolsFor(corpus);
    console.log(`\n== multi-file rotate-mix / layout=${layout} / exports=${total} ==`);
    console.log(
        `${groups} work files + ring mix_{(g+1)%n}; counts [${corpus.counts.join(', ')}]; ` +
        `Bolt TS ${corpus.tsBytes} B, Bun TS ${corpus.bunBytes} B, Rust ${corpus.rsBytes} B; checksum ${expected >>> 0}`
    );
    console.log('phase = CLI fresh build wall (process startup + disk I/O); checksum verified each round; order rotates');
    console.log('outputs: Bolt→Wasm, Bun→JS, rustc→Wasm, rustc-O→Wasm (pipelines differ)');

    for (let round = 0; round <= measuredRounds; round++) {
        for (const tool of tools) {
            const path = `${corpus.dir}/${tool.name}-${round}.${tool.kind === 'js' ? 'mjs' : 'wasm'}`;
            const args = [...tool.args];
            args[tool.outfileAt] = path;
            const start = performance.now();
            execFileSync(tool.command, args, {stdio: ['ignore', 'ignore', 'inherit']});
            const elapsed = performance.now() - start;
            if (round) tool.compile.push(elapsed);
            tool.size = readFileSync(path).length;
            const api = await loadArtifact(tool, path);
            assert.equal(toolChecksum(api, total), expected, `${tool.name} checksum`);
        }
        tools.push(tools.shift());
    }

    const order = ['Bolt', 'Bun', 'rustc', 'rustc-O'];
    const ranked = [...tools].sort((left, right) => order.indexOf(left.name) - order.indexOf(right.name));
    for (const tool of ranked) {
        const {min, max} = spread(tool.compile);
        console.log(
            `${tool.name}→${tool.artifact}: compile median ${median(tool.compile).toFixed(3)} ms ` +
            `(spread ${min.toFixed(3)}–${max.toFixed(3)}), ${tool.size} ${tool.artifact} bytes ` +
            `[${tool.opt}; ${tool.scope}]`
        );
    }
    return ranked.map(tool => {
        const {min, max} = spread(tool.compile);
        return {
            layout,
            count: total,
            tool: tool.name,
            artifact: tool.artifact,
            compileMs: median(tool.compile),
            minMs: min,
            maxMs: max,
            bytes: tool.size,
            checksum: expected,
            counts: corpus.counts,
            tsBytes: corpus.tsBytes,
            bunBytes: corpus.bunBytes,
            rsBytes: corpus.rsBytes,
            opt: tool.opt,
            scope: tool.scope,
        };
    });
}

try {
    console.log(
        'Node', process.version,
        'Bun', execFileSync(bunBin, ['--version']).toString().trim(),
        execFileSync(rust, ['-V']).toString().trim(),
        'Bolt', digest(bolt),
        `BOLT_JOBS=${boltJobs}`
    );
    console.log(
        `measured compile rounds ${measuredRounds} after 1 warm-up; median + min–max spread; order rotates each round`
    );
    const configs = (process.env.RIVALS_PROJECT_CONFIGS || 'uniform:512,uneven:768')
        .split(',')
        .map(part => {
            const [layout, count] = part.trim().split(':');
            return {layout, count: Number(count)};
        });
    const rows = [];
    for (const {layout, count} of configs) {
        assert.ok(count > 256, `count ${count} must exceed prior single-file rivals max of 256`);
        rows.push(...await compare(layout, count));
    }
    console.log('\n== median table (CLI compile ms / spread / artifact bytes) ==');
    for (const row of rows) {
        console.log(
            `${row.layout}\t${row.count}\t${row.tool}→${row.artifact}\t` +
            `${row.compileMs.toFixed(3)}\t${row.minMs.toFixed(3)}-${row.maxMs.toFixed(3)}\t${row.bytes}`
        );
    }
    console.log('\n== JSON rows ==');
    console.log(JSON.stringify(rows, null, 2));
} finally {
    rmSync(root, {recursive: true, force: true});
}
