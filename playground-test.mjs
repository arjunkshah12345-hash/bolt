// site/bolt.wasm (the playground's compiler) must agree with the native CLI: byte-identical
// modules for valid sources, the same diagnostic and position for invalid ones. Rebuild it
// with `sh playground/build.sh` after changing the compiler.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadBolt} from './site/compiler.js';
import {examples} from './site/examples.js';

const compile = await loadBolt(readFileSync('site/bolt.wasm'));
const dir = mkdtempSync(join(tmpdir(), 'bolt-playground-'));
const bolt = process.env.BOLT || './bolt';
const sources = ['example.ts', 'corpus/crypto-bench.ts',
    ...['corpus/crypto', 'corpus/hashes'].flatMap(d => readdirSync(d).filter(f => f.endsWith('.ts')).map(f => join(d, f)))];
const broken = [
    'export function f(a: i32): i32 { return a + ; }',
    'export function f(a: i32): i32 { return g(a); }',
    'export function f(a: i32): i32 { let a = 1; return a; }',
    'export function f(a: i32): i32 {\n  while (a) {\n    a = a - 1\n  }\n  return a;\n}',
    'function f(): i32 { return 1; }\nfunction f(): i32 { return 2; }',
    '',
    'export function f(a: i32): i32 { return 2147483648; }',
];
let modules = 0, diagnostics = 0;
const check = (name, text) => {
    const input = join(dir, 'in.ts'), output = join(dir, 'out.wasm');
    writeFileSync(input, text);
    const native = spawnSync(bolt, [input, output], {encoding: 'utf8'});
    const result = compile(text);
    if (native.status === 0) {
        assert.ok(result.ok, `${name}: wasm build failed: ${result.message}`);
        assert.deepEqual(Buffer.from(result.bytes), readFileSync(output), `${name}: modules differ`);
        modules++;
    } else {
        assert.ok(!result.ok, `${name}: wasm build accepted a source the CLI rejects`);
        assert.equal(`${input}:${result.line}:${result.column}: ${result.message}\n`, native.stderr, name);
        diagnostics++;
    }
};
for (const file of sources) check(file, readFileSync(file, 'utf8'));
for (const example of examples) check(example.name, example.source);
broken.forEach((text, i) => check(`broken ${i}`, text));
// Instances are discarded after an error, so a good compile right after a bad one still works.
assert.ok(compile('export function f(): i32 { return 1; }').ok);
console.log(`PASS: ${modules} modules byte-identical, ${diagnostics} diagnostics identical to the CLI`);
