// bolt --fmt: golden output, idempotence, compile-equivalence over every repo source and the
// fuzz corpus, whitespace-perturbation canonicality, CLI contract, and a throughput check.
import {spawnSync} from 'node:child_process';
import {chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const bolt = process.env.BOLT ?? './bolt';
const dir = mkdtempSync(join(tmpdir(), 'bolt-fmt-'));
const run = (args, input) => spawnSync(bolt, args, {input, maxBuffer: 1 << 30});
const fmt = source => {
    const result = run(['--fmt', '-'], source);
    return {status: result.status, out: result.stdout.toString('latin1'), err: result.stderr.toString()};
};

// Compile a source the way a user would: single file, else a --project --memory unit.
// Returns wasm bytes or the diagnostic message without its path:line:col prefix.
function compile(source, tag) {
    const input = join(dir, `${tag}.ts`), output = join(dir, `${tag}.wasm`);
    writeFileSync(input, source, 'latin1');
    let first = null;
    for (const args of [[input, output], ['--project', '--memory', output, input]]) {
        rmSync(output, {force: true});
        const result = run(args);
        if (result.status === 0) return {ok: true, wasm: readFileSync(output).toString('hex'), mode: args[0]};
        const message = result.stderr.toString().replace(/^[^\n]*?:\d+:\d+: /, '').trim();
        first ??= message;
    }
    return {ok: false, message: first};
}

let checks = 0;
try {
    // 1. Golden: messy input → canonical output.
    const messy = `type   i32=number;
// leading comment
export function  f( a:i32 ,b : i32 ) : i32{
  let x=a+-b*  (3-~a)  ;   // trailing
  if(x>=0){return x;}else{ if(!x){ x = 1;} else{


     x=x>>>1;
  }}
  while(x!=0){ x = x-1 ; if (x===5) {break;} }
  /* block */ return f2( x , - -a);
}
function f2(a: i32, b: i32): i32 { return a; }
`;
    const golden = `type i32 = number;

// leading comment
export function f(a: i32, b: i32): i32 {
    let x = a + -b * (3 - ~a); // trailing
    if (x >= 0) {
        return x;
    } else {
        if (!x) {
            x = 1;
        } else {
            x = x >>> 1;
        }
    }
    while (x != 0) {
        x = x - 1;
        if (x === 5) {
            break;
        }
    }
    /* block */ return f2(x, - -a);
}

function f2(a: i32, b: i32): i32 {
    return a;
}
`;
    const formatted = fmt(messy);
    assert.equal(formatted.status, 0, formatted.err);
    assert.equal(formatted.out, golden);
    assert.equal(fmt(golden).out, golden);
    const left = compile(messy, 'golden-a'), right = compile(golden, 'golden-b');
    assert.ok(left.ok, left.message);
    assert.equal(left.wasm, right.wasm);
    checks += 4;

    // 2. Every repo source + fuzz corpus: idempotent and compile-equivalent.
    const sources = [];
    const walk = (path, filter) => {
        if (!existsSync(path)) return;
        for (const name of readdirSync(path)) {
            const full = join(path, name);
            if (statSync(full).isDirectory()) walk(full, filter);
            else if (filter(name)) sources.push(full);
        }
    };
    for (const name of readdirSync('.')) if (name.endsWith('.ts')) sources.push(name);
    walk('checksums', name => name.endsWith('.ts'));
    walk('corpus', name => name.endsWith('.ts'));
    walk('fuzz', () => true);
    let compiled = 0, diagnosed = 0, rejected = 0;
    for (const [index, path] of sources.entries()) {
        if (path.endsWith('.dict') || path.endsWith('.sh') || path.endsWith('.c')) continue;
        const source = readFileSync(path);
        const once = fmt(source);
        if (once.status !== 0) {
            // Only lexically broken inputs may be refused, and the compiler must reject them too.
            assert.match(once.err, /unterminated comment|embedded NUL/, `${path}: ${once.err}`);
            assert.equal(compile(source.toString('latin1'), `r${index}`).ok, false, path);
            rejected++;
            continue;
        }
        assert.equal(fmt(Buffer.from(once.out, 'latin1')).out, once.out, `${path}: not idempotent`);
        const before = compile(source.toString('latin1'), `a${index}`);
        const after = compile(once.out, `b${index}`);
        assert.equal(after.ok, before.ok, `${path}: compile status changed`);
        if (before.ok) { assert.equal(after.wasm, before.wasm, `${path}: wasm changed`); compiled++; }
        else { assert.equal(after.message, before.message, `${path}: diagnostic changed`); diagnosed++; }
        checks += 2;
    }

    // 3. Canonical: inserting spaces/tabs at token boundaries never changes the output.
    let seed = 0x9e3779b9;
    const random = limit => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % limit; };
    const base = readFileSync('app-suite.ts', 'latin1');
    const canonical = fmt(base).out;
    const boundary = /(?<=[A-Za-z0-9_])(?=[^A-Za-z0-9_])|(?<=[^A-Za-z0-9_])(?=[A-Za-z0-9_])|(?<=[(){},;:])|(?=[(){},;:])/g;
    for (let round = 0; round < 40; round++) {
        // Perturb code only; comments are kept verbatim by design.
        const pieces = base.split(/(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/).map((segment, odd) => odd % 2 ? segment :
            segment.split(boundary).map(piece => random(3) ? piece : piece + [' ', '  ', '\t', ' \t '][random(4)]).join(''));
        assert.equal(fmt(pieces.join('')).out, canonical, `perturbation round ${round}`);
        checks++;
    }

    // 4. CLI contract.
    const file = join(dir, 'cli.ts');
    writeFileSync(file, messy);
    chmodSync(file, 0o640);
    let result = run(['--fmt', '--check', file]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.toString().trim(), file);
    assert.equal(readFileSync(file, 'utf8'), messy, '--check must not write');
    result = run(['--fmt', file]);
    assert.equal(result.status, 0, result.stderr.toString());
    assert.equal(readFileSync(file, 'utf8'), golden);
    assert.equal(statSync(file).mode & 0o777, 0o640, 'mode preserved');
    assert.equal(run(['--fmt', '--check', file]).status, 0);
    const mtime = statSync(file).mtimeMs;
    assert.equal(run(['--fmt', file]).status, 0);
    assert.equal(statSync(file).mtimeMs, mtime, 'unchanged file is not rewritten');
    const broken = join(dir, 'broken.ts');
    writeFileSync(broken, 'export function f(): i32 {\n    return 1; /* open\n');
    result = run(['--fmt', broken]);
    assert.equal(result.status, 2);
    assert.match(result.stderr.toString(), /broken\.ts:2:15: unterminated comment/);
    assert.equal(readFileSync(broken, 'utf8'), 'export function f(): i32 {\n    return 1; /* open\n');
    assert.equal(run(['--fmt', join(dir, 'missing.ts')]).status, 2);
    assert.equal(run(['--fmt']).status, 2);
    assert.equal(readdirSync(dir).filter(name => name.includes('.fmt.')).length, 0, 'no temp files left');
    checks += 12;

    // 5. Throughput: ~10 MB generated source.
    const big = 'type i32=number;\n' + Array.from({length: 60000}, (_, i) =>
        `export function f${i}(a:i32,b:i32):i32{let x=(a*31+${i})^(b>>3);if(x<0){x=-x;}return x;}\n`).join('');
    const bigPath = join(dir, 'big.ts');
    writeFileSync(bigPath, big);
    const times = [];
    for (let round = 0; round < 5; round++) {
        writeFileSync(bigPath, big);
        const start = performance.now();
        assert.equal(run(['--fmt', bigPath]).status, 0);
        times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const out = readFileSync(bigPath, 'latin1');
    assert.equal(compile(big, 'big-a').wasm, compile(out, 'big-b').wasm);
    checks++;
    console.log(`PASS: ${checks} formatter checks; ${compiled} sources compile to identical Wasm, ${diagnosed} keep identical diagnostics, ${rejected} lexically invalid refused; ${(big.length / 1e6).toFixed(1)} MB formatted in ${times[2].toFixed(1)} ms median (${(big.length / 1e6 / (times[2] / 1000)).toFixed(0)} MB/s)`);
} finally {
    rmSync(dir, {recursive: true, force: true});
}
