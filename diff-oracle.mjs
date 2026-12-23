#!/usr/bin/env node
/**
 * Standalone deterministic randomized differential suite:
 * independent JS i32 oracle vs Bolt Wasm vs ARM64 JIT (--run).
 *
 * Coverage: mixed control flow, conditionals, shifts, helper calls,
 * wrapping arithmetic, lazy/taken div/rem-zero and signed-overflow traps,
 * nontrapping INT_MIN%-1, and bounded nested break/continue (probe).
 *
 * Reproduce a failure:
 *   node diff-oracle.mjs --seed <seed> --case <index>
 * Intentional trap probes only (same seed as a full run):
 *   node diff-oracle.mjs --seed <seed> --probes-only
 * Smoke (default):
 *   node diff-oracle.mjs
 * Heavier:
 *   node diff-oracle.mjs --cases 128 --inputs 8
 */
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const bolt = process.env.BOLT || './bolt';
const args = parseArgs(process.argv.slice(2));
const seed = args.seed ?? (Number(process.env.DIFF_SEED) || 0xc0ffee41);
const caseCount = args.cases ?? (Number(process.env.DIFF_CASES) || 24);
const inputsPer = args.inputs ?? (Number(process.env.DIFF_INPUTS) || 4);
const onlyCase = args.case;
const probesOnly = !!args.probesOnly;
const jitEnabled = process.platform === 'darwin' && process.arch === 'arm64';
const compileTimeoutMs = Number(process.env.DIFF_COMPILE_TIMEOUT_MS) || 8000;
const runTimeoutMs = Number(process.env.DIFF_RUN_TIMEOUT_MS) || 5000;

const coverage = {
    control_flow: 0,
    conditionals: 0,
    shifts: 0,
    helper_calls: 0,
    wrapping: 0,
    lazy_traps: 0,
    taken_traps: 0,
    rem_zero_traps: 0,
    overflow_traps: 0,
    nontrap_rem: 0,
    nested_loops: 0,
};

const INT_MIN = -2147483648;

function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const flag = argv[i];
        const next = argv[i + 1];
        if (flag === '--seed') out.seed = Number(next), i++;
        else if (flag === '--cases') out.cases = Number(next), i++;
        else if (flag === '--inputs') out.inputs = Number(next), i++;
        else if (flag === '--case') out.case = Number(next), i++;
        else if (flag === '--probes-only') out.probesOnly = true;
        else if (flag === '--help' || flag === '-h') {
            console.log('Usage: node diff-oracle.mjs [--seed N] [--cases N] [--inputs N] [--case N] [--probes-only]');
            process.exit(0);
        } else throw new Error(`unknown arg: ${flag}`);
    }
    if (out.probesOnly && out.case != null) {
        throw new Error('--probes-only cannot be combined with --case');
    }
    if (out.cases != null && (!Number.isInteger(out.cases) || out.cases < 0)) {
        throw new Error(`--cases must be a non-negative integer, got ${out.cases}`);
    }
    if (out.case != null && (!Number.isInteger(out.case) || out.case < 0)) {
        throw new Error(`--case must be a non-negative integer, got ${out.case}`);
    }
    return out;
}

class Rng {
    constructor(state) {
        this.state = state >>> 0;
    }
    next() {
        this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0;
        return this.state;
    }
    pick(list) {
        return list[this.next() % list.length];
    }
    chance(numerator, denominator) {
        return (this.next() % denominator) < numerator;
    }
    int(min, maxInclusive) {
        const span = maxInclusive - min + 1;
        return min + (this.next() % span);
    }
    i32Interesting() {
        return this.pick([
            -2147483648, -2147483647, -65536, -4097, -4096, -256, -255, -128, -127, -33, -32, -31,
            -8, -7, -3, -2, -1, 0, 1, 2, 3, 7, 8, 15, 16, 31, 32, 33, 63, 64, 127, 128, 255, 256,
            4095, 4096, 65535, 65536, 2147483646, 2147483647,
            this.next() | 0,
            (this.next() ^ 0xa5a5a5a5) | 0,
        ]);
    }
}

function i32(value) {
    return value | 0;
}

class Trap extends Error {
    constructor(kind) {
        super(kind);
        this.kind = kind;
    }
}

function divS(left, right) {
    left = i32(left);
    right = i32(right);
    if (right === 0) throw new Trap('division by zero');
    if (left === INT_MIN && right === -1) throw new Trap('integer overflow');
    return i32(left / right);
}

function remS(left, right) {
    left = i32(left);
    right = i32(right);
    if (right === 0) throw new Trap('division by zero');
    return i32(left % right);
}

const binOps = {
    '+': (a, b) => i32(a + b),
    '-': (a, b) => i32(a - b),
    '*': (a, b) => Math.imul(a, b),
    '&': (a, b) => a & b,
    '|': (a, b) => a | b,
    '^': (a, b) => a ^ b,
    '<<': (a, b) => a << b,
    '>>': (a, b) => a >> b,
    '>>>': (a, b) => (a >>> b) | 0,
    '<': (a, b) => i32(a < b),
    '>': (a, b) => i32(a > b),
    '<=': (a, b) => i32(a <= b),
    '>=': (a, b) => i32(a >= b),
    '==': (a, b) => i32(a === b),
    '!=': (a, b) => i32(a !== b),
};

const shiftOps = new Set(['<<', '>>', '>>>']);
const wrapHeavy = new Set(['+', '-', '*']);

function exprText(node) {
    switch (node.kind) {
        case 'lit': return String(node.value >>> 0);
        case 'name': return node.name;
        case 'unary': return `(${node.op}${exprText(node.inner)})`;
        case 'bin': return `(${exprText(node.left)} ${node.op} ${exprText(node.right)})`;
        case 'call': return `${node.name}(${node.args.map(exprText).join(',')})`;
        case 'div': return `(${exprText(node.left)} / ${exprText(node.right)})`;
        case 'rem': return `(${exprText(node.left)} % ${exprText(node.right)})`;
        default: throw new Error(`bad expr ${node.kind}`);
    }
}

function evalExpr(node, env, helpers) {
    switch (node.kind) {
        case 'lit': return i32(node.value);
        case 'name': return i32(env[node.name]);
        case 'unary': {
            const v = evalExpr(node.inner, env, helpers);
            if (node.op === '-') return i32(-v);
            if (node.op === '~') return ~v;
            if (node.op === '!') return i32(!v);
            throw new Error(node.op);
        }
        case 'bin': return binOps[node.op](evalExpr(node.left, env, helpers), evalExpr(node.right, env, helpers));
        case 'call': {
            coverage.helper_calls++;
            const args = node.args.map(arg => evalExpr(arg, env, helpers));
            return helpers[node.name](...args);
        }
        case 'div': return divS(evalExpr(node.left, env, helpers), evalExpr(node.right, env, helpers));
        case 'rem': return remS(evalExpr(node.left, env, helpers), evalExpr(node.right, env, helpers));
        default: throw new Error(`bad expr ${node.kind}`);
    }
}

function stmtText(stmt, indent = '    ') {
    switch (stmt.kind) {
        case 'seq': return stmt.stmts.map(s => stmtText(s, indent)).join('\n');
        case 'assign': return `${indent}${stmt.name}=${exprText(stmt.expr)};`;
        case 'if': {
            const thenBody = stmt.then.map(s => stmtText(s, indent + '    ')).join('\n');
            const elseBody = stmt.else.map(s => stmtText(s, indent + '    ')).join('\n');
            return `${indent}if(${exprText(stmt.cond)}){\n${thenBody}\n${indent}}else{\n${elseBody}\n${indent}}`;
        }
        case 'while': {
            const body = stmt.body.map(s => stmtText(s, indent + '    ')).join('\n');
            return `${indent}while(${exprText(stmt.cond)}){\n${body}\n${indent}}`;
        }
        case 'break': return `${indent}break;`;
        case 'continue': return `${indent}continue;`;
        case 'return': return `${indent}return ${exprText(stmt.expr)};`;
        default: throw new Error(`bad stmt ${stmt.kind}`);
    }
}

function evalStmts(stmts, env, helpers, loop = null) {
    for (const stmt of stmts) {
        switch (stmt.kind) {
            case 'seq': {
                const signal = evalStmts(stmt.stmts, env, helpers, loop);
                if (signal) return signal;
                break;
            }
            case 'assign':
                env[stmt.name] = evalExpr(stmt.expr, env, helpers);
                break;
            case 'if': {
                coverage.conditionals++;
                const arm = i32(evalExpr(stmt.cond, env, helpers)) ? stmt.then : stmt.else;
                const signal = evalStmts(arm, env, helpers, loop);
                if (signal) return signal;
                break;
            }
            case 'while': {
                coverage.control_flow++;
                let guard = 0;
                while (i32(evalExpr(stmt.cond, env, helpers))) {
                    if (++guard > 64) throw new Error('oracle loop runaway');
                    const signal = evalStmts(stmt.body, env, helpers, {break: false, continue: false});
                    if (signal === 'break') break;
                    if (signal === 'continue') continue;
                    if (signal && signal.kind === 'return') return signal;
                }
                break;
            }
            case 'break':
                coverage.control_flow++;
                return 'break';
            case 'continue':
                coverage.control_flow++;
                return 'continue';
            case 'return':
                return {kind: 'return', value: evalExpr(stmt.expr, env, helpers)};
            default:
                throw new Error(`bad stmt ${stmt.kind}`);
        }
    }
    return null;
}

function noteExprCoverage(node) {
    if (!node) return;
    switch (node.kind) {
        case 'bin':
            if (shiftOps.has(node.op)) coverage.shifts++;
            if (wrapHeavy.has(node.op)) coverage.wrapping++;
            noteExprCoverage(node.left);
            noteExprCoverage(node.right);
            break;
        case 'unary':
            noteExprCoverage(node.inner);
            break;
        case 'call':
            node.args.forEach(noteExprCoverage);
            break;
        case 'div':
        case 'rem':
            noteExprCoverage(node.left);
            noteExprCoverage(node.right);
            break;
        default:
            break;
    }
}

function genLeaf(rng, names) {
    if (rng.chance(3, 5) && names.length) return {kind: 'name', name: rng.pick(names)};
    return {kind: 'lit', value: rng.i32Interesting()};
}

function genExpr(rng, names, helpers, depth, opts = {}) {
    if (depth <= 0 || rng.chance(1, 4)) {
        if (helpers.length && rng.chance(1, 3)) {
            const helper = rng.pick(helpers);
            return {
                kind: 'call',
                name: helper.name,
                args: helper.params.map(() => genLeaf(rng, names)),
            };
        }
        return genLeaf(rng, names);
    }
    if (opts.allowTrap && rng.chance(1, 6)) {
        const op = rng.chance(1, 2) ? 'div' : 'rem';
        return {
            kind: op,
            left: genExpr(rng, names, helpers, depth - 1, {allowTrap: false}),
            right: genExpr(rng, names, helpers, depth - 1, {allowTrap: false}),
        };
    }
    if (rng.chance(1, 8)) {
        return {kind: 'unary', op: rng.pick(['-', '~', '!']), inner: genExpr(rng, names, helpers, depth - 1, opts)};
    }
    const op = rng.pick(Object.keys(binOps));
    return {
        kind: 'bin',
        op,
        left: genExpr(rng, names, helpers, depth - 1, opts),
        right: genExpr(rng, names, helpers, depth - 1, opts),
    };
}

function safeDivisorExpr(rng, names) {
    // (name & mask) | 1  or nonzero literal — never zero for rem/div.
    if (names.length && rng.chance(3, 4)) {
        return {
            kind: 'bin',
            op: '|',
            left: {
                kind: 'bin',
                op: '&',
                left: {kind: 'name', name: rng.pick(names)},
                right: {kind: 'lit', value: rng.pick([1, 3, 7, 15, 31, 255])},
            },
            right: {kind: 'lit', value: 1},
        };
    }
    return {kind: 'lit', value: rng.pick([-7, -3, -1, 1, 2, 3, 5, 7, 9])};
}

function genSafeTrapExpr(rng, names, helpers) {
    const op = rng.chance(1, 2) ? 'div' : 'rem';
    return {
        kind: op,
        left: genExpr(rng, names, helpers, 2, {allowTrap: false}),
        right: safeDivisorExpr(rng, names),
    };
}

function genStmt(rng, names, helpers, depth, inLoop, tags) {
    const mutable = names.filter(name => name !== 'rounds');
    const targets = mutable.length ? mutable : names;
    const roll = rng.next() % (inLoop ? 10 : 8);
    if (roll <= 2 || depth <= 0) {
        const name = rng.pick(targets);
        const expr = tags.forceTrap
            ? genExpr(rng, names, helpers, 2, {allowTrap: true})
            : (rng.chance(1, 4) ? genSafeTrapExpr(rng, names, helpers) : genExpr(rng, names, helpers, 2, {allowTrap: false}));
        noteExprCoverage(expr);
        return {kind: 'assign', name, expr};
    }
    if (roll === 3 || roll === 4) {
        tags.conditionals = true;
        const cond = genExpr(rng, names, helpers, 1, {allowTrap: false});
        noteExprCoverage(cond);
        const lazy = rng.chance(1, 2);
        if (lazy) tags.lazy_traps = true;
        const thenStmts = [genStmt(rng, names, helpers, depth - 1, inLoop, tags)];
        const elseTags = {...tags};
        const elseStmts = lazy
            ? [{
                kind: 'assign',
                name: rng.pick(targets),
                expr: {
                    kind: 'div',
                    left: {kind: 'lit', value: 42},
                    right: {kind: 'lit', value: 0},
                },
            }]
            : [genStmt(rng, names, helpers, depth - 1, inLoop, elseTags)];
        if (lazy) coverage.lazy_traps++;
        // Prefer taking the non-trapping arm for normal runs: cond often true via `|1` style.
        const biasedCond = lazy
            ? {kind: 'bin', op: '|', left: cond, right: {kind: 'lit', value: 1}}
            : cond;
        return {kind: 'if', cond: biasedCond, then: thenStmts, else: elseStmts};
    }
    if (roll === 5 || roll === 6) {
        tags.control_flow = true;
        // Fresh small trip count; body may not assign the counter except the trailing decrement.
        const counter = 'rounds';
        const trips = rng.int(1, 4);
        const workNames = names.filter(name => name !== counter);
        // Emit as: counter=trips; while(counter>0){ work; [optional break]; counter=counter-1; }
        const work = {
            kind: 'assign',
            name: rng.pick(workNames),
            expr: helpers.length && rng.chance(1, 2)
                ? (() => {
                    const helper = rng.pick(helpers);
                    return {
                        kind: 'call',
                        name: helper.name,
                        args: helper.params.map(() => genLeaf(rng, workNames)),
                    };
                })()
                : genExpr(rng, workNames, helpers, 2, {allowTrap: false}),
        };
        noteExprCoverage(work.expr);
        const loopBody = [work];
        if (rng.chance(1, 3)) {
            tags.conditionals = true;
            loopBody.push({
                kind: 'if',
                cond: {
                    kind: 'bin',
                    op: '==',
                    left: {kind: 'name', name: rng.pick(workNames)},
                    right: {kind: 'lit', value: rng.i32Interesting()},
                },
                then: [{kind: 'break'}],
                else: [{
                    kind: 'assign',
                    name: rng.pick(workNames),
                    expr: genExpr(rng, workNames, helpers, 1, {allowTrap: false}),
                }],
            });
        }
        loopBody.push({
            kind: 'assign',
            name: counter,
            expr: {
                kind: 'bin',
                op: '-',
                left: {kind: 'name', name: counter},
                right: {kind: 'lit', value: 1},
            },
        });
        // Represent init+while as a synthetic block via while with trips already set by prior assign.
        // Caller sequences the init assign then this while.
        return {
            kind: 'seq',
            stmts: [
                {kind: 'assign', name: counter, expr: {kind: 'lit', value: trips}},
                {
                    kind: 'while',
                    cond: {
                        kind: 'bin',
                        op: '>',
                        left: {kind: 'name', name: counter},
                        right: {kind: 'lit', value: 0},
                    },
                    body: loopBody,
                },
            ],
        };
    }
    // Nested conditional with helper update.
    tags.conditionals = true;
    tags.helper_calls = true;
    return {
        kind: 'if',
        cond: {
            kind: 'bin',
            op: '&',
            left: {kind: 'name', name: rng.pick(names)},
            right: {kind: 'lit', value: 1},
        },
        then: [{
            kind: 'assign',
            name: rng.pick(targets),
            expr: (() => {
                if (!helpers.length) return genExpr(rng, names, helpers, 2, {allowTrap: false});
                const helper = rng.pick(helpers);
                return {
                    kind: 'call',
                    name: helper.name,
                    args: helper.params.map(() => genLeaf(rng, names)),
                };
            })(),
        }],
        else: [{
            kind: 'assign',
            name: rng.pick(targets),
            expr: genExpr(rng, names, helpers, 2, {allowTrap: false}),
        }],
    };
}

function compileHelper(rng, index) {
    const arity = rng.int(1, 2);
    const params = Array.from({length: arity}, (_, i) => `p${i}`);
    const body = genExpr(rng, params, [], 3, {allowTrap: false});
    noteExprCoverage(body);
    const name = `help${index}`;
    const source =
        `function ${name}(${params.map(p => `${p}:i32`).join(',')}):i32{return ${exprText(body)};}`;
    const fn = (...args) => {
        const env = Object.fromEntries(params.map((p, i) => [p, i32(args[i])]));
        return evalExpr(body, env, {});
    };
    return {name, params, source, fn, body};
}

function generateCase(caseSeed, index) {
    const rng = new Rng(caseSeed);
    const helperCount = rng.int(1, 3);
    const helpers = Array.from({length: helperCount}, (_, i) => compileHelper(rng, i));
    const helperFns = Object.fromEntries(helpers.map(h => [h.name, h.fn]));
    const locals = ['state', 'rounds', 'acc', 'tmp'];
    const tags = {};
    const stmts = [];
    stmts.push({kind: 'assign', name: 'state', expr: {kind: 'name', name: 'arg'}});
    stmts.push({
        kind: 'assign',
        name: 'rounds',
        expr: {
            kind: 'bin',
            op: '&',
            left: {
                kind: 'bin',
                op: '>>>',
                left: {kind: 'name', name: 'arg'},
                right: {kind: 'lit', value: rng.int(0, 5)},
            },
            right: {kind: 'lit', value: rng.pick([3, 5, 7])},
        },
    });
    coverage.shifts++;
    stmts.push({kind: 'assign', name: 'acc', expr: {kind: 'lit', value: rng.i32Interesting()}});
    stmts.push({kind: 'assign', name: 'tmp', expr: {kind: 'lit', value: rng.int(-8, 8)}});

    const steps = rng.int(3, 6);
    for (let step = 0; step < steps; step++) {
        stmts.push(genStmt(rng, locals, helpers, 2, false, tags));
    }

    // Clamp trip count before the guaranteed mixed loop (random stmts must not runaway).
    stmts.push({
        kind: 'assign',
        name: 'rounds',
        expr: {
            kind: 'bin',
            op: '&',
            left: {kind: 'name', name: 'rounds'},
            right: {kind: 'lit', value: 7},
        },
    });

    // Guaranteed mixed features per case.
    stmts.push({
        kind: 'while',
        cond: {
            kind: 'bin',
            op: '>',
            left: {kind: 'name', name: 'rounds'},
            right: {kind: 'lit', value: 0},
        },
        body: [
            {
                kind: 'if',
                cond: {
                    kind: 'bin',
                    op: '!=',
                    left: {
                        kind: 'bin',
                        op: '&',
                        left: {kind: 'name', name: 'state'},
                        right: {kind: 'lit', value: 1},
                    },
                    right: {kind: 'lit', value: 0},
                },
                then: [{
                    kind: 'assign',
                    name: 'state',
                    expr: {
                        kind: 'call',
                        name: helpers[0].name,
                        args: helpers[0].params.map((p, i) => (
                            i === 0
                                ? {kind: 'name', name: 'state'}
                                : {kind: 'name', name: 'acc'}
                        )),
                    },
                }],
                else: [{
                    kind: 'assign',
                    name: 'state',
                    expr: {
                        kind: 'bin',
                        op: '^',
                        left: {
                            kind: 'bin',
                            op: '>>>',
                            left: {kind: 'name', name: 'state'},
                            right: {kind: 'lit', value: 1},
                        },
                        right: {kind: 'name', name: 'acc'},
                    },
                }],
            },
            // Lazy trap arm: only taken when state hits a magic constant (rare / explicit tests).
            {
                kind: 'if',
                cond: {
                    kind: 'bin',
                    op: '==',
                    left: {kind: 'name', name: 'state'},
                    right: {kind: 'lit', value: 0x7f00dead},
                },
                then: [{
                    kind: 'assign',
                    name: 'tmp',
                    expr: {
                        kind: 'div',
                        left: {kind: 'lit', value: 1},
                        right: {kind: 'lit', value: 0},
                    },
                }],
                else: [{
                    kind: 'assign',
                    name: 'acc',
                    expr: {
                        kind: 'bin',
                        op: '+',
                        left: {kind: 'name', name: 'acc'},
                        right: {
                            kind: 'bin',
                            op: '<<',
                            left: {kind: 'name', name: 'rounds'},
                            right: {kind: 'lit', value: 3},
                        },
                    },
                }],
            },
            {
                kind: 'assign',
                name: 'rounds',
                expr: {
                    kind: 'bin',
                    op: '-',
                    left: {kind: 'name', name: 'rounds'},
                    right: {kind: 'lit', value: 1},
                },
            },
            {
                kind: 'if',
                cond: {
                    kind: 'bin',
                    op: '==',
                    left: {kind: 'name', name: 'rounds'},
                    right: {kind: 'lit', value: 1},
                },
                then: [{kind: 'continue'}],
                else: [{
                    kind: 'assign',
                    name: 'tmp',
                    expr: {
                        kind: 'bin',
                        op: '^',
                        left: {kind: 'name', name: 'tmp'},
                        right: {kind: 'name', name: 'state'},
                    },
                }],
            },
        ],
    });
    coverage.control_flow++;
    coverage.conditionals++;
    coverage.shifts++;
    coverage.helper_calls++;
    coverage.wrapping++;
    coverage.lazy_traps++;

    stmts.push({
        kind: 'return',
        expr: {
            kind: 'bin',
            op: '^',
            left: {
                kind: 'bin',
                op: '+',
                left: {kind: 'name', name: 'state'},
                right: {kind: 'name', name: 'acc'},
            },
            right: {
                kind: 'bin',
                op: '<<',
                left: {kind: 'name', name: 'tmp'},
                right: {kind: 'lit', value: 2},
            },
        },
    });

    const exportName = `diff${index}`;
    const source = [
        ...helpers.map(h => h.source),
        `export function ${exportName}(arg:i32):i32{`,
        `    let state=0;`,
        `    let rounds=0;`,
        `    let acc=0;`,
        `    let tmp=0;`,
        ...stmts.map(s => stmtText(s)),
        `}`,
    ].join('\n');

    function runOracle(arg) {
        const env = {arg: i32(arg), state: 0, rounds: 0, acc: 0, tmp: 0};
        try {
            const signal = evalStmts(stmts, env, helperFns);
            if (!signal || signal.kind !== 'return') throw new Error('missing return');
            return {ok: true, value: i32(signal.value)};
        } catch (error) {
            if (error instanceof Trap) return {ok: false, trap: error.kind};
            throw error;
        }
    }

    return {index, caseSeed, exportName, source, runOracle, helpers};
}

function failReport(details) {
    const reproduce = details.index === 'probe' || details.probe
        ? `node diff-oracle.mjs --seed ${details.seed} --probes-only`
        : `node diff-oracle.mjs --seed ${details.seed} --case ${details.index}`;
    const lines = [
        'DIFF-ORACLE FAILURE',
        `seed=${details.seed}`,
        `case=${details.index}`,
        `caseSeed=${details.caseSeed}`,
        `export=${details.exportName}`,
        `input=${details.input}`,
        `expected=${details.expected}`,
        `wasm=${details.wasm}`,
        `jit=${details.jit}`,
        '--- failing source ---',
        details.source,
        '--- reproduce ---',
        reproduce,
    ];
    console.error(lines.join('\n'));
}

function spawnFailureDetail(result, label) {
    if (result.error) {
        const code = result.error.code || '';
        if (code === 'ETIMEDOUT' || /TIMEDOUT/i.test(String(result.error))) {
            return `${label} timeout`;
        }
        return `${label} spawn error: ${result.error.message || result.error}`;
    }
    if (result.signal) return `${label} crashed signal=${result.signal}`;
    return null;
}

function compileWasm(source, dir, meta = {}) {
    const input = join(dir, 'input.ts');
    const output = join(dir, 'out.wasm');
    writeFileSync(input, source);
    const result = spawnSync(bolt, [input, output], {
        encoding: 'utf8',
        timeout: compileTimeoutMs,
    });
    const spawnFail = spawnFailureDetail(result, 'compile');
    if (spawnFail || result.status !== 0) {
        failReport({
            seed: meta.seed ?? seed,
            index: meta.index ?? '?',
            caseSeed: meta.caseSeed ?? '?',
            exportName: meta.exportName ?? '?',
            input: '(compile)',
            expected: 'status 0',
            wasm: spawnFail || result.stderr || result.signal || 'compile failed',
            jit: 'n/a',
            source,
        });
    }
    if (spawnFail) assert.fail(spawnFail);
    assert.equal(result.status, 0, result.stderr || 'compile failed');
    const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(output))).exports;
    return {input, output, wasm};
}

function classifyKnownTrap(text) {
    const m = String(text);
    // Normalize Wasm RuntimeError and Bolt JIT (`trap: …`) into oracle Trap kinds.
    // Overflow first: Wasm "divide result unrepresentable"; JIT "trap: integer overflow".
    if (/unrepresentable/i.test(m) || /integer overflow/i.test(m)) return 'integer overflow';
    if (/\boverflow\b/i.test(m) && !/zero/i.test(m) && !/stack/i.test(m)) return 'integer overflow';
    // Wasm: "divide by zero" / "remainder by zero"; JIT: "trap: division by zero".
    if (/by zero/i.test(m)) return 'division by zero';
    return null;
}

function runJit(input, name, values) {
    const result = spawnSync(bolt, ['--run', input, name, ...values.map(String)], {
        encoding: 'utf8',
        timeout: runTimeoutMs,
    });
    const spawnFail = spawnFailureDetail(result, `jit ${name}`);
    if (spawnFail) throw new Error(spawnFail);
    if (result.status === 0) {
        const out = result.stdout.trim();
        if (!/^-?\d+$/.test(out)) throw new Error(`jit ${name} bad stdout: ${JSON.stringify(out)}`);
        return {ok: true, value: i32(Number(out))};
    }
    const text = result.stderr || '';
    const trap = classifyKnownTrap(text);
    if (trap) return {ok: false, trap};
    // Crashes, compile leftovers, and unknown non-zero exits are failures — not traps.
    throw new Error(`jit ${name} failed (not a known trap): status=${result.status} ${text || result.signal || ''}`.trim());
}

function classifyWasmTrap(message) {
    return classifyKnownTrap(message) || `unknown trap: ${message}`;
}

function runWasmExport(fn, args) {
    try {
        return {ok: true, value: i32(fn(...args))};
    } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) {
            return {ok: false, trap: classifyWasmTrap(String(error.message))};
        }
        throw error;
    }
}

function expectEqual(label, expected, actual) {
    if (expected.ok && actual.ok) {
        assert.equal(actual.value, expected.value, label);
        return;
    }
    if (!expected.ok && !actual.ok) {
        assert.ok(expected.trap, `${label}: expected trap reason required`);
        assert.ok(actual.trap && !String(actual.trap).startsWith('unknown trap:'),
            `${label}: actual trap reason unavailable (${JSON.stringify(actual)})`);
        assert.equal(actual.trap, expected.trap, label);
        return;
    }
    assert.fail(`${label}: expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`);
}

function nestedBreakContinueOracle(n) {
    let acc = 0;
    let i = i32(n);
    while (i > 0) {
        let j = i;
        while (j > 0) {
            if (j === 2) {
                j = i32(j - 1);
                continue;
            }
            if (j === 1) {
                acc = i32(acc + i);
                break;
            }
            acc = i32(acc + 1);
            j = i32(j - 1);
        }
        i = i32(i - 1);
    }
    return acc;
}

function buildDeliberateProbeSuite(rootSeed) {
    const rng = new Rng((rootSeed ^ 0xb01dface) >>> 0);
    const lines = [];
    const checks = [];

    lines.push(`export function guarded(flag:i32):i32{
    let result=9;
    if(flag){result=42/flag;}else{result=7;}
    return result;
}`);
    checks.push({name: 'guarded', args: [0], expected: {ok: true, value: 7}, tag: 'lazy'});
    checks.push({name: 'guarded', args: [1], expected: {ok: true, value: 42}, tag: null});

    lines.push(`export function intMinRem():i32{return (${INT_MIN})%(-1);}`);
    checks.push({name: 'intMinRem', args: [], expected: {ok: true, value: 0}, tag: 'nontrap_rem'});

    const nestN = rng.int(2, 4);
    lines.push(`export function nestBC(n:i32):i32{
    let acc=0;
    let i=n;
    while(i>0){
        let j=i;
        while(j>0){
            if(j==2){j=j-1;continue;}
            if(j==1){acc=acc+i;break;}
            acc=acc+1;
            j=j-1;
        }
        i=i-1;
    }
    return acc;
}`);
    checks.push({
        name: 'nestBC',
        args: [nestN],
        expected: {ok: true, value: nestedBreakContinueOracle(nestN)},
        tag: 'nested',
    });

    // Guarantee each trap family, then add extra randomized taken/untaken arms.
    const kinds = ['div0', 'rem0', 'overflow'];
    const probeCount = 8;
    for (let i = 0; i < probeCount; i++) {
        const kind = i < kinds.length ? kinds[i] : rng.pick(kinds);
        const safe = rng.pick([-11, -3, 3, 5, 7, 11, 13]);
        const numer = rng.i32Interesting();
        const name = `probe${i}`;
        let dangerous;
        let trap;
        let tag;
        if (kind === 'div0') {
            dangerous = `(${numer})/0`;
            trap = 'division by zero';
            tag = 'div0';
        } else if (kind === 'rem0') {
            dangerous = `(${numer})%0`;
            trap = 'division by zero';
            tag = 'rem0';
        } else {
            dangerous = `(${INT_MIN})/(-1)`;
            trap = 'integer overflow';
            tag = 'overflow';
        }
        lines.push(`export function ${name}(flag:i32):i32{
    let result=${safe};
    if(flag){result=${dangerous};}else{result=${safe};}
    return result;
}`);
        checks.push({name, args: [0], expected: {ok: true, value: safe}, tag: 'lazy'});
        checks.push({name, args: [1], expected: {ok: false, trap}, tag: `taken_${tag}`});
    }

    return {source: lines.join('\n'), checks};
}

function caseSeedAt(root, index) {
    let s = root >>> 0;
    for (let i = 0; i <= index; i++) s = (Math.imul(s, 1664525) + 1013904223 + i) >>> 0;
    return s;
}

function inputFor(rng, k) {
    if (k === 0) return 0;
    if (k === 1) return -1;
    if (k === 2) return 2147483647;
    if (k === 3) return -2147483648;
    return rng.i32Interesting();
}

const dir = mkdtempSync(join(tmpdir(), 'bolt-diff-oracle-'));
let failures = 0;
let checks = 0;

try {
    const start = probesOnly ? 0 : (onlyCase == null ? 0 : onlyCase);
    const end = probesOnly ? 0 : (onlyCase == null ? caseCount : onlyCase + 1);
    if (!probesOnly) {
        assert.ok(Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end,
            `invalid case range start=${start} end=${end}`);
    }

    for (let index = start; index < end; index++) {
        const caseSeed = caseSeedAt(seed, index);
        const generated = generateCase(caseSeed, index);
        const {input, wasm} = compileWasm(generated.source, dir, {
            seed, index, caseSeed, exportName: generated.exportName,
        });
        const rng = new Rng(caseSeed ^ 0x9e3779b9);

        for (let k = 0; k < inputsPer; k++) {
            const arg = inputFor(rng, k);
            const expected = generated.runOracle(arg);
            const wasmGot = runWasmExport(wasm[generated.exportName], [arg]);
            let jitGot = {ok: true, value: null};
            try {
                expectEqual(`wasm ${generated.exportName}(${arg})`, expected, wasmGot);
                if (jitEnabled) {
                    jitGot = runJit(input, generated.exportName, [arg]);
                    expectEqual(`jit ${generated.exportName}(${arg})`, expected, jitGot);
                }
                checks++;
            } catch (error) {
                failures++;
                failReport({
                    seed,
                    index,
                    caseSeed,
                    exportName: generated.exportName,
                    input: arg,
                    expected: JSON.stringify(expected),
                    wasm: JSON.stringify(wasmGot),
                    jit: jitEnabled ? JSON.stringify(jitGot) : 'skipped',
                    source: generated.source,
                });
                throw error;
            }
        }

    }

    // Shared deliberate probes (seeded; separate from per-case RNG so --case replay stays stable).
    const trapInput = join(dir, 'traps.ts');
    const trapOut = join(dir, 'traps.wasm');
    const probeSuite = buildDeliberateProbeSuite(seed);
    writeFileSync(trapInput, probeSuite.source);
    {
        const compiled = spawnSync(bolt, [trapInput, trapOut], {
            encoding: 'utf8',
            timeout: compileTimeoutMs,
        });
        const compileFail = spawnFailureDetail(compiled, 'trap-probe compile');
        if (compileFail) assert.fail(compileFail);
        assert.equal(compiled.status, 0, compiled.stderr || 'trap-probe compile failed');
        const trapWasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(trapOut))).exports;

        function noteProbeTag(tag) {
            if (!tag) return;
            if (tag === 'lazy') coverage.lazy_traps++;
            else if (tag === 'nontrap_rem') coverage.nontrap_rem++;
            else if (tag === 'nested') {
                coverage.nested_loops++;
                coverage.control_flow++;
            } else if (tag.startsWith('taken_')) {
                coverage.taken_traps++;
                if (tag === 'taken_rem0') coverage.rem_zero_traps++;
                if (tag === 'taken_overflow') coverage.overflow_traps++;
            }
        }

        for (const probe of probeSuite.checks) {
            const label = `${probe.name}(${probe.args.join(',')})`;
            const wasmGot = runWasmExport(trapWasm[probe.name], probe.args);
            try {
                expectEqual(`probe wasm ${label}`, probe.expected, wasmGot);
                noteProbeTag(probe.tag);
                checks++;
                if (jitEnabled) {
                    const jitGot = runJit(trapInput, probe.name, probe.args);
                    expectEqual(`probe jit ${label}`, probe.expected, jitGot);
                    checks++;
                }
            } catch (error) {
                failures++;
                failReport({
                    seed,
                    index: 'probe',
                    probe: true,
                    caseSeed: (seed ^ 0xb01dface) >>> 0,
                    exportName: probe.name,
                    input: JSON.stringify(probe.args),
                    expected: JSON.stringify(probe.expected),
                    wasm: JSON.stringify(wasmGot),
                    jit: jitEnabled ? 'see error' : 'skipped',
                    source: probeSuite.source,
                });
                throw error;
            }
        }

        assert.ok(coverage.taken_traps > 0, 'expected at least one taken trap probe');
        assert.ok(coverage.lazy_traps > 0, 'expected at least one untaken trap probe');
        assert.ok(coverage.rem_zero_traps > 0, 'expected taken rem-by-zero probe');
        assert.ok(coverage.overflow_traps > 0, 'expected taken signed-overflow probe');
        assert.ok(coverage.nontrap_rem > 0, 'expected nontrapping INT_MIN%-1 probe');
        assert.ok(coverage.nested_loops > 0, 'expected nested break/continue probe');
    }

    const command = probesOnly
        ? `node diff-oracle.mjs --seed ${seed} --probes-only`
        : onlyCase != null
            ? `node diff-oracle.mjs --seed ${seed} --case ${onlyCase}`
            : `node diff-oracle.mjs --seed ${seed} --cases ${caseCount} --inputs ${inputsPer}`;
    console.log(JSON.stringify({
        ok: true,
        seed,
        cases: end - start,
        inputsPer,
        probesOnly,
        checks,
        failures,
        jit: jitEnabled,
        coverage: {
            control_flow: coverage.control_flow > 0,
            conditionals: coverage.conditionals > 0,
            shifts: coverage.shifts > 0,
            helper_calls: coverage.helper_calls > 0,
            wrapping: coverage.wrapping > 0,
            lazy_traps: coverage.lazy_traps > 0,
            taken_traps: coverage.taken_traps > 0,
            rem_zero_traps: coverage.rem_zero_traps > 0,
            overflow_traps: coverage.overflow_traps > 0,
            nontrap_rem: coverage.nontrap_rem > 0,
            nested_loops: coverage.nested_loops > 0,
            hits: coverage,
        },
        command,
    }, null, 2));
} finally {
    rmSync(dir, {recursive: true, force: true});
}
