// Formatter throughput: bolt --fmt vs Prettier and Biome (fresh process, stdin → stdout).
// Every tool's output must compile with Bolt to the same Wasm as the unformatted input.
// Caveat: Prettier and Biome parse full TypeScript and wrap lines; bolt --fmt covers only the
// Bolt dialect and never wraps. This measures the cost of formatting this dialect, nothing broader.
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir, platform, arch, cpus, loadavg} from 'node:os';
import {join} from 'node:path';

const startLoad = loadavg()[0].toFixed(1);
const bolt = process.env.BOLT ?? './bolt';
const bin = name => join('.tools/node_modules/.bin', name);
const dir = mkdtempSync(join(tmpdir(), 'bolt-fmt-bench-'));
const version = (cmd, args) => spawnSync(cmd, args).stdout.toString().trim().split('\n')[0];
const tools = [
    {name: 'bolt --fmt', cmd: bolt, args: () => ['--fmt', '-']},
    {name: `Prettier ${version(bin('prettier'), ['--version'])}`, cmd: bin('prettier'), args: () => ['--stdin-filepath', 'x.ts']},
    {name: `Biome ${version(bin('biome'), ['--version']).replace('Version: ', '')}`, cmd: bin('biome'),
        args: () => ['format', '--stdin-file-path=x.ts', '--files-max-size=100000000']},
];
const gen = count => 'type i32 = number;\n' + Array.from({length: count}, (_, i) =>
    `export function f${i}(a:i32,b:i32):i32{let x=(a*31+${i})^(b>>3);if(x<0){x=-x;}while(x>1000){x=x/2;}return x;}\n`).join('');
const corpora = [
    {name: 'app-suite.ts', source: readFileSync('app-suite.ts', 'latin1'), rounds: 11},
    {name: 'gen-1000', source: gen(1000), rounds: 7},
    {name: 'gen-30000', source: gen(30000), rounds: 3},
];
function wasm(source, tag) {
    const input = join(dir, `${tag}.ts`), output = join(dir, `${tag}.wasm`);
    writeFileSync(input, source, 'latin1');
    const result = spawnSync(bolt, [input, output]);
    return result.status === 0 ? readFileSync(output).toString('hex') : `error: ${result.stderr}`;
}
const rows = [];
try {
    for (const corpus of corpora) {
        const expected = wasm(corpus.source, 'ref');
        for (const tool of tools) {
            const times = [];
            let output = '';
            for (let round = 0; round < corpus.rounds; round++) {
                const start = performance.now();
                const result = spawnSync(tool.cmd, tool.args(), {input: corpus.source, maxBuffer: 1 << 30});
                times.push(performance.now() - start);
                if (result.status !== 0) throw new Error(`${tool.name} on ${corpus.name}: ${result.stderr}`);
                output = result.stdout.toString('latin1');
            }
            times.sort((a, b) => a - b);
            const median = times[times.length >> 1];
            const same = wasm(output, 'out') === expected;
            rows.push({corpus: corpus.name, bytes: corpus.source.length, tool: tool.name, median_ms: +median.toFixed(2),
                mb_per_s: +(corpus.source.length / 1e6 / (median / 1000)).toFixed(2), wasm_identical: same});
            console.error(`${corpus.name} ${tool.name}: ${median.toFixed(2)} ms, wasm identical: ${same}`);
        }
    }
} finally {
    rmSync(dir, {recursive: true, force: true});
}
const host = `${platform()} ${arch()} ${cpus()[0]?.model ?? ''}`.trim();
console.log(`# Formatter benchmark\n\nHost ${host}, node ${process.version}. Fresh process per run, stdin → stdout, median. Load average at start ${startLoad} on ${cpus().length} cores.\n` +
    'Output of every tool compiled with Bolt to the same Wasm as the input ("Wasm same").\n' +
    'Prettier and Biome handle full TypeScript and wrap lines; bolt --fmt handles only the Bolt dialect.\n\n' +
    '| Corpus | Bytes | Tool | Median ms | MB/s | Wasm same |\n|---|---:|---|---:|---:|---|\n' +
    rows.map(r => `| ${r.corpus} | ${r.bytes} | ${r.tool} | ${r.median_ms} | ${r.mb_per_s} | ${r.wasm_identical ? 'yes' : 'NO'} |`).join('\n'));
