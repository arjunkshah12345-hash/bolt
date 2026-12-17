#!/usr/bin/env node
// G4 real-code corpus check: corpus/hashes/*.ts (MurmurHash3_x86_32, XXH32, lookup3 hashword,
// FNV-1a) built as a Bolt --project --memory module, compared against independent JS
// references that are themselves pinned to published test vectors.
import {execFileSync} from 'node:child_process';
import {readFileSync, readdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const bolt = process.env.BOLT || './bolt';
const mul = Math.imul, rotl = (x, r) => (x << r) | (x >>> (32 - r));
const u32 = x => x >>> 0;

function murmur3(bytes, seed) {
    let h = seed | 0, i = 0;
    const blocks = bytes.length >> 2, dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    for (; i < blocks; i++) {
        let k = dv.getUint32(i * 4, true);
        k = mul(rotl(mul(k, 0xcc9e2d51), 15), 0x1b873593);
        h = (mul(rotl(h ^ k, 13), 5) + 0xe6546b64) | 0;
    }
    const t = blocks * 4, tail = bytes.length & 3;
    let k = 0;
    if (tail === 3) k ^= bytes[t + 2] << 16;
    if (tail >= 2) k ^= bytes[t + 1] << 8;
    if (tail >= 1) { k ^= bytes[t]; h ^= mul(rotl(mul(k, 0xcc9e2d51), 15), 0x1b873593); }
    h ^= bytes.length;
    h ^= h >>> 16; h = mul(h, 0x85ebca6b); h ^= h >>> 13; h = mul(h, 0xc2b2ae35); h ^= h >>> 16;
    return u32(h);
}
function xxh32(bytes, seed) {
    const P1 = 0x9E3779B1, P2 = 0x85EBCA77, P3 = 0xC2B2AE3D, P4 = 0x27D4EB2F, P5 = 0x165667B1;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), n = bytes.length;
    const round = (acc, v) => mul(rotl((acc + mul(v, P2)) | 0, 13), P1);
    let p = 0, h;
    if (n >= 16) {
        let v1 = (seed + P1 + P2) | 0, v2 = (seed + P2) | 0, v3 = seed | 0, v4 = (seed - P1) | 0;
        for (; p + 16 <= n; p += 16) {
            v1 = round(v1, dv.getUint32(p, true)); v2 = round(v2, dv.getUint32(p + 4, true));
            v3 = round(v3, dv.getUint32(p + 8, true)); v4 = round(v4, dv.getUint32(p + 12, true));
        }
        h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) | 0;
    } else h = (seed + P5) | 0;
    h = (h + n) | 0;
    for (; p + 4 <= n; p += 4) h = mul(rotl((h + mul(dv.getUint32(p, true), P3)) | 0, 17), P4);
    for (; p < n; p++) h = mul(rotl((h + mul(bytes[p], P5)) | 0, 11), P1);
    h ^= h >>> 15; h = mul(h, P2); h ^= h >>> 13; h = mul(h, P3); h ^= h >>> 16;
    return u32(h);
}
function fnv1a(bytes) {
    let h = 0x811c9dc5;
    for (const b of bytes) h = mul(h ^ b, 16777619);
    return u32(h);
}
function hashword(words, initval) {
    let a = (0xdeadbeef + (words.length << 2) + initval) | 0, b = a, c = a, k = 0, n = words.length;
    for (; n > 3; n -= 3, k += 3) {
        a = (a + words[k]) | 0; b = (b + words[k + 1]) | 0; c = (c + words[k + 2]) | 0;
        a = (a - c) | 0; a ^= rotl(c, 4); c = (c + b) | 0;
        b = (b - a) | 0; b ^= rotl(a, 6); a = (a + c) | 0;
        c = (c - b) | 0; c ^= rotl(b, 8); b = (b + a) | 0;
        a = (a - c) | 0; a ^= rotl(c, 16); c = (c + b) | 0;
        b = (b - a) | 0; b ^= rotl(a, 19); a = (a + c) | 0;
        c = (c - b) | 0; c ^= rotl(b, 4); b = (b + a) | 0;
    }
    if (n === 0) return u32(c);
    if (n === 3) c = (c + words[k + 2]) | 0;
    if (n >= 2) b = (b + words[k + 1]) | 0;
    a = (a + words[k]) | 0;
    c ^= b; c = (c - rotl(b, 14)) | 0; a ^= c; a = (a - rotl(c, 11)) | 0;
    b ^= a; b = (b - rotl(a, 25)) | 0; c ^= b; c = (c - rotl(b, 16)) | 0;
    a ^= c; a = (a - rotl(c, 4)) | 0; b ^= a; b = (b - rotl(a, 14)) | 0;
    c ^= b; c = (c - rotl(b, 24)) | 0;
    return u32(c);
}

// Published vectors pin the references (lookup3 hashword has none in common use; it is
// cross-checked against hashlittle-independent JS above and the Bolt build below).
const s = text => new Uint8Array(Buffer.from(text));
assert.equal(murmur3(s(''), 0), 0);
assert.equal(murmur3(s(''), 1), 0x514E28B7);
assert.equal(murmur3(s('The quick brown fox jumps over the lazy dog'), 0), 0x2e4ff723);
assert.equal(xxh32(s(''), 0), 0x02CC5D05);
assert.equal(xxh32(s('a'), 0), 0x550D7456);
assert.equal(xxh32(s('abc'), 0), 0x32D153FF);
assert.equal(xxh32(s('Nobody inspects the spammish repetition'), 0), 0xE2293B2F);
assert.equal(fnv1a(s('')), 0x811c9dc5);
assert.equal(fnv1a(s('a')), 0xe40c292c);
assert.equal(fnv1a(s('foobar')), 0xbf9cf968);

const dir = mkdtempSync(join(tmpdir(), 'bolt-hashes-'));
try {
    const files = readdirSync('corpus/hashes').filter(f => f.endsWith('.ts')).sort().map(f => join('corpus/hashes', f));
    const out = join(dir, 'hashes.wasm');
    execFileSync(bolt, ['--project', '--memory', out, ...files], {stdio: ['ignore', 'ignore', 'inherit']});
    const {memory, murmur3: wm, xxhash32: wx, hashword: wh, fnv1a: wf} = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(out))).exports;
    if (memory.buffer.byteLength < 1 << 20) memory.grow(((1 << 20) - memory.buffer.byteLength) >> 16);
    const base = 4096;
    let seed = 0x1234567, checked = 0;
    const rand = () => (seed = (mul(seed, 1103515245) + 12345) | 0) >>> 8 & 255;
    const lengths = [0, 1, 2, 3, 4, 5, 7, 8, 15, 16, 17, 31, 32, 33, 63, 64, 100, 255, 256, 1000, 4096, 65536];
    for (const len of lengths) {
        for (const hashSeed of [0, 1, -1, 0x9747b28c | 0]) {
            const bytes = new Uint8Array(memory.buffer, base, len);
            for (let i = 0; i < len; i++) bytes[i] = rand();
            const copy = bytes.slice();
            assert.equal(u32(wm(base, len, hashSeed)), murmur3(copy, hashSeed), `murmur3 len=${len}`);
            assert.equal(u32(wx(base, len, hashSeed)), xxh32(copy, hashSeed), `xxh32 len=${len}`);
            assert.equal(u32(wf(base, len)), fnv1a(copy), `fnv1a len=${len}`);
            const words = len >> 2, view = new Uint32Array(memory.buffer, base, words);
            assert.equal(u32(wh(base, words, hashSeed)), hashword(Array.from(view, x => x | 0), hashSeed), `hashword words=${words}`);
            checked += 4;
        }
    }
    // The text vectors through the compiled module too.
    const put = text => { const b = s(text); new Uint8Array(memory.buffer, base, b.length).set(b); return b.length; };
    assert.equal(u32(wm(base, put('The quick brown fox jumps over the lazy dog'), 0)), 0x2e4ff723);
    assert.equal(u32(wx(base, put('Nobody inspects the spammish repetition'), 0)), 0xE2293B2F);
    assert.equal(u32(wf(base, put('foobar'))), 0xbf9cf968);
    console.log(`hashes corpus: ${files.length} files, ${checked} randomized comparisons + published vectors: ok`);
} finally {
    rmSync(dir, {recursive: true, force: true});
}
