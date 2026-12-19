import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';

const dir = mkdtempSync(`${tmpdir()}/bolt-`);
const input = `${dir}/input.ts`;
const output = `${dir}/out.wasm`;
function compile(text, valid = true) {
    writeFileSync(input, text);
    const result = spawnSync(process.env.BOLT || './bolt', [input, output], {encoding:'utf8'});
    assert.equal(result.status, valid ? 0 : 1, result.stderr || text.slice(0, 100));
    if (!valid) return assert.match(result.stderr, /input.ts:\d+:\d+:/);
    return new WebAssembly.Instance(new WebAssembly.Module(readFileSync(output))).exports;
}

try {
    const collisions = compile(`export function collide(flag:i32):i32{
        let slot1020=10;let slot1169=20;let first=1;let second=2;let third=3;
        if(flag){let slot1338=30;let slot1644=40;slot1020=slot1169+slot1338+slot1644;}
        else{let slot1644=15;slot1169=slot1020+slot1644;}
        let slot1338=5;return slot1020+slot1169+slot1338;
    }`);
    assert.equal(collisions.collide(1), 115);
    assert.equal(collisions.collide(0), 40);
    for (const keyword of ['export', 'function', 'type', 'return', 'continue', 'while']) {
        const prefix = ['export', 'function', 'type'].includes(keyword) ? '' : 'function cut():i32{';
        for (let length = 1; length <= keyword.length; length++) compile(prefix + keyword.slice(0, length), false);
    }
    assert.equal(compile(' \t/*intro*/function\nf():i32{return 6 / 2;} //tail\nexport function g():i32{return f();}').g(), 3);
    for (const width of [4, 5, 6, 7, 10, 11, 12, 13, 128, 1020]) {
        const locals = Array.from({length:width}, (_, index) => `let item${index}=${index};`).join('');
        const prefix = `export function scope(flag:i32):i32{${locals}`;
        const scoped = compile(`${prefix}
            if(flag){let temp=42;item0=temp;}else{let temp=31;item0=temp;}
            let temp=item0;return temp+item${width-1};}`);
        assert.equal(scoped.scope(0), 30 + width);
        assert.equal(scoped.scope(1), 41 + width);
        compile(`${prefix}if(flag){let temp=0;}return temp;}`, false);
        compile(`${prefix}let item0=1;return item0;}`, false);
    }
    const demo = compile(readFileSync('example.ts', 'utf8'));
    assert.equal(demo.gcd(270, 192), 6);
    assert.equal(demo.fibonacci(20), 6765);
    const shifts = compile(Array.from({length:33}, (_, shift) => `
        export function rot${shift}(value:i32):i32{return ((value << ${shift}) | (value >>> ${32-shift})) | 0;}
        export function pair${shift}(left:i32,right:i32):i32{return (left << ${shift}) | (right >>> ${32-shift});}
    `).join('') + `
        export function trap(value:i32):i32{return (1 / value) | 0;}
        export function wide():i32{${Array.from({length:130}, (_, index) => `let slot${index}=${index};`).join('')}
            return (slot129 >>> 4) | (slot129 << 28);}
    `);
    assert.throws(() => shifts.trap(0), WebAssembly.RuntimeError);
    assert.equal(shifts.wide(), 0x10000008);
    for (let shift = 0; shift <= 32; shift++) {
        for (const value of [-2147483648,-1,0,7,123456789]) {
            assert.equal(shifts[`rot${shift}`](value), (value << shift) | (value >>> (32-shift)));
            assert.equal(shifts[`pair${shift}`](value, 77), (value << shift) | (77 >>> (32-shift)));
        }
    }
    const math = compile(`/* helper */ function mix(left:i32,right:i32):i32 { return left * 2654435761 + right; }
        export function hash(left:i32,right:i32):i32 { return mix(left,right) ^ left >>> 7; }
        export function abs(value:i32):i32 { if(value<0){return -value;}else{return value;} }
        export function div(value:i32):i32 { return value / 3; }
        export function edge():i32 { return 4294967295; }`);
    assert.equal(math.mix, undefined);
    assert.equal(math.edge(), -1);
    const operators = ['+', '-', '*', '/', '%', '<<', '>>', '>>>', '&', '|', '^', '<', '>', '<=', '>=', '==', '!=', '===', '!=='];
    const operations = compile(operators.map((operator, index) =>
        `export function op${index}(left:i32,right:i32):i32{return left ${operator} right;}`).join('\n'));
    operators.forEach((operator, index) => {
        const evaluate = operator === '*' ? Math.imul : Function('left', 'right', `return (left ${operator} right) | 0;`);
        const actual = operations[`op${index}`];
        for (const left of [-2147483648, -99, -1, 0, 1, 64, 2147483647]) {
            for (const right of [-33, -1, 0, 1, 31, 32, 63, 2147483647]) {
                if ((right === 0 && ['/','%'].includes(operator)) ||
                    (operator === '/' && left === -2147483648 && right === -1)) {
                    assert.throws(() => actual(left, right), WebAssembly.RuntimeError);
                } else assert.equal(actual(left, right), evaluate(left, right), `${left} ${operator} ${right}`);
            }
        }
    });
    let seed = 121;
    for (let index = 0; index < 10000; index++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
        assert.equal(math.hash(seed, index), (Math.imul(seed, 2654435761) + index) ^ (seed >>> 7));
        assert.equal(math.abs(seed), Math.abs(seed) | 0);
        assert.equal(math.div(seed), (seed / 3) | 0);
    }
    const many = Array.from({length:500}, (_, index) => `export function fun${index}():i32{return ${index};}`).join('\n');
    const vars = Array.from({length:150}, (_, index) => `let local${index} = fun${index}();`).join('\n');
    assert.equal(compile(`${many} export function check():i32{${vars}return local149 + fun499();}`).check(), 648);
    const prior = readFileSync(output);
    for (const statement of ['return unknown;', 'return 4294967296;', 'return test(1);', 'let num = 1;',
        'if(1){let num=1;}return num;', 'const num=1;num=2;return num;', 'return --1;', 'return 1',
        'return 1;return 2;', `return ${'('.repeat(300)}1${')'.repeat(300)};`]) {
        compile(`export function test():i32{${statement}}`, false);
    }
    for (const text of ['', '/*', many + '\0', many + many]) compile(text, false);
    assert.deepEqual(readFileSync(output), prior);
    const dense = Array.from({length:64}, (_, index) =>
        `export function dens${index}(value:i32):i32{let a=value+${index};let b=a*3;let c=b^a;let d=c|0;let e=d+a;let f=e^b;return helper${index}(f);}
         function helper${index}(value:i32):i32{return value ^ ${index};}`
    ).join('\n');
    const denseExports = compile(dense);
    for (let index = 0; index < 64; index++) {
        const a = (5 + index) | 0, b = Math.imul(a, 3) | 0, c = (b ^ a) | 0, e = (c + a) | 0, f = (e ^ b) | 0;
        assert.equal(denseExports[`dens${index}`](5), (f ^ index) | 0);
    }
    const nestedHash = compile(`export function nest(flag:i32):i32{
        ${Array.from({length:20}, (_, index) => `let keep${index}=${index};`).join('')}
        if(flag){${Array.from({length:20}, (_, index) => `let hide${index}=${100+index};`).join('')}
            return keep0+hide19+keep19;}
        ${Array.from({length:20}, (_, index) => `let post${index}=keep${index}+1;`).join('')}
        return post0+post19+keep19;}`);
    assert.equal(nestedHash.nest(1), 0 + 119 + 19);
    assert.equal(nestedHash.nest(0), 1 + 20 + 19);
    compile(`export function nest(flag:i32):i32{${Array.from({length:20}, (_, index) => `let keep${index}=${index};`).join('')}
        if(flag){let hide=1;}return hide+keep0;}`, false);
    const spaced = compile(`export function mix(value:i32):i32{
        return ((value\t*\t31)\n+\n/*x*/7) ^ (value >> 3) | 0;
    }
    export function unary(value:i32):i32{return !!-~value;}
    export function parens(value:i32):i32{return (((value)));}`);
    assert.equal(spaced.mix(5), ((5 * 31) + 7) ^ (5 >> 3));
    assert.equal(spaced.unary(0), 1);
    assert.equal(spaced.unary(3), 1);
    assert.equal(spaced.unary(1), 1);
    assert.equal(spaced.parens(-9), -9);
    compile('export function bad():i32{return @1;}', false);
    compile('export function bad():i32{return --1;}', false);
    const select = compile(`export function choose(flag:i32,value:i32):i32 {
        if(flag){value=value*3+flag;}else{value=(value>>>1)^flag;}
        return value;
    }
    export function parity(state:i32,count:i32):i32 {
        if((state&1)!=0){state=state*3+count;}else{state=(state>>>1)^count;}
        return state;
    }`);
    assert.equal(select.choose(1, 10), 31);
    assert.equal(select.choose(0, 10), 5);
    assert.equal(select.parity(18, 7), (18 >>> 1) ^ 7);
    assert.equal(select.parity(19, 7), 19 * 3 + 7);
    assert.ok(readFileSync(output).includes(Buffer.from([0x1b, 0x21])), 'pure if/else should emit select');
    const lazy = compile(`export function guarded(flag:i32):i32 {
        let result=9;
        if(flag){result=42/flag;}else{result=7;}
        return result;
    }
    export function miss(flag:i32):i32 {
        let left=1; let right=2;
        if(flag){left=3;}else{right=4;}
        return left+right;
    }
    export function multi(flag:i32):i32 {
        let value=0;
        if(flag){value=1;value=value+2;}else{value=3;}
        return value;
    }
    function helper(value:i32):i32{return value+1;}
    export function called(flag:i32):i32 {
        let value=0;
        if(flag){value=helper(4);}else{value=5;}
        return value;
    }`);
    assert.equal(lazy.guarded(0), 7);
    assert.equal(lazy.guarded(1), 42);
    assert.equal(lazy.miss(0), 5);
    assert.equal(lazy.miss(1), 5);
    assert.equal(lazy.multi(1), 3);
    assert.equal(lazy.called(1), 5);
    assert.ok(!readFileSync(output).includes(Buffer.from([0x1b, 0x21])), 'trapping/side-effect/near-miss arms stay branched');
    const leads = compile(`export function leads(flag:i32):i32 {
\tlet list=1;
\tconst count=2;
\tlet custom=3;
\twhile (flag > 0) {
\t\tif (flag == 1) { break; }
\t\tcustom = custom + list;
\t\tflag = flag - 1;
\t\tcontinue;
\t}
\treturn list + count + custom;
}
export function ret():i32{\r\nreturn 9;\r\n}`);
    assert.equal(leads.leads(0), 6);
    assert.equal(leads.leads(3), 8);
    assert.equal(leads.ret(), 9);
    compile('export function bad():i32{let list=1; const=2; return list;}', false);
    const climb = compile(`export function prec(a:i32,b:i32,c:i32):i32{
        return a|b^c&a+b*c-a/b+(a<<3|a>>>29)^b&c|0;
    }
    export function assoc(x:i32):i32{return x-1-2-3*4+5;}
    export function rotates(value:i32):i32{return ((value<<5)|(value>>>27))|0;}
    export function identities(value:i32):i32{return value+0-0*1/1&-1|0^0;}
    export function eqs(x:i32):i32{return x===x!==0;}
    export function depthOk():i32{return ${'('.repeat(200)}1${')'.repeat(200)};}`);
    assert.equal(climb.prec(3, 5, 7), (3|5^7&3+5*7-(((3/5)|0))+(3<<3|3>>>29)^5&7|0) | 0);
    assert.equal(climb.assoc(10), (((10-1)-2)-(3*4))+5);
    assert.equal(climb.rotates(0x12345678), ((0x12345678<<5)|(0x12345678>>>27))|0);
    assert.equal(climb.identities(42), 42);
    assert.equal(climb.eqs(9), 1);
    assert.equal(climb.depthOk(), 1);
    const priorClimb = readFileSync(output);
    compile(`export function deep():i32{return ${'('.repeat(300)}1${')'.repeat(300)};}`, false);
    for (const text of [
        'export function f(x:i32):i32{return x????1;}',
        'export function f(x:i32):i32{return x* *2;}',
        'export function f(x:i32):i32{return (x+1;}',
        'export function f(x:i32):i32{return x+;}',
        'export function f(x:i32):i32{return x===;}',
    ]) compile(text, false);
    assert.deepEqual(readFileSync(output), priorClimb);
    // TypeScript trailing commas (emitted by Prettier/Biome when wrapping) are accepted once.
    const trailing = compile(`export function f(
        a: i32,
        b: i32,
    ): i32 { return g(a, b,) + g(b, a,); }
    function g(x: i32, y: i32,): i32 { return x * 10 + y; }`);
    assert.equal(trailing.f(1, 2), 12 + 21);
    for (const text of [
        'export function f(,):i32{return 1;}',
        'export function f(a:i32,,):i32{return a;}',
        'export function f(a:i32):i32{return f(a,,);}',
        'export function f(a:i32):i32{return f(,);}',
    ]) compile(text, false);
    console.log('PASS: example, 30,000 arithmetic checks, large module, invalid input and output preservation');
} finally {
    rmSync(dir, {recursive:true, force:true});
}
