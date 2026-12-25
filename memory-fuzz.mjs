// Random memory programs: Bolt JIT (--run module.wasm) vs V8 on the same Wasm.
// Usage: node memory-fuzz.mjs [rounds] [seed]. Exercises constant, overlapping and aliasing
// addresses, branches, loops, inlined leaves, real calls and division (the JIT's cached memory
// words; x6 is both a cache register and division scratch).
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
const dir = mkdtempSync(`${tmpdir()}/bolt-memfuzz-`);
const bolt = new URL('./bolt', import.meta.url).pathname, rounds = Number(process.argv[2] || 50);
let seed = Number(process.argv[3] || 1);
const rnd = n => { seed = (seed * 1103515245 + 12345) >>> 0; return (seed >>> 8) % n; };
const pick = a => a[rnd(a.length)];
const consts = [0, 4, 8, 12, 16, 20, 24, 28, 1, 2, 3, 6, 64, 65532];
// Loop counters in scope: indexed accesses c + (k +- j) * 4 exercise bounded-index addressing,
// with bases near the end of memory and some negative starts so traps and unproven loops show up.
const active = [];
const indexed = () => `${pick([0, 256, 1000, 65500, 65520, 65532])} + (${pick(active)} ${pick(['+', '-'])} ${rnd(12)}) * 4`;
function expr(vars, depth) {
    if (active.length && rnd(5) === 0) return `load32(${indexed()})`;
    const r = rnd(depth > 2 ? 4 : 11);
    if (r === 0) return String(rnd(2000) - 1000);
    if (r === 1 || r === 2) return pick(vars);
    if (r === 3) return `load32(${pick(consts.slice(0, 13))})`;
    if (r === 4) return `load8(${pick(consts)})`;
    if (r === 5) return `load32(p + ${pick([0, 4, 8, 1])})`;
    const op = pick(['+', '-', '^', '&', '|', '*', '<<', '>>', '>>>', '/', '%']);
    return `(${expr(vars, depth + 1)} ${op} ${expr(vars, depth + 1)})`;
}
function block(vars, depth, inLeaf, fns) {
    let out = '';
    const n = 1 + rnd(5);
    for (let i = 0; i < n; i++) {
        const r = rnd(inLeaf ? 5 : 10);
        const v = pick(vars);
        if (active.length && rnd(6) === 0) { out += `store32(${indexed()}, ${expr(vars, 0)});\n`; continue; }
        if (r === 0 || r === 1) out += `store32(${pick(consts.slice(0, 13))}, ${expr(vars, 0)});\n`;
        else if (r === 2) out += `store8(${pick(consts)}, ${expr(vars, 0)});\n`;
        else if (r === 3) out += `${v} = ${expr(vars, 0)};\n`;
        else if (r === 4) out += `store32(${pick(['p', 'p + 4', 'p + 1', 'p + 8'])}, ${expr(vars, 0)});\n`;
        else if (r === 5 && depth < 3) out += `if (${expr(vars, 1)} > ${rnd(100)}) {\n${block(vars, depth + 1, inLeaf, fns)}} else {\n${block(vars, depth + 1, inLeaf, fns)}}\n`;
        else if (r === 6 && depth < 2) {
            const start = pick(['0', '0', '0', String(rnd(5) - 2)]), step = pick([1, 1, 2]);
            active.push(`k${depth}`);
            const body = block(vars, depth + 1, inLeaf, fns);
            active.pop();
            out += `k${depth} = ${start};\nwhile (k${depth} < ${1 + rnd(4)}) {\n${body}k${depth} = k${depth} + ${step};\n}\n`;
        }
        else if (r === 7 && fns.leaf) out += `${v} = ${v} + leaf${fns.id}(${pick(consts.slice(0, 8))}, ${pick(consts.slice(0, 8))}, ${expr(vars, 1)});\n`;
        else if (r === 8 && fns.deep) out += `${v} = ${v} ^ deep${fns.id}(p, ${expr(vars, 1)});\n`;
        else out += `${v} = ${v} + load32(${pick(consts.slice(0, 8))});\n`;
    }
    return out;
}
let failures = 0, checks = 0, skipped = 0;
for (let round = 0; round < rounds; round++) {
    let src = '';
    const names = [];
    for (let f = 0; f < 4; f++) {
        const fns = { id: f, leaf: rnd(2), deep: rnd(2) };
        const lv = ['a', 'b', 'x'];
        src += `function leaf${f}(a: i32, b: i32, x: i32): i32 {\n` +
            `store32(a, load32(a) + load32(b) + x);\nstore32(b, load32(b) ^ load32(a));\nreturn load32(a) - load32(b);\n}\n`;
        src += `function deep${f}(p: i32, n: i32): i32 {\nlet s = 0;\nlet i = 0;\nwhile (i < (n & 3)) {\nstore32(${pick(consts.slice(0, 8))}, load32(${pick(consts.slice(0, 8))}) + i);\ns = s + load32(p);\ni = i + 1;\n}\nreturn s;\n}\n`;
        const vars = ['u', 'v', 'w', 'p'];
        src += `export function f${f}(p: i32, u: i32): i32 {\nlet v = ${expr(['u', 'p'], 1)};\nlet w = 0;\nlet k0 = 0;\nlet k1 = 0;\nlet k2 = 0;\n` +
            block(vars, 0, false, fns) +
            `return u ^ v * 3 ^ w * 5 ^ load32(0) ^ load32(4) * 7 ^ load32(8) * 11 ^ load32(12) * 13 ^ load32(16) ^ load32(20) ^ load32(24) ^ load32(28) * 17 ^ load32(64);\n}\n`;
        names.push(`f${f}`);
    }
    writeFileSync(`${dir}/mf.ts`, src);
    try { execFileSync(bolt, ['--project', '--memory', `${dir}/mf.wasm`, `${dir}/mf.ts`], { stdio: 'pipe' }); }
    catch (e) { skipped++; if (skipped < 3) console.log(String(e.stderr).slice(0, 300)); continue; }
    for (const name of names) for (const [p, u] of [[0, 7], [4, -3], [12, 99], [1, 123456]]) {
        let expected;
        try { expected = String(new WebAssembly.Instance(new WebAssembly.Module(readFileSync(`${dir}/mf.wasm`))).exports[name](p, u)); }
        catch (e) { expected = 'trap'; }
        let got;
        try { got = execFileSync(bolt, ['--run', `${dir}/mf.wasm`, name, String(p), String(u)], { stdio: 'pipe' }).toString().trim(); }
        catch (e) { got = /bounds|overflow|zero|unreachable/.test(String(e.stderr)) ? 'trap' : 'ERR ' + e.stderr; }
        checks++;
        if (got !== expected) {
            failures++;
            writeFileSync(`${dir}/fail${failures}.ts`, src);
            console.log(`round ${round} ${name}(${p},${u}): jit ${got} wasm ${expected} -> ${dir}/fail${failures}.ts`);
            if (failures > 5) process.exit(1);
        }
    }
}
console.log(`${failures ? 'FAIL' : 'PASS'}: ${checks} memory checks, ${failures} mismatches, ${skipped} modules skipped`);
process.exitCode = failures ? 1 : 0;
