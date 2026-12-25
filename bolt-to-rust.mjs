// Translate Bolt's i32 dialect to Rust with identical semantics, for same-program runtime
// comparisons against rustc. Wrapping arithmetic, Wasm shift masking, 0/1 comparisons,
// trapping division, and a 64 KiB bounds-checked linear memory (load8/load32/store8/store32).
// Usage: node bolt-to-rust.mjs out.rs file.ts...   (exports become benchmark entry points)
import {readFileSync, writeFileSync} from 'node:fs';

const PRECEDENCE = {'|': 1, '^': 2, '&': 3, '==': 4, '!=': 4, '===': 4, '!==': 4, '<': 5, '<=': 5, '>': 5, '>=': 5,
    '<<': 6, '>>': 6, '>>>': 6, '+': 7, '-': 7, '*': 8, '/': 8, '%': 8};
const PUNCTUATION = ['>>>', '===', '!==', '>>', '<<', '<=', '>=', '==', '!=', ...'{}()[];:,=+-*/%&|^<>!~'];

function tokenize(source, file) {
    const tokens = [];
    let pos = 0;
    while (pos < source.length) {
        const rest = source.slice(pos);
        let match;
        if ((match = /^(\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)/.exec(rest))) { pos += match[0].length; continue; }
        if ((match = /^[A-Za-z_$][\w$]*/.exec(rest))) tokens.push({kind: 'name', text: match[0]});
        else if ((match = /^\d+/.exec(rest))) tokens.push({kind: 'number', text: match[0]});
        else {
            const text = PUNCTUATION.find(p => rest.startsWith(p));
            if (!text) throw new Error(`${file}: unexpected character ${JSON.stringify(rest[0])}`);
            tokens.push({kind: 'punct', text});
            match = [text];
        }
        pos += match[0].length;
    }
    tokens.push({kind: 'end', text: ''});
    return tokens;
}

function translate(source, file) {
    const tokens = tokenize(source, file);
    let at = 0;
    const peek = () => tokens[at].text, next = () => tokens[at++].text;
    const expect = text => { if (next() !== text) throw new Error(`${file}: expected ${text} near token ${at}`); };
    const accept = text => peek() === text && (at++, true);

    function primary() {
        const token = tokens[at++];
        if (token.text === '(') { const value = expression(0); expect(')'); return value; }
        if (token.text === '-') return `${primary()}.wrapping_neg()`;
        if (token.text === '~') return `(!${primary()})`;
        if (token.text === '!') return `((${primary()} == 0) as i32)`;
        if (token.kind === 'number') return `(${token.text}u32 as i32)`;
        if (token.kind !== 'name') throw new Error(`${file}: unexpected ${token.text}`);
        if (!accept('(')) return `v_${token.text}`;
        const args = [];
        while (!accept(')')) { args.push(expression(0)); accept(','); }
        if (['load8', 'load32', 'store8', 'store32'].includes(token.text)) return `${token.text}(${args.join(', ')})`;
        return `f_${token.text}(${args.join(', ')})`;
    }

    function binary(op, a, b) {
        switch (op) {
            case '+': return `${a}.wrapping_add(${b})`;
            case '-': return `${a}.wrapping_sub(${b})`;
            case '*': return `${a}.wrapping_mul(${b})`;
            case '/': return `div(${a}, ${b})`;
            case '%': return `rem(${a}, ${b})`;
            case '<<': return `${a}.wrapping_shl(${b} as u32)`;
            case '>>': return `${a}.wrapping_shr(${b} as u32)`;
            case '>>>': return `((${a} as u32).wrapping_shr(${b} as u32) as i32)`;
            case '&': case '|': case '^': return `(${a} ${op} ${b})`;
            case '===': return `((${a} == ${b}) as i32)`;
            case '!==': return `((${a} != ${b}) as i32)`;
            default: return `((${a} ${op} ${b}) as i32)`;
        }
    }

    function expression(min) {
        let left = primary();
        for (;;) {
            const op = peek(), precedence = tokens[at].kind === 'punct' ? PRECEDENCE[op] : undefined;
            if (precedence === undefined || precedence < min) return left;
            at++;
            left = binary(op, left, expression(precedence + 1));
        }
    }

    function block(indent) {
        expect('{');
        const lines = [];
        while (!accept('}')) lines.push(...statement(indent));
        return lines;
    }

    function statement(indent) {
        const pad = '    '.repeat(indent);
        const word = peek();
        if (word === 'let' || word === 'const') {
            at++;
            const name = next();
            if (accept(':')) next();
            expect('=');
            const value = expression(0);
            expect(';');
            return [`${pad}let mut v_${name}: i32 = ${value};`];
        }
        if (word === 'if') {
            at++; expect('(');
            const condition = expression(0);
            expect(')');
            const lines = [`${pad}if ${condition} != 0 {`, ...block(indent + 1)];
            if (accept('else')) {
                if (peek() === 'if') lines.push(`${pad}} else {`, ...statement(indent + 1), `${pad}}`);
                else lines.push(`${pad}} else {`, ...block(indent + 1), `${pad}}`);
            } else lines.push(`${pad}}`);
            return lines;
        }
        if (word === 'while') {
            at++; expect('(');
            const condition = expression(0);
            expect(')');
            return [`${pad}while ${condition} != 0 {`, ...block(indent + 1), `${pad}}`];
        }
        if (word === 'break' || word === 'continue') { at++; expect(';'); return [`${pad}${word};`]; }
        if (word === 'return') { at++; const value = expression(0); expect(';'); return [`${pad}return ${value};`]; }
        if (word === '{') return [`${pad}{`, ...block(indent + 1), `${pad}}`];
        if (tokens[at].kind === 'name' && tokens[at + 1].text === '=') {
            at += 2;
            const value = expression(0);
            expect(';');
            return [`${pad}v_${word} = ${value};`];
        }
        const value = expression(0);
        expect(';');
        return [`${pad}${value};`];
    }

    const functions = [], exports = [];
    if (peek() === 'type') { while (next() !== ';'); }
    while (tokens[at].kind !== 'end') {
        const exported = accept('export');
        expect('function');
        const name = next();
        expect('(');
        const params = [];
        while (!accept(')')) { params.push(next()); expect(':'); next(); accept(','); }
        expect(':'); next();
        const body = block(1);
        if (exported) exports.push({name, params: params.length});
        functions.push(`fn f_${name}(${params.map(p => `mut v_${p}: i32`).join(', ')}) -> i32 {\n${body.join('\n')}\n    unreachable!()\n}`);
    }
    return {functions, exports};
}

const [out, ...files] = process.argv.slice(2);
if (!out || !files.length) { console.error('usage: node bolt-to-rust.mjs out.rs file.ts...'); process.exit(2); }
const translated = files.map(file => translate(readFileSync(file, 'utf8'), file));
const exports = translated.flatMap(t => t.exports);
writeFileSync(out, `// Generated by bolt-to-rust.mjs from ${files.join(', ')}. Do not edit.
#![allow(unused_mut, unused_variables, unused_assignments, unreachable_code, unused_parens, non_snake_case, dead_code, static_mut_refs, unused_imports)]
use std::convert::TryInto;
use std::hint::black_box;
use std::time::Instant;

static mut MEMORY: [u8; 65536] = [0; 65536];
#[inline(always)] fn load8(address: i32) -> i32 { unsafe { MEMORY[address as u32 as usize] as i32 } }
#[inline(always)] fn load32(address: i32) -> i32 {
    let a = address as u32 as usize;
    unsafe { i32::from_le_bytes(MEMORY[a..a + 4].try_into().unwrap()) }
}
#[inline(always)] fn store8(address: i32, value: i32) -> i32 { unsafe { MEMORY[address as u32 as usize] = value as u8; } 0 }
#[inline(always)] fn store32(address: i32, value: i32) -> i32 {
    let a = address as u32 as usize;
    unsafe { MEMORY[a..a + 4].copy_from_slice(&value.to_le_bytes()); }
    0
}
#[inline(always)] fn div(a: i32, b: i32) -> i32 { if b == 0 || (a == i32::MIN && b == -1) { panic!("trap") } a / b }
#[inline(always)] fn rem(a: i32, b: i32) -> i32 { if b == 0 { panic!("trap") } a.wrapping_rem(b) }

${translated.flatMap(t => t.functions).join('\n\n')}

fn measure(run: impl Fn() -> i32) {
    let expected = black_box(run());
    let mut samples = [0u128; 31];
    let mut batch = 1;
    let mut index = 0;
    while index < samples.len() {
        let start = Instant::now();
        for _ in 0..batch { assert_eq!(black_box(run()), expected); }
        let elapsed = start.elapsed().as_nanos();
        if elapsed < 100_000 && batch < 65536 { batch *= 2; index = 0; } else { samples[index] = elapsed; index += 1; }
    }
    samples.sort_unstable();
    println!("{{\\"result\\":{},\\"batch\\":{},\\"median_ns\\":{:.3}}}", expected, batch, samples[15] as f64 / batch as f64);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let n: Vec<i32> = args[2..].iter().map(|a| a.parse::<i64>().unwrap() as i32).collect();
    match args[1].as_str() {
${exports.map(e => `        "${e.name}" => { assert_eq!(n.len(), ${e.params}); measure(|| f_${e.name}(${Array.from({length: e.params}, (_, i) => `black_box(n[${i}])`).join(', ')})) }`).join('\n')}
        _ => panic!("unknown export"),
    }
}
`);
