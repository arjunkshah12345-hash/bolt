// bolt --lsp: protocol, diagnostics parity with the CLI, projects, formatting, navigation, robustness.
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const bolt = resolve(process.env.BOLT ?? './bolt');
const dir = mkdtempSync(join(tmpdir(), 'bolt-lsp-test-'));
const uri = path => pathToFileURL(path).href;
let checks = 0, stage = "start";
const watchdog = setTimeout(() => { console.error(`FAIL: no progress for 120 s at stage: ${stage}`); process.exit(1); }, 120000);
const progress = name => { stage = name; watchdog.refresh(); };
const ok = (...args) => { assert.ok(...args); checks++; };
const eq = (...args) => { assert.deepEqual(...args); checks++; };

class Client {
    constructor() {
        this.proc = spawn(bolt, ['--lsp'], {stdio: ['pipe', 'pipe', 'inherit']});
        this.buffer = Buffer.alloc(0);
        this.nextId = 1;
        this.pending = new Map();
        this.diagnostics = new Map();
        this.waiters = [];
        this.exited = new Promise(done => this.proc.on('exit', code => done(code)));
        this.proc.stdout.on('data', chunk => this.receive(chunk));
    }
    receive(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        for (;;) {
            const end = this.buffer.indexOf('\r\n\r\n');
            if (end < 0) return;
            const length = Number(/Content-Length: (\d+)/i.exec(this.buffer.subarray(0, end).toString())[1]);
            if (this.buffer.length < end + 4 + length) return;
            const message = JSON.parse(this.buffer.subarray(end + 4, end + 4 + length).toString('utf8'));
            this.buffer = this.buffer.subarray(end + 4 + length);
            if (message.method === 'textDocument/publishDiagnostics') {
                this.diagnostics.set(message.params.uri, message.params.diagnostics);
                this.waiters = this.waiters.filter(w => !w(message.params));
            } else if ('id' in message && this.pending.has(message.id)) {
                this.pending.get(message.id)(message);
                this.pending.delete(message.id);
            } else if ('id' in message && message.id === null) {
                this.lastError = message;
            }
        }
    }
    raw(text) {
        const body = Buffer.from(text, 'utf8');
        this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
        this.proc.stdin.write(body);
    }
    send(message) { this.raw(JSON.stringify({jsonrpc: '2.0', ...message})); }
    request(method, params) {
        const id = this.nextId++;
        return new Promise(done => { this.pending.set(id, done); this.send({id, method, params}); });
    }
    notify(method, params) { this.send({method, params}); }
    // Resolves with the diagnostics of each uri, published in this order (one project check
    // publishes every unit in manifest order, so this never picks up an earlier check's result).
    inOrder(uris) {
        return new Promise(done => {
            const got = [];
            this.waiters.push(params => {
                if (params.uri !== uris[got.length]) return false;
                got.push(params.diagnostics);
                return got.length === uris.length && (done(got), true);
            });
        });
    }
    // Resolves with the diagnostics of the next publish for `target`.
    nextDiagnostics(target) {
        return new Promise(done => this.waiters.push(params => params.uri === target && (done(params.diagnostics), true)));
    }
    async open(path, text) {
        const next = this.nextDiagnostics(uri(path));
        this.notify('textDocument/didOpen', {textDocument: {uri: uri(path), languageId: 'typescript', version: 1, text}});
        return next;
    }
    async change(path, text, version = 2) {
        const next = this.nextDiagnostics(uri(path));
        this.notify('textDocument/didChange', {textDocument: {uri: uri(path), version}, contentChanges: [{text}]});
        return next;
    }
}

// Expected LSP position for a CLI `line:column` (1-based, byte columns).
function lspPosition(bytes, line, column) {
    const lines = bytes.toString('latin1').split('\n');
    const prefix = Buffer.from(lines[line - 1], 'latin1').subarray(0, column - 1);
    return {line: line - 1, character: prefix.toString('utf8').length};
}

function cli(args) {
    const run = spawnSync(bolt, args, {encoding: 'utf8'});
    const match = /^[^\n]*?:(\d+):(\d+): ([^\n]+)/.exec(run.stderr);
    return {status: run.status, match};
}

try {
    const client = new Client();
    const init = await client.request('initialize', {processId: process.pid, rootUri: uri(dir), capabilities: {}});
    const caps = init.result.capabilities;
    ok(caps.documentFormattingProvider && caps.documentSymbolProvider && caps.definitionProvider && caps.hoverProvider);
    eq(caps.textDocumentSync.change, 1);
    client.notify('initialized', {});

    // 1. Diagnostics agree with the CLI on every repo source and fuzz input that is valid UTF-8.
    progress("1. Diagnostics agree with the CLI on every repo source and fuzz input that is valid UTF-8.");
    const inputs = [];
    const walk = (root, accept) => {
        for (const entry of readdirSync(root, {withFileTypes: true})) {
            const path = join(root, entry.name);
            if (entry.isDirectory()) walk(path, accept);
            else if (accept(entry.name)) inputs.push(path);
        }
    };
    walk('fuzz', name => !name.endsWith('.c') && !name.endsWith('.dict'));
    walk('corpus', name => name.endsWith('.ts'));
    walk('checksums', name => name.endsWith('.ts'));
    for (const name of readdirSync('.')) if (name.endsWith('.ts')) inputs.push(name);
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let agreed = 0, failing = 0, skipped = 0;
    const out = join(dir, 'out.wasm');
    for (const [index, input] of inputs.entries()) {
        const bytes = readFileSync(input);
        let text;
        try { text = decoder.decode(bytes); } catch { skipped++; continue; }  // JSON cannot carry invalid UTF-8
        const copy = join(dir, `parity-${index}.ts`);  // outside any bolt.project: single-file semantics
        writeFileSync(copy, bytes);
        const expected = cli([copy, out]);
        const diagnostics = await client.open(copy, text);
        if (expected.status === 0) eq(diagnostics, [], `${input}: CLI accepts, LSP reported ${JSON.stringify(diagnostics)}`);
        else {
            ok(expected.match, `${input}: CLI failed without a positioned diagnostic`);
            const [, line, column, message] = expected.match;
            eq(diagnostics.length, 1, `${input}: expected one diagnostic`);
            eq(diagnostics[0].message, message, input);
            eq(diagnostics[0].range.start, lspPosition(bytes, Number(line), Number(column)), input);
            eq(diagnostics[0].severity, 1);
            failing++;
        }
        client.notify('textDocument/didClose', {textDocument: {uri: uri(copy)}});
        agreed++;
    }
    ok(agreed >= 350, `only ${agreed} parity inputs`);

    // 2. Edits update diagnostics; UTF-16 columns past astral characters.
    progress("2. Edits update diagnostics; UTF-16 columns past astral characters.");
    const edit = join(dir, 'edit.ts');
    eq(await client.open(edit, 'export function f(x: i32): i32 {\n    return x;\n}\n'), []);
    let diags = await client.change(edit, 'export function f(x: i32): i32 {\n    /* 😀é */ return y;\n}\n');
    eq(diags.length, 1);
    eq(diags[0].message, 'unknown local');
    eq(diags[0].range, {start: {line: 1, character: 21}, end: {line: 1, character: 22}});
    eq(await client.change(edit, 'export function f(x: i32): i32 {\n    return x;\n}\n', 3), []);

    // 3. Unsaved file that does not exist on disk.
    progress("3. Unsaved file that does not exist on disk.");
    eq((await client.open(join(dir, 'never-saved.ts'), 'function g(): i32 { return h(); }'))[0].message, 'unknown function');

    // 4. Single files match the CLI: memory intrinsics need --memory in a bolt.project.
    progress("4. Single files match the CLI: memory intrinsics need --memory in a bolt.project.");
    const mem = 'export function w(a: i32, v: i32): i32 { store8(a, v); return load8(a); }\n';
    eq((await client.open(join(dir, 'mem.ts'), mem))[0].message, "expected '='");  // same as the CLI

    // 5. Projects: cross-file calls, link errors in the right file, memory, closed files from disk.
    progress("5. Projects: cross-file calls, link errors in the right file, memory, closed files from disk.");
    const proj = join(dir, 'proj');
    mkdirSync(join(proj, 'src'), {recursive: true});
    writeFileSync(join(proj, 'bolt.project'), '# test\n--memory\nsrc/a.ts\nsrc/b.ts\n');
    const a = join(proj, 'src/a.ts'), b = join(proj, 'src/b.ts');
    const aText = 'export function twice(x: i32): i32 {\n    return helper(x) + helper(x);\n}\n';
    const bText = 'function helper(v: i32): i32 {\n    store8(0, v);\n    return load8(0);\n}\n';
    writeFileSync(a, aText);
    writeFileSync(b, bText);
    const both = [uri(a), uri(b)];
    const project = async (action, ...args) => {
        const published = client.inOrder(both);
        action(...args);
        return published;
    };
    const openDoc = (path, text) => client.notify('textDocument/didOpen', {textDocument: {uri: uri(path), languageId: 'typescript', version: 1, text}});
    const changeDoc = (path, text) => client.notify('textDocument/didChange', {textDocument: {uri: uri(path), version: 9}, contentChanges: [{text}]});
    let [aDiags, bDiags] = await project(openDoc, a, aText);
    eq(aDiags, []);
    eq(bDiags, [], 'closed project file is checked from disk');
    [diags, bDiags] = await project(changeDoc, a, aText.replace('helper(x) + helper(x)', 'helper(x, 1)'));
    eq(diags[0].message, 'wrong argument count');
    eq(bDiags, []);
    const cliProject = cli(['--project', '--memory', join(dir, 'p.wasm'), a, b]);
    writeFileSync(a, aText.replace('helper(x) + helper(x)', 'helper(x, 1)'));
    const fromDisk = cli(['--project', '--memory', join(dir, 'p.wasm'), a, b]);
    eq(diags[0].range.start, lspPosition(readFileSync(a), Number(fromDisk.match[1]), Number(fromDisk.match[2])));
    eq(cliProject.status, 0);
    writeFileSync(a, aText);
    eq(await project(changeDoc, a, aText), [[], []]);
    // Duplicate across files is reported where the linker finds it.
    [aDiags, bDiags] = await project(openDoc, b, bText + 'export function twice(x: i32): i32 { return x; }\n');
    eq(aDiags, []);
    eq(bDiags[0].message, 'duplicate function');
    eq(await project(changeDoc, b, bText), [[], []]);

    // The repo's own projects are clean.
    for (const file of ['checksums/crc.ts', 'corpus/hashes/murmur3.ts', 'corpus/crypto/blake2s.ts']) {
        eq(await client.open(resolve(file), readFileSync(file, 'utf8')), [], `${file} via bolt.project`);
    }

    // 6. Formatting matches `bolt --fmt -` exactly.
    progress("6. Formatting matches `bolt --fmt -` exactly.");
    const messy = 'export   function f( x:i32 ):i32{ // keep\nlet y=x*2;return y+1;}\n';
    await client.open(join(dir, 'fmt.ts'), messy);
    const expectedFmt = spawnSync(bolt, ['--fmt', '-'], {input: messy, encoding: 'utf8'}).stdout;
    const edits = (await client.request('textDocument/formatting', {textDocument: {uri: uri(join(dir, 'fmt.ts'))},
        options: {tabSize: 4, insertSpaces: true}})).result;
    eq(edits.length, 1);
    eq(edits[0].newText, expectedFmt);
    eq(edits[0].range, {start: {line: 0, character: 0}, end: {line: 2, character: 0}});
    await client.change(join(dir, 'fmt.ts'), expectedFmt);
    eq((await client.request('textDocument/formatting', {textDocument: {uri: uri(join(dir, 'fmt.ts'))}, options: {}})).result, []);
    await client.change(join(dir, 'fmt.ts'), 'function f(): i32 { /* open');
    eq((await client.request('textDocument/formatting', {textDocument: {uri: uri(join(dir, 'fmt.ts'))}, options: {}})).result, []);

    // 7. Symbols, definition, hover.
    progress("7. Symbols, definition, hover.");
    const nav = join(dir, 'nav.ts');
    const navText = 'function add(a: i32, b: i32): i32 {\n    return a + b;\n}\n\nexport function main(n: i32): i32 {\n    let total = add(n, 1);\n    return total;\n}\n';
    await client.open(nav, navText);
    const td = {uri: uri(nav)};
    const symbols = (await client.request('textDocument/documentSymbol', {textDocument: td})).result;
    eq(symbols.map(s => [s.name, s.detail, s.kind]), [
        ['add', 'function add(a: i32, b: i32): i32', 12], ['main', 'export function main(n: i32): i32', 12]]);
    eq(symbols[1].range, {start: {line: 4, character: 0}, end: {line: 7, character: 1}});
    const at = (line, character) => ({textDocument: td, position: {line, character}});
    eq((await client.request('textDocument/definition', at(5, 17))).result,
        {uri: uri(nav), range: {start: {line: 0, character: 9}, end: {line: 0, character: 12}}});
    eq((await client.request('textDocument/definition', at(6, 12))).result.range.start, {line: 5, character: 8});
    eq((await client.request('textDocument/definition', at(1, 11))).result.range.start, {line: 0, character: 13});
    eq((await client.request('textDocument/hover', at(5, 17))).result.contents.value, '```ts\nfunction add(a: i32, b: i32): i32\n```');
    eq((await client.request('textDocument/hover', at(1, 15))).result.contents.value, '```ts\n(parameter) b: i32\n```');
    eq((await client.request('textDocument/hover', at(2, 0))).result, null);
    // Cross-file definition through bolt.project, target file closed.
    client.notify('textDocument/didClose', {textDocument: {uri: uri(b)}});
    eq((await client.request('textDocument/definition', {textDocument: {uri: uri(a)}, position: {line: 1, character: 12}})).result,
        {uri: uri(b), range: {start: {line: 0, character: 9}, end: {line: 0, character: 15}}});

    // 8. Robustness: unknown method, malformed JSON, requests after shutdown, clean exit.
    progress("8. Robustness: unknown method, malformed JSON, requests after shutdown, clean exit.");
    eq((await client.request('textDocument/rename', at(0, 10))).error.code, -32601);
    client.raw('{"jsonrpc":"2.0", nope');
    eq((await client.request('textDocument/hover', at(5, 17))).result.contents.kind, 'markdown', 'server survives bad JSON');
    eq((await client.request('shutdown')).result, null);
    eq((await client.request('textDocument/hover', at(5, 17))).error.code, -32600);
    client.notify('exit');
    eq(await client.exited, 0);

    const abrupt = new Client();
    await abrupt.request('initialize', {capabilities: {}});
    abrupt.notify('exit');
    eq(await abrupt.exited, 1, 'exit without shutdown');

    clearTimeout(watchdog);
    console.log(`PASS: ${checks} LSP checks; ${agreed} inputs give the same diagnostic as the CLI (${failing} errors, ${agreed - failing} clean; ${skipped} invalid UTF-8 skipped)`);
} finally {
    rmSync(dir, {recursive: true, force: true});
}
