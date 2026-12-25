import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';

const bolt = process.env.BOLT || './bolt';
const dir = mkdtempSync(`${tmpdir()}/bolt-native-`);
const input = `${dir}/input.ts`;
const output = `${dir}/out.wasm`;
const operators = ['+', '-', '*', '/', '%', '<<', '>>', '>>>', '&', '|', '^', '<', '>', '<=', '>=', '==', '!=', '===', '!=='];
const widths = [1, 5, 9, 10, 11, 12, 16, 32, 129];
function spillCase(width) {
    const names = Array.from({length:width}, (_, index) => `arg${index}`);
    const params = names.map(name => `${name}:i32`).join(',');
    const groups = [];
    for (let offset = 0; offset < width; offset += 32)
        groups.push(names.slice(offset, offset + 32).reduceRight((rest, name) => `(${name} * 13 + (${rest} ^ 77))`, '19'));
    const folded = groups.join('+');
    const args = names.map((name, index) => index % 3 ? name : `mix(${name},arg0)`);
    return `function fold${width}(${params}):i32{return ${folded};}
        export function spill${width}(${params}):i32{
            let state=arg0;
            let rounds=7;
            while(rounds>0){
                state=(state+rounds)^fold${width}(${args.join(',')});
                arg0=state+arg0;
                rounds=rounds-1;
            }
            return state+${folded};
        }`;
}

function immediates() {
    const statements = [];
    for (const value of [0,1,7,31,32,33,4095,4096,65535,65536,2147483648,4294967295]) {
        for (const op of ['+', '-', '>>', '>>>', '<<', '<', '<=', '>', '>=', '==', '!='])
            statements.push(`state=(state*31)^(arg ${op} ${value});`);
    }
    return `export function immediates(arg:i32):i32{let state=arg;${statements.join('')}return state;}`;
}

function generated() {
    let seed = 17;
    function pick(limit) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed >>> 8) % limit;
    }
    const operations = ['+', '-', '*', '^', '>>', '>>>', '<<', '|', '&', '<', '>=', '!='];
    function tree(depth) {
        if (!depth) return ['state', 'arg', String(pick(4097)), String(seed)][pick(4)];
        const left = tree(depth - 1), right = tree(depth - 1);
        switch (pick(10)) {
            case 0: return `mix(${left},${right})`;
            case 1: return `second(${left})`;
            case 2: return `(${left}%(${right}|1))`;
            default: return `(${left} ${operations[pick(operations.length)]} ${right})`;
        }
    }
    return Array.from({length:12}, (_, index) => `export function generated${index}(arg:i32):i32 {
        let state=arg;
        ${Array.from({length:32}, () => `state=state*31+${tree(4)};`).join('\n')}
        return state;
    }`).join('\n');
}

function invoke(args, error) {
    const result = spawnSync(bolt, args, {encoding:'utf8', timeout:5000});
    assert.ifError(result.error);
    assert.equal(result.status, error ? 1 : 0, `${args.join(' ')}: ${result.signal || result.stderr}`);
    if (error) assert.match(result.stderr, error);
    return result.stdout;
}

try {
    writeFileSync(input, `
        ${widths.map(spillCase).join('\n')}
        ${immediates()}
        ${generated()}
        export function chain(value:i32):i32{return second(value)+third(value)+second(value+1);}
        function second(value:i32):i32{let saved=value+1;return third(saved);}
        function third(value:i32):i32{if(value<0){return 0;}return value*3;}
        export function leaves(value:i32):i32{return last(12,value+3)+last(value,zero())+last(0,value);}
        function last(left:i32,right:i32):i32{return right;}
        function zero():i32{return 0;}
        export function reduce(count:i32,state:i32):i32 {
            while(count>0){state=state+count;count=count-1;}
            return state^count;
        }
        export function invariant(count:i32,state:i32,term:i32):i32 {
            while(count>0){state=state-term;count=count-1;}
            return state^count;
        }
        export function notReduction(count:i32,state:i32):i32 {
            while(count>0){state=state+state;count=count-1;}
            return state;
        }
        export function wideReduction(value:i32):i32 {
            ${Array.from({length:16}, (_, index) => `let var${index}=${index};`).join('')}
            var14=value;
            while(var14>0){var15=var15-var14;var14=var14-1;}
            return var15;
        }
        export function choose(flag:i32,value:i32):i32 {
            if(flag){value=value*3+flag;}else{value=(value>>>1)^flag;}
            return value;
        }
        export function guarded(flag:i32):i32 {
            let result=9;
            if(flag){result=42/flag;}else{result=7;}
            return result;
        }
        export function chooseWide(flag:i32):i32 {
            ${Array.from({length:16}, (_, index) => `let var${index}=${index};`).join('')}
            if(flag){var15=var14;}else{var15=var15+5;}
            return var15;
        }
        export function limits(value:i32):i32 {
            let count=0;
            while(value<7){value=value+1;count=count+1;}
            while(value>=4){value=value-1;count=count+1;}
            while(value!=9){value=value+1;count=count+1;}
            while(value==9){value=value+1;count=count+1;}
            while(value<=count){value=value+1;}
            while(count>value){count=count-1;}
            return value^count;
        }
        export function nested(value:i32):i32 { return 42 + mix(value, mix(7, value)) - mix(value, 1); }
        function mix(left:i32,right:i32):i32 { return left * 2654435761 + right; }
        export function even(value:i32):i32 { if(value==0){return 1;} return odd(value-1); }
        function odd(value:i32):i32 { if(value==0){return 0;}else{return even(value-1);} }
        export function tailAdd(left:i32,right:i32):i32 { return addHelper(left,right); }
        function addHelper(left:i32,right:i32):i32 {
            if(left==left){return left+right;} return right;
        }
        export function tailTrap(value:i32):i32 { return divHelper(value,0); }
        function divHelper(left:i32,right:i32):i32 {
            if(right==right){return left/right;} return left;
        }
        export function tailOverflow():i32 { return divHelper(-2147483648,-1); }
        export function tailDeep(value:i32):i32 { return even(value); }
        export function tailMany(a:i32,b:i32,c:i32,d:i32):i32 { return mix4(a,b,c,d); }
        function mix4(a:i32,b:i32,c:i32,d:i32):i32 {
            if(a==a){return ((a*31+b)*31+c)*31+d;} return d;
        }
        export function condTail(value:i32):i32 {
            if(value!=0){return addHelper(value,10);}
            return value+1;
        }
        export function bothTail(value:i32):i32 {
            if(value!=0){return addHelper(value,10);}
            else{return mix4(value,2,3,4);}
        }
        export function afterTail(value:i32):i32 {
            if(value>5){return addHelper(value,9);}
            let keep=value+3;
            return keep;
        }
        export function loops(size:i32):i32 {
            let sum=0;
            while(size>0){
                let col=size;
                while(col>0){if(col&1){sum=sum+col;}else{sum=sum-size;} col=col-1;}
                size=size-1;
            }
            return sum;
        }
        export function unary(value:i32):i32 {return (~value ^ -value) + !value;}
        export function rotate(value:i32):i32 {return (value >>> 9) | (value << 23);}
        export function skip(value:i32):i32 {
            let sum=0;
            while(value>0){
                value=value-1;
                if(value>7){continue;}
                if(value<4){if(value==3){break;}}
                let inner=3;
                while(inner>0){inner=inner-1; if(inner==1){break;} sum=sum+value;}
            }
            return sum;
        }
        export function recurse():i32 {return recurse();}
        export function deepTrap():i32 {return 5 + op3(2147483648, -1);}
        export function wide():i32 {
            ${Array.from({length:1024}, (_, index) => `let var${index}=${index};`).join('')}
            return var1023 + mix(var1000,var999);
        }
        ${operators.map((op, index) => `export function op${index}(left:i32,right:i32):i32{return left ${op} right;}`).join('\n')}
        ${readFileSync('example.ts', 'utf8').replace('type i32 = number;', '')}
    `);
    invoke([input, output]);
    const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(output))).exports;
    assert.equal(wasm.skip(12), 22);
    function compare(name, ...args) {
        const expected = wasm[name](...args);
        assert.equal(invoke(['--run', input, name, ...args.map(String)]), `${expected}\n`, `${name}(${args})`);
    }
    function reject(error, name, ...args) {
        invoke(['--run', input, name, ...args.map(String)], error);
    }
    if (process.platform !== 'darwin' || process.arch !== 'arm64') {
        reject(/requires macOS ARM64/, 'wide');
    } else {
        compare('rotate', -123456789);
        for (const width of widths) {
            const args = Array.from({length:width}, (_, index) => Math.imul(index + 1, 0x9e3779b1));
            compare(`spill${width}`, ...args);
        }
        for (const value of [-2147483648,-1,0,1,4095,2147483647]) compare('immediates', value);
        compare('limits', -10);
        compare('chain', 9);
        compare('leaves', 91);
        for (const count of [-2147483648,-1,0,1,2,7,65535,65536,123456]) {
            compare('reduce', count, 2147483647);
            compare('wideReduction', count);
            compare('invariant', count, -2147483648, 123456789);
            compare('notReduction', count, 7);
        }
        const large = 2147483647n;
        assert.equal(Number(invoke(['--run', input, 'reduce', String(large), '0'])),
            Number(BigInt.asIntN(32, large * (large + 1n) / 2n)));
        for (const flag of [-1,0,1,7]) {
            compare('choose', flag, -1234567);
            compare('chooseWide', flag);
            compare('guarded', flag);
        }
        for (let index = 0; index < 12; index++) {
            for (const value of [-2147483648,0,123456789]) compare(`generated${index}`, value);
        }
        for (const [entry, count] of [['chain',3], ['leaves',1], ['even',2], ['fibonacci',1]]) {
            const stats = JSON.parse(invoke(['--bench-run', input, entry, '10']));
            assert.equal(stats.jit_functions, count, entry);
            assert.equal(stats.result, wasm[entry](10));
        }
        const report = JSON.parse(invoke(['--bench-run', input, 'loops', '43']));
        assert.equal(report.result, wasm.loops(43));
        assert(report.batch > 0 && report.median_ns > 0);
        assert(report.code_bytes > 0 && report.p95_ns >= report.median_ns);
        invoke(['--bench-run', input, 'op3', '1', '0'], /division by zero/);
        for (const index of operators.keys()) {
            for (const pair of [[-2147483648, 33], [2147483647, -7], [0, 1], [-1, -1]])
                compare(`op${index}`, ...pair);
        }
        compare('op4', -2147483648, -1);
        compare('op3', -2147483648, 1);
        compare('nested', 4294967295);
        compare('even', 401);
        compare('even', 402);
        for (const value of [0, 1, 2, 2048]) compare('even', value);
        for (const value of [0, 1, 2, 2048, 50000, 100000]) {
            assert.equal(Number(invoke(['--run', input, 'even', String(value)])), value & 1 ^ 1, `even(${value})`);
            assert.equal(Number(invoke(['--run', input, 'tailDeep', String(value)])), value & 1 ^ 1, `tailDeep(${value})`);
        }
        compare('tailAdd', 40, -7);
        compare('tailMany', 1, 2, 3, 4);
        compare('tailMany', -5, 9, 0, 11);
        for (const value of [-3, 0, 1, 7, 2048]) {
            compare('condTail', value);
            compare('bothTail', value);
            compare('afterTail', value);
        }
        reject(/division by zero/, 'tailTrap', 9);
        reject(/integer overflow/, 'tailOverflow');
        const deep = JSON.parse(invoke(['--bench-run', input, 'even', '50000']));
        assert.equal(deep.result, 1);
        assert.equal(deep.jit_functions, 2);
        compare('loops', 0);
        compare('loops', 43);
        compare('skip', 12);
        compare('unary', 0);
        compare('unary', -65);
        compare('wide');
        compare('gcd', 270, 192);
        compare('fibonacci', 20);
        reject(/division by zero/, 'op3', 9, 0);
        reject(/division by zero/, 'op4', 9, 0);
        reject(/integer overflow/, 'deepTrap');
        reject(/stack exhausted/, 'recurse');
        reject(/unknown export/, 'mix', 1, 2);
        reject(/wrong argument count/, 'nested');
        for (const bad of ['', ' 1', '1.5', '0xff', '42z', '-2147483649', '4294967296', '9'.repeat(40)])
            reject(/decimal i32/, 'nested', bad);
        // Differential edge coverage for constant-multiply strength reduction and shifted ALU folds.
        writeFileSync(input, `
            export function mulConst(value:i32):i32 {
                let state=value;
                state=state*0+state*1+state*2+state*3+state*4+state*5;
                state=state*7+state*8+state*9+state*15+state*16+state*17;
                state=state*31+state*32+state*33+state*48+state*127+state*128;
                state=state*255+state*256+(state*-1)+(state*-3);
                return state;
            }
            export function shiftAdd(value:i32,count:i32):i32 {
                return (value*31+(value>>>7))^count
                    + (value*3+count) + (value*5) + (value*7) + (value*9)
                    + (value*15) + (value*17) + (value*48) + ((value<<3)-value);
            }
            function step(value:i32):i32{return value*31+(value>>>7);}
            export function callsEdge(count:i32):i32 {
                let state=11;
                while(count>0){state=count^step(state);count=count-1;}
                return state;
            }
            export function andMask(value:i32):i32 {
                return (value&1)+(value&2)+(value&255)+(value&65535)+(value&4294967294)+(value&85);
            }
            export function shiftXor(value:i32,count:i32):i32 {
                return ((value>>>1)^count)+((value>>>11)^count)+((value<<3)&count)+((value>>2)|count);
            }
            export function branchesEdge(count:i32):i32 {
                let state=17;
                while(count>0){
                    if(state&1){state=state*3+count;}
                    else{state=(state>>>1)^count;}
                    if(state&2){state=state^(count>>>1);}
                    else{state=state+(count&255);}
                    count=count-1;
                }
                return state;
            }
        `);
        invoke([input, output]);
        const edgeWasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(output))).exports;
        function edgeCompare(name, ...args) {
            const expected = edgeWasm[name](...args);
            assert.equal(invoke(['--run', input, name, ...args.map(String)]), `${expected}\n`, `${name}(${args})`);
        }
        for (const value of [-2147483648,-123456789,-1,0,1,7,31,127,128,255,256,65535,2147483647]) {
            edgeCompare('mulConst', value);
            for (const count of [-7,-1,0,1,3,31,200000]) edgeCompare('shiftAdd', value, count);
        }
        for (const count of [0,1,2,7,31,200000]) edgeCompare('callsEdge', count);
        for (const value of [-2147483648,-123456789,-1,0,1,2,7,85,255,256,65535,2147483647]) {
            edgeCompare('andMask', value);
            for (const count of [-7,-1,0,1,3,11,31]) edgeCompare('shiftXor', value, count);
        }
        for (const count of [0,1,2,7,31,500000]) edgeCompare('branchesEdge', count);
        // Recursion shapes, register argument passing (w7..w17, with permutations), tail calls.
        const many = Array.from({length:13}, (_, index) => `p${index}`);
        writeFileSync(input, `
            export function fibAcc(n:i32):i32 { if(n<2){return n;}else{return fibAcc(n-1)+fibAcc(n-2);} }
            export function fact(n:i32):i32 { if(n<=1){return 1;} return n*fact(n-1); }
            export function xorAcc(n:i32,k:i32):i32 { if(n<=0){return k;} return (n*k)^xorAcc(n-1,k+3); }
            export function andAcc(n:i32):i32 { if(n<=0){return -1;} return (n|1)&andAcc(n-1); }
            export function orAcc(n:i32):i32 { if(n<=0){return 0;} return (1<<(n&31))|orAcc(n-1); }
            export function swapAcc(a:i32,b:i32,n:i32):i32 { if(n<=0){return a*7+b;} return a+swapAcc(b,a,n-1); }
            export function swapMem(${many.map(name => `${name}:i32`).join(',')}):i32 {
                if(p0<=0){return p11*3+p12;}
                return p12+swapMem(p0-1,${many.slice(1, 11).join(',')},p12,p11);
            }
            export function mixedAcc(n:i32):i32 {
                if(n<3){return n;}
                return mixedAcc(n-1)+mixedAcc(n-2)+mixedAcc(n-3);
            }
            export function divAcc(n:i32,d:i32):i32 { if(n<=0){return 100/d;} return n+divAcc(n-1,d); }
            function rotB(a:i32,b:i32,c:i32,n:i32):i32 { if(n<=0){return a*100+b*10+c;} return n+rotA(c,a,b,n-1); }
            export function rotA(a:i32,b:i32,c:i32,n:i32):i32 { if(n<=0){return a*100+b*10+c;} return n*2+rotB(b,c,a,n-1); }
            function tailB(a:i32,b:i32,c:i32,n:i32):i32 { if(n<=0){return a*100+b*10+c;} return tailA(c,a,b,n-1); }
            export function tailA(a:i32,b:i32,c:i32,n:i32):i32 { if(n<=0){return a*100+b*10+c;} return tailB(b,c,a,n-1); }
            function manyB(${many.map(name => `${name}:i32`).join(',')}):i32 {
                if(p0<=0){return p1-p2*3+p11*5+p12*7;}
                return manyA(p0-1,${many.slice(2).join(',')},p1);
            }
            export function manyA(${many.map(name => `${name}:i32`).join(',')}):i32 {
                if(p0<=0){return p1*7+p10-p12;}
                return p12^manyB(p0-1,p12,${many.slice(1, 12).join(',')});
            }
            export function fibLoop(n:i32):i32 { if(n<2){return n;} return fibLoop(n-1)+fibLoop(n-2); }
            export function mulTree(n:i32,k:i32):i32 { if(n<=1){return k|1;} return mulTree(n-1,k+1)*mulTree(n-2,k^5); }
            export function xorTree(n:i32,k:i32):i32 { if(n<=0){return k;} return (xorTree(n-1,k*3)+n)^xorTree(n-2,k-7); }
            export function andTree(n:i32):i32 { if(n<=0){return -1-n;} return (andTree(n-1)|n)&andTree(n-3); }
            export function orTree(n:i32):i32 { if(n<=0){return 0;} return orTree(n-2)|(1<<(n&31))|orTree(n-1); }
            export function swapTree(a:i32,b:i32,n:i32):i32 { if(n<=0){return a-b;} return swapTree(b,a,n-2)+swapTree(b,a-1,n-1); }
            export function localTree(n:i32):i32 {
                let t=0;
                let u=n*2;
                if(n<3){ t=t+u; return t+1; }
                while(t<n){ t=t+2; }
                if(t>u){ return t; }
                return u+localTree(n-2)+localTree(t-1-n+n-2);
            }
            export function divTree(n:i32,d:i32):i32 { if(n<=0){return 1;} return 100/d+divTree(n-1,d)+divTree(n-2,d-1); }
            function leafHelp(v:i32):i32 { return v*3+1; }
            function other(n:i32):i32 { return n+5; }
            export function tailTree(n:i32):i32 {
                if(n<=0){return other(n);}
                if(n==7){return other(n*2);}
                return leafHelp(tailTree(n-1))+tailTree(n-2);
            }
            export function runTree(n:i32):i32 { if(n<0){return 0;} return runTree(-1)+runTree(n+1); }
            export function runaway(n:i32):i32 { return n+runaway(n+1); }
            export function runawayPair(n:i32):i32 { if(n<0){return 0;} return runawayPair(-1)+runawayPair(n+1); }
            export function farBranches(n:i32):i32 {
                let s=n;
                if(n<5){s=s+1;}else{
                    ${Array.from({length:400}, (_, index) => `s=(s*${index + 3})^(s>>>${index % 31 + 1});`).join('')}
                }
                if(s){s=s+7;}
                while(n>0){
                    ${Array.from({length:400}, (_, index) => `s=s+(n^${index});`).join('')}
                    n=n-1;
                }
                return s;
            }
        `);
        invoke([input, output]);
        const accWasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(output))).exports;
        function accCompare(name, ...args) {
            const expected = accWasm[name](...args);
            assert.equal(invoke(['--run', input, name, ...args.map(String)]), `${expected}\n`, `${name}(${args})`);
        }
        for (const n of [-5,0,1,2,3,10,24]) accCompare('fibAcc', n);
        for (const n of [-1,0,1,5,12,13,40]) accCompare('fact', n);
        for (const n of [-1,0,1,9,500]) accCompare('xorAcc', n, 0x9e3779b1 | 0);
        for (const n of [0,1,8,300]) { accCompare('andAcc', n); accCompare('orAcc', n); }
        for (const n of [0,1,2,7,500]) accCompare('swapAcc', 3, -11, n);
        for (const n of [0,1,2,9,40]) accCompare('swapMem', n, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, -11, 12);
        for (const n of [0,3,5,18]) accCompare('mixedAcc', n);
        for (const n of [-5,0,1,2,3,10,24]) accCompare('fibLoop', n);
        for (const n of [-1,0,1,2,5,17]) { accCompare('mulTree', n, 3); accCompare('xorTree', n, 0x2545f491); accCompare('andTree', n); accCompare('orTree', n); }
        for (const n of [-1,0,1,2,5,16]) { accCompare('swapTree', 9, -4, n); accCompare('localTree', n); accCompare('tailTree', n); }
        accCompare('divTree', 6, 9);
        reject(/division by zero/, 'divTree', 12, 3);
        reject(/stack exhausted/, 'runTree', 0);
        for (const n of [0,1,2,3,10,301]) { accCompare('rotA', 1, 2, 3, n); accCompare('tailA', 1, 2, 3, n); }
        for (const n of [0,1,2,12,13,40]) accCompare('manyA', n, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, -11, 12);
        accCompare('divAcc', 50, 7);
        reject(/division by zero/, 'divAcc', 50, 0);
        for (const n of [-3,0,4,5,9]) accCompare('farBranches', n);
        reject(/stack exhausted/, 'runaway', 0);
        // Linear memory (`--project --memory` modules run through `--run module.wasm`).
        const memoryInput = `${dir}/memory.ts`, memoryWasm = `${dir}/memory.wasm`;
        writeFileSync(memoryInput, `
            function bump(p:i32,v:i32):i32 { store32(p, load32(p)+v); return load32(p); }
            function twice(p:i32):i32 { store8(p, bump(p, 3)); return bump(p, 5)+load8(p+1); }
            export function at32(p:i32):i32 { return load32(p); }
            export function at8(p:i32):i32 { return load8(p); }
            export function put32(p:i32,v:i32):i32 { store32(p, v); return load32(p) ^ load8(p+1); }
            export function put8(p:i32,v:i32):i32 { store8(p, v); return load8(p); }
            export function leafy(p:i32,n:i32):i32 {
                let s=0;
                while(n>0){ s=s+twice(p+(n&7))+bump(1000, n); n=n-1; }
                return s^load32(1000);
            }
            export function unaligned(n:i32):i32 {
                let i=0;
                while(i<n){ store32(i*3+1, i*2654435761); i=i+1; }
                let h=0;
                i=0;
                while(i<n*3){ h=(h^load32(i))*16777619+load8(i); i=i+1; }
                return h;
            }
            function churn(p:i32,n:i32):i32 { let i=0; while(i<n){ store32(p, load32(p)+5); i=i+1; } return n; }
            export function cachedCall(u:i32):i32 { store32(8, u); let a=load32(8); let r=churn(8, 3); return load32(8)*3+a+r; }
            export function cachedOverlap(u:i32):i32 { store32(8, u); store8(9, 127); let a=load32(8); store32(6, u); return a^load32(8)*7; }
            export function cachedAlias(p:i32,u:i32):i32 { store32(8, u); store32(p, 5); return load32(8); }
            export function cachedJoin(u:i32):i32 { store32(20, 1); if (u>0) { store32(20, u); } else { u=load32(20)+u; } return load32(20)+u; }
            function peek(p:i32):i32 { let i=0; let s=0; while(i<1){ s=load32(p); i=i+1; } return s; }
            export function dirtyByte(u:i32):i32 { store32(32, u); return load8(33) + load8(32)*3; }
            export function dirtyUnaligned(u:i32):i32 { store32(36, u); store32(40, u ^ 99); return load32(38); }
            export function dirtyAlias(p:i32,u:i32):i32 { store32(44, u); return load32(p) + load8(p+1); }
            export function dirtyCall(u:i32):i32 { store32(48, u); return peek(48) + 1; }
            function setter(u:i32):i32 { store32(52, u); store32(56, u*3); return 0; }
            export function dirtyReturn(u:i32):i32 { let r=setter(u); let q=peek(52); return q + peek(56)*7 + r; }
            export function dirtyStoreByte(u:i32):i32 { store32(60, u); store8(61, 7); return load32(60); }
            export function dirtyNearByte(u:i32):i32 { store32(76, u); let v=u+load32(100); store8(73, 9); return v ^ load32(72) ^ load32(76)*7; }
            export function dirtyLoop(n:i32):i32 {
                store32(64, 1); store32(68, 2);
                let i=0;
                while(i<n){ store32(64, load32(64)+load32(68)); store32(68, load32(64)^i); i=i+1; }
                return peek(64)*31 + peek(68);
            }
            export function dirtyEvict(u:i32):i32 {
                let i=0;
                while(i<40){ store32(128+i*0, u+i); i=i+1; }
                store32(200,u); store32(204,u+1); store32(208,u+2); store32(212,u+3); store32(216,u+4); store32(220,u+5);
                store32(224,u+6); store32(228,u+7); store32(232,u+8); store32(236,u+9); store32(240,u+10); store32(244,u+11);
                store32(248,u+12); store32(252,u+13); store32(256,u+14); store32(260,u+15); store32(264,u+16); store32(268,u+17);
                store32(272,u+18); store32(276,u+19);
                let s=0;
                i=200;
                while(i<280){ s=s*3+peek(i); i=i+4; }
                return s;
            }
            export function forwardLocal(p:i32, u:i32):i32 {
                store32(20, p * 0);
                p = load32(20);
                store32(p + 1, u);
                let k = 0;
                while (k < 3) { store32(p + 1, k); k = k + 2; }
                return load32(0) ^ load32(4) * 7 ^ p;
            }
            export function cachedLoop(n:i32):i32 {
                store32(16, 0);
                let i=0;
                while(i<n){ if ((i&1)>0) { store32(16, load32(16)*3+i); } i=i+1; }
                return load32(16);
            }
            export function scaledStacked(x:i32):i32 { return 256 + (x - 3) * 4; }
            export function scaledTrailing(x:i32):i32 { return (x + 7) * 8 + 4000; }
            export function scaledNegative(x:i32):i32 { return (x - 600) * 4 + 100; }
            export function scaledZero(x:i32):i32 { return ((x - 100) << 4) + 1600; }
            export function scaledWide(x:i32):i32 { return 16 + (x - 1000) * 2; }
            export function scaledLoad(i:i32):i32 { return load32(256 + (i - 3) * 4) ^ load32((i + 2) * 4 + 8); }
            export function boundedFill(n:i32):i32 {
                let i = 0;
                while (i < 64) { store32(256 + i * 4, i * n + 1); i = i + 1; }
                let s = 0;
                i = 0;
                while (i < 64) { s = s * 3 + load32(256 + i * 4) + load32(i * 4 + 252); i = i + 1; }
                return s;
            }
            export function boundedCarry(n:i32):i32 {
                let i = 0;
                while (i < 16) { store32(256 + i * 4, n + i); i = i + 1; }
                while (i < 40) { store32(i * 4 + 256, load32(256 + (i - 16) * 4) + load32(256 + (i - 1) * 4) * 3); i = i + 2; if ((i & 1) > 0) { i = i + 1; } }
                return load32(256 + 38 * 4) ^ load32(256 + 39 * 4) ^ i;
            }
            export function boundedEnd(n:i32):i32 { let i = 0; let s = 0; while (i < n + 16384) { s = s + load32(i * 4); i = i + 1; } return s; }
            export function boundedOver(n:i32):i32 { let i = 0; while (i < 16400) { store32(i * 4, i); i = i + 1; } return n; }
            export function unboundedAfter(n:i32):i32 {
                let i = 0; let s = 0;
                while (i < 8) { s = s + load32(256 + i * 4); i = i + 1; }
                i = n + i;
                while (i < 64) { s = s * 3 + load32(256 + i * 4); i = i + 1; }
                return s;
            }
            export function unboundedRotate(n:i32):i32 {
                let i = 0; let s = 0;
                i = (n << 3) | (n >>> 29);
                while (i < 64) { s = s * 3 + load32(256 + i * 4); i = i + 1; }
                return s;
            }
            export function unboundedStart(n:i32):i32 { let i = n; let s = 0; while (i < 64) { s = s + load32(256 + i * 4); i = i + 1; } return s; }
            export function unboundedJoin(n:i32):i32 {
                let i = 0; let s = 0;
                if (n > 0) { i = 5; } else { i = n; }
                while (i < 64) { s = s * 5 + load32(256 + i * 4); store32(256 + i * 4, s); i = i + 1; }
                return s;
            }
            export function unboundedNested(n:i32):i32 {
                let i = 0; let s = 0;
                while (i < 60) { let j = 0; while (j < 3) { i = i + n; j = j + 1; } s = s + load32(256 + i * 4); i = i + 1; }
                return s;
            }
            export function unboundedDown(n:i32):i32 {
                let i = 0; let s = 0; let k = 0;
                while (i < 60) { s = s + load32(256 + i * 4); i = i + 2; if (k < 5) { i = i - n; } k = k + 1; }
                return s;
            }
            export function cacheDiv(n:i32, d:i32):i32 {
                store32(32, n); store32(36, 7); store32(40, 1); store32(44, 3); store32(48, 5); store32(52, 0);
                store32(56, 11); store32(60, 13); store32(64, 17); store32(68, 19);
                let i = 0;
                while (i < 20) {
                    store32(32, load32(32) + load32(36));
                    store32(36, load32(36) ^ load32(40));
                    store32(40, load32(40) + load32(44) + i);
                    store32(44, load32(44) * 3 + load32(56));
                    store32(56, load32(56) ^ load32(60));
                    store32(60, load32(60) + load32(64));
                    store32(64, load32(64) ^ load32(68));
                    store32(68, load32(68) + load32(32));
                    store32(48, load32(48) + load32(32) / d);
                    store32(52, load32(52) + load32(48) % (d | 1));
                    let v = load32(36);
                    if (i > 5) { v = load32(60); }
                    store32(72, v + load32(64));
                    i = i + 1;
                }
                return load32(32) ^ load32(36) ^ load32(40) ^ load32(44) ^ load32(48) ^ load32(52) ^ load32(56) ^ load32(60) ^ load32(64) ^ load32(68) ^ load32(72);
            }
            function fib(n:i32):i32 { if (n < 2) { return n; } return fib(n - 1) + fib(n - 2); }
            export function cacheCall(n:i32):i32 {
                store32(32, n); store32(36, 7); store32(40, 1); store32(44, 3); store32(48, 5);
                store32(56, 11); store32(60, 13); store32(64, 17); store32(68, 19);
                let i = 0;
                while (i < 12) {
                    store32(32, load32(32) + load32(36));
                    store32(36, load32(36) ^ load32(40));
                    store32(40, load32(40) + load32(44) + i);
                    store32(44, load32(44) * 3 + load32(56));
                    store32(56, load32(56) ^ load32(60));
                    store32(60, load32(60) + load32(64));
                    store32(64, load32(64) ^ load32(68));
                    store32(68, load32(68) + fib(i & 7) + load32(48));
                    store32(48, load32(48) + load32(32));
                    i = i + 1;
                }
                return load32(32) ^ load32(36) ^ load32(40) ^ load32(44) ^ load32(48) ^ load32(56) ^ load32(60) ^ load32(64) ^ load32(68);
            }
            export function notFold(x:i32, y:i32):i32 { return ((~x & y) * 3) ^ ((y | ~x) * 5) ^ ((~y ^ x) * 7) ^ (~x & ~y) ^ (x & ~x); }
            export function shiftFold(x:i32, y:i32):i32 {
                return ((y + (x << 3)) * 3) ^ (((x << 5) + y) * 5) ^ ((y - (x >>> 7)) * 7) ^ (((x >> 9) - y) * 11) ^
                    (y & (x >>> 31)) ^ ((x << 1) | y) ^ (y ^ (x >> 31)) ^ (x + (x << 13)) ^ (x ^ (x >>> 0)) ^ (y + (x << 32)) ^ (y - (x >> 33));
            }
            export function shiftLocal(x:i32, y:i32):i32 { const t = x << 4; return (y + t) ^ (t - y) ^ t; }
            export function shiftWord(m:i32, s:i32):i32 { store8(s, 3); store32(m + 12, 77); return load32(m + load8(s) * 4); }
            export function loadLocal(p:i32, n:i32):i32 {
                store32(p, p + 8); store32(p + 4, n); store32(p + 8, n * 3); store8(p + 12, 200);
                let x = p; let s = 0; let i = 0;
                while (i < 3) { x = load32(x); s = s * 7 + x; let b = load8(p + 12); s = s + b; x = p + (i & 1) * 4; i = i + 1; }
                let y = load32(p + 4); y = y + load32(p + 8); return s ^ y;
            }
            export function reassocChain(p:i32, x:i32, y:i32):i32 {
                store32(p, x ^ 1515870810); store32(p + 4, y * 7); store32(64, x - y);
                const b = ((y << 7) | (y >>> 25)) ^ (x * 9);
                const s = x * 3 + b + load32(p) + load32(p + 4) + (x >>> 3) + load32(64) + b * 5;
                const e = (x & 255) ^ b ^ load32(p) ^ ((b << 3) | (b >>> 29)) ^ load32(p + 4) ^ y;
                const o = (x | 7) | (b & y) | load32(p) | (b >>> 9);
                const n = (x | ~1) & (b | 1) & load32(p + 4) & ((b >>> 1) | 3);
                return s ^ (e * 3) ^ (o * 5) ^ (n * 7);
            }
            export function reassocLoop(p:i32, x:i32):i32 {
                store32(64, x); store32(68, x * 3);
                let s = x; let t = 1; let i = 0;
                while (i < 12) {
                    store32(p + i * 4, s ^ i);
                    s = ((s << 5) | (s >>> 27)) + (t ^ load32(64)) + load32(p + i * 4) + i + load32(68);
                    t = (t ^ s) + load32(p) + ((t << 9) | (t >>> 23));
                    store32(68, load32(68) + t);
                    i = i + 1;
                }
                return s ^ t ^ load32(68);
            }
            function zero(a:i32):i32 { store32(a, load32(a) + 1); return 0; }
            export function constAgain(n:i32):i32 {
                store32(48, 0);
                let r = 5; let s = 0; let i = 0;
                while (i < 6) {
                    r = zero(48); s = s + r; r = zero(48);
                    if ((i & 1) > 0) { r = 7; }
                    s = s * 3 + r; r = 0; s = s + r; r = n; r = 0; s = s ^ r;
                    i = i + 1;
                }
                return s + r + load32(48);
            }
            export function notLocal(x:i32, y:i32):i32 { let n = ~x; const m = n & y; return m + n * 3 + (n | y); }
            export function rotlVar(x:i32, r:i32):i32 { return (x << r) | (x >>> (32 - r)); }
            export function rotrVar(x:i32, r:i32):i32 { return (x >>> r) | (x << (32 - r)); }
            export function rotLive(x:i32, r:i32):i32 { const y = x + r; return ((y << r) | (y >>> (32 - r))) + y * 3 + r; }
            export function rotLoop(x:i32, n:i32):i32 { let i = 0; let s = x; while (i < n) { s = ((s << i) | (s >>> (32 - i))) + i; i = i + 1; } return s; }
            export function bigLoops(n:i32):i32 {
                let i=0; let s=0;
                while (i < 1000) { s = s + i*n; i = i + 1; }
                while (i <= 4095) { s = s ^ i; i = i + 1; }
                while (i < 4100) { s = s + 1; i = i + 1; }
                let j=n;
                while (j > 300) { j = j - 7; s = s + j; }
                return s;
            }
        `);
        invoke(['--project', '--memory', memoryWasm, memoryInput]);
        const memoryExports = () => new WebAssembly.Instance(new WebAssembly.Module(readFileSync(memoryWasm))).exports;
        function memoryCompare(name, ...args) {
            assert.equal(invoke(['--run', memoryWasm, name, ...args.map(String)]), `${memoryExports()[name](...args)}\n`, `${name}(${args})`);
        }
        function memoryReject(name, ...args) {
            assert.throws(() => memoryExports()[name](...args), WebAssembly.RuntimeError, `${name}(${args}) traps in Wasm`);
            invoke(['--run', memoryWasm, name, ...args.map(String)], /memory access out of bounds/);
        }
        for (const p of [0, 1, 4093, 65532]) { memoryCompare('at32', p); memoryCompare('put32', p, -123456789); }
        for (const p of [65533, 65535, 65536, -1, -4, 2147483647]) { memoryReject('at32', p); memoryReject('put32', p, 1); }
        for (const p of [0, 65535]) { memoryCompare('at8', p); memoryCompare('put8', p, 0x1ff); }
        for (const p of [65536, -1, -2147483648]) { memoryReject('at8', p); memoryReject('put8', p, 1); }
        for (const n of [0, 1, 9, 300]) memoryCompare('leafy', 64, n);
        for (const n of [0, 1, 5, 1000]) memoryCompare('unaligned', n);
        // Constant-address words cached in registers must die at calls, overlapping or
        // aliasing stores, and labels.
        for (const u of [0, 10, -7, 0x12345678]) {
            memoryCompare('cachedCall', u);
            memoryCompare('cachedOverlap', u);
            memoryCompare('cachedJoin', u);
            for (const p of [4, 5, 8, 9, 11, 12]) memoryCompare('cachedAlias', p, u);
        }
        for (const n of [0, 1, 2, 7]) memoryCompare('cachedLoop', n);
        // A local set from a cached word keeps its own register: reading it must not drop the copy.
        for (const p of [4, 0, -7]) for (const u of [-3, 99]) memoryCompare('forwardLocal', p, u);
        // (x +- c) * 2^s + d folds to (x << s) + (d +- c*2^s) only because i32 wraps: check the
        // edges, and addresses that are in bounds only after wrapping.
        for (const x of [0, 3, 600, 1000, -1, 2147483647, -2147483648, 0x40000000, 0x1fffffff])
            for (const name of ['scaledStacked', 'scaledTrailing', 'scaledNegative', 'scaledZero', 'scaledWide']) memoryCompare(name, x);
        for (const i of [3, 100, 16000, 1073741827, -1073741821, 2147483647]) memoryCompare('scaledLoad', i);
        for (const i of [-100, 16384, 0x20000000]) memoryReject('scaledLoad', i);
        for (const n of [0, 1, 300, 301, 5000, -3]) memoryCompare('bigLoops', n);
        // Inside `while (i < C)` with i proven in [0, 2^20), c + i*4 addresses i + c/4 scaled by
        // the access; without the proof (any start, nested or decrementing writes) it must not.
        for (const n of [0, 1, -1, 0x12345678]) { memoryCompare('boundedFill', n); memoryCompare('boundedCarry', n); }
        for (const n of [-16384, -1, 0]) memoryCompare('boundedEnd', n);
        memoryReject('boundedEnd', 1);
        memoryReject('boundedOver', 0);
        for (const n of [0, 63, 64, -64, -1, -60]) memoryCompare('unboundedStart', n);
        for (const n of [-65, -2147483647]) memoryReject('unboundedStart', n);
        for (const n of [1, 0, -64, -10]) memoryCompare('unboundedJoin', n);
        for (const n of [0, -72, -10]) memoryCompare('unboundedAfter', n);
        memoryReject('unboundedAfter', -100);
        for (const n of [0, -8, 7]) memoryCompare('unboundedRotate', n);
        memoryReject('unboundedRotate', -13);
        memoryReject('unboundedJoin', -100);
        for (const n of [0, 1, 2]) memoryCompare('unboundedNested', n);
        memoryReject('unboundedNested', -20);
        for (const n of [0, 1, 3, 10]) memoryCompare('unboundedDown', n);
        memoryReject('unboundedDown', 200);
        // x6 (division and select scratch) and x30 (link register) hold cached words in loops.
        for (const n of [0, 1, -5, 0x7fffffff]) {
            for (const d of [1, 3, -7, 1000]) memoryCompare('cacheDiv', n, d);
            memoryCompare('cacheCall', n);
        }
        assert.throws(() => memoryExports().cacheDiv(5, 0), WebAssembly.RuntimeError);
        invoke(['--run', memoryWasm, 'cacheDiv', '5', '0'], /division by zero/);
        // and/orr/eor of a just-inverted temporary become bic/orn/eon, and add/sub/and/orr/eor of a
        // just-shifted one take a shifted operand; an inverted or shifted local stays.
        for (const x of [0, -1, 0x12345678, -2147483648]) for (const y of [0, -1, 0x0f0f0f0f, 7]) {
            memoryCompare('notFold', x, y);
            memoryCompare('notLocal', x, y);
            memoryCompare('shiftFold', x, y);
            memoryCompare('shiftLocal', x, y);
        }
        for (const m of [0, 100, 65520]) memoryCompare('shiftWord', m, 40);
        // add/eor/and/orr chains reassociate so the deepest operand comes last, moving the loads
        // computed in between; the results must not change.
        for (const p of [0, 128, 65528]) for (const x of [0, -1, 0x12345678]) {
            memoryCompare('reassocChain', p, x, 0x0badf00d);
            memoryCompare('reassocLoop', Math.min(p, 65484), x);
        }
        memoryReject('reassocChain', 65532, 1, 2);
        // A constant a local already holds from earlier in the same straight-line run is not set again.
        for (const n of [0, 1, -9]) memoryCompare('constAgain', n);
        // A variable-address load lands directly in the local that takes it.
        for (const p of [0, 64, 65520]) for (const n of [0, -9, 0x7fffffff]) memoryCompare('loadLocal', p, n);
        memoryReject('loadLocal', 65524, 1);
        memoryReject('shiftWord', 65524, 40);
        // Variable rotates become rorv, which masks the count to 5 bits as Wasm shifts do.
        for (const x of [0, 1, -1, 0x12345678, -2147483648])
            for (const r of [0, 1, 7, 31, 32, 33, 64, -1, -31, 2147483647])
                for (const name of ['rotlVar', 'rotrVar', 'rotLive']) memoryCompare(name, x, r);
        for (const n of [0, 1, 40, 100]) memoryCompare('rotLoop', 0x9e3779b9 | 0, n);
        // Write-back: dirty words must reach memory before byte, unaligned, aliasing or
        // out-of-line reads, before calls and returns, at loop exits and on eviction.
        for (const u of [0, 5, -1, 0x12345678]) {
            for (const name of ['dirtyByte', 'dirtyUnaligned', 'dirtyCall', 'dirtyReturn', 'dirtyStoreByte', 'dirtyNearByte', 'dirtyEvict']) memoryCompare(name, u);
            for (const p of [42, 44, 45, 47]) memoryCompare('dirtyAlias', p, u);
        }
        for (const n of [0, 1, 3, 10]) memoryCompare('dirtyLoop', n);
        const crypto = ['blake2s', 'chacha20', 'common', 'md5', 'sha1', 'sha256'].map(name => `corpus/crypto/${name}.ts`);
        invoke(['--project', '--memory', memoryWasm, ...crypto, 'corpus/crypto-bench.ts']);
        for (const name of ['benchSha256', 'benchSha1', 'benchMd5', 'benchBlake2s', 'benchChacha20'])
            for (const [length, rounds] of [[0, 1], [55, 2], [64, 3], [65, 1], [1000, 2]]) memoryCompare(name, length, rounds);
        reject(/stack exhausted/, 'runawayPair', 0);
    }
    console.log('Native checks passed');
} finally {
    rmSync(dir, {recursive:true, force:true});
}
