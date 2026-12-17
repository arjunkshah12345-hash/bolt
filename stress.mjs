import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';

const compiler = process.env.BOLT || './bolt';
const dir = mkdtempSync(`${tmpdir()}/bolt-stress-`);
const input = `${dir}/corpus.ts`;
const output = `${dir}/corpus.wasm`;
let seed = 0x2ad845f9;
function random() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
}

const operators = {
    '+': (left, right) => left + right,
    '-': (left, right) => left - right,
    '*': Math.imul,
    '^': (left, right) => left ^ right,
    '&': (left, right) => left & right,
    '|': (left, right) => left | right,
    '<<': (left, right) => left << right,
    '>>': (left, right) => left >> right,
    '>>>': (left, right) => left >>> right,
    '<': (left, right) => left < right,
    '>=': (left, right) => left >= right,
    '!=': (left, right) => left !== right,
};
const symbols = Object.keys(operators);
function expression(depth) {
    if (!depth || random() % 5 === 0) {
        if (random() % 2) return {text:'arg', evaluate:value => value};
        const literal = random();
        return {text:String(literal), evaluate:() => literal | 0};
    }
    const left = expression(depth-1), right = expression(depth-1);
    const symbol = symbols[random() % symbols.length];
    return {
        text:`(${left.text} ${symbol} ${right.text})`,
        evaluate:value => operators[symbol](left.evaluate(value), right.evaluate(value)) | 0,
    };
}

async function mutations() {
    const worker = spawn(compiler, ['--watch', input, output], {stdio:['pipe', 'pipe', 'ignore']});
    const closed = once(worker, 'close');
    const replies = createInterface({input:worker.stdout})[Symbol.asyncIterator]();
    const original = readFileSync('example.ts', 'utf8');
    let accepted = 0;
    try {
        for (let round = 0; round < 3000; round++) {
            const index = random() % original.length;
            const end = index + random() % 6;
            const replacement = String.fromCharCode(random() % 256);
            const text = original.slice(0, index) + replacement + original.slice(end);
            writeFileSync(input, text, 'latin1');
            worker.stdin.write('\n');
            const reply = await replies.next();
            assert(!reply.done, `crash on mutation ${round}`);
            if (JSON.parse(reply.value).ok) {
                assert(WebAssembly.validate(readFileSync(output)), `invalid Wasm on mutation ${round}`);
                accepted++;
            }
        }
    } finally {
        worker.stdin.end();
        const [status] = await closed;
        assert.equal(status, 0);
    }
    console.log(`PASS: 3000 mutations, ${accepted} valid Wasm modules, ${3000-accepted} diagnostics`);
}

try {
    const trees = Array.from({length:2000}, () => expression(6));
    writeFileSync(input, trees.map((tree, index) =>
        `export function expr${index}(arg:i32):i32{return ${tree.text};}`).join('\n'));
    execFileSync(compiler, [input, output]);
    const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(output))).exports;
    for (const [index, tree] of trees.entries()) {
        for (let iteration = 0; iteration < 50; iteration++) {
            const value = random() | 0;
            assert.equal(wasm[`expr${index}`](value), tree.evaluate(value), `${tree.text} at ${value}`);
        }
    }
    console.log('PASS: 100,000 generated expression checks');
    await mutations();
} finally {
    rmSync(dir, {recursive:true, force:true});
}
