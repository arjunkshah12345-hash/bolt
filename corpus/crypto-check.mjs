// Crypto corpus (SHA-256, SHA-1, MD5, BLAKE2s-256, ChaCha20) built as one Bolt --project --memory
// module, checked against published RFC/FIPS vectors and against node:crypto (OpenSSL) on random
// inputs at every length around the 64-byte block and padding boundaries, plus 1 MiB.
import {execFileSync} from 'node:child_process';
import {createCipheriv, createHash, randomBytes} from 'node:crypto';
import {mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import assert from 'node:assert/strict';

const bolt = resolve(process.env.BOLT ?? './bolt');
const dir = mkdtempSync(join(tmpdir(), 'bolt-crypto-'));
const hex = bytes => Buffer.from(bytes).toString('hex');
try {
    const files = readdirSync('corpus/crypto').filter(f => f.endsWith('.ts')).sort().map(f => join('corpus/crypto', f));
    const out = join(dir, 'crypto.wasm');
    execFileSync(bolt, ['--project', '--memory', out, ...files], {stdio: ['ignore', 'ignore', 'inherit']});
    const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(out))).exports;
    const {memory} = wasm;
    const need = 4 << 20;
    if (memory.buffer.byteLength < need) memory.grow((need - memory.buffer.byteLength) >> 16);
    // Key and nonce sit in 2048..2111, above the corpus scratch (below 1952) and below the input.
    const IN = 4096, OUT = 4096 + (2 << 20), KEY = 2048, NONCE = 2112;
    const mem = () => new Uint8Array(memory.buffer);
    const digest = (fn, data, size) => {
        mem().set(data, IN);
        wasm[fn](IN, data.length, OUT);
        return hex(mem().slice(OUT, OUT + size));
    };
    const algorithms = [['sha256', 'sha256', 32], ['sha1', 'sha1', 20], ['md5', 'md5', 16], ['blake2s', 'blake2s256', 32]];

    // Published vectors.
    const text = s => Buffer.from(s, 'latin1');
    const vectors = [
        ['sha256', '', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
        ['sha256', 'abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
        ['sha256', 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
        ['sha1', 'abc', 'a9993e364706816aba3e25717850c26c9cd0d89d'],
        ['sha1', 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '84983e441c3bd26ebaae4aa1f95129e5e54670f1'],
        ['md5', '', 'd41d8cd98f00b204e9800998ecf8427e'],
        ['md5', 'abc', '900150983cd24fb0d6963f7d28e17f72'],
        ['md5', '12345678901234567890123456789012345678901234567890123456789012345678901234567890', '57edf4a22be3c955ac49da2e2107b67a'],
        ['blake2s', 'abc', '508c5e8c327c14e2e1a72ba34eeb452f37458b209ed63a294d999b4c86675982'],
    ];
    for (const [fn, message, expected] of vectors) {
        const size = algorithms.find(a => a[0] === fn)[2];
        assert.equal(digest(fn, text(message), size), expected, `${fn}(${JSON.stringify(message)})`);
    }
    // RFC 8439 2.3.2 block test vector.
    const rfcKey = Buffer.from([...Array(32).keys()]);
    const rfcNonce = Buffer.from('000000090000004a00000000', 'hex');
    mem().set(rfcKey, KEY);
    mem().set(rfcNonce, NONCE);
    wasm.chacha20_block(KEY, 1, NONCE, OUT);
    assert.equal(hex(mem().slice(OUT, OUT + 64)),
        '10f1e7e4d13b5915500fdd1fa32071c4c7d1f4c733c068030422aa9ac3d46c4e' +
        'd2826446079faa0914c2d705d98b02a2b5129cd1de164eb9cbd083e8a2503c4e');
    let checked = vectors.length + 1;

    // Random inputs against OpenSSL.
    const lengths = [];
    for (let n = 0; n <= 200; n++) lengths.push(n);
    lengths.push(255, 256, 1000, 4095, 4096, 65536, 1 << 20);
    for (const length of lengths) {
        const data = randomBytes(length);
        for (const [fn, node, size] of algorithms) {
            assert.equal(digest(fn, data, size), createHash(node).update(data).digest('hex'), `${fn} length ${length}`);
            checked++;
        }
        const key = randomBytes(32), nonce = randomBytes(12), counter = (Math.random() * 2 ** 31) | 0;
        mem().set(key, KEY);
        mem().set(nonce, NONCE);
        mem().set(data, IN);
        wasm.chacha20_xor(KEY, counter, NONCE, IN, length, OUT);
        const iv = Buffer.alloc(16);
        iv.writeUInt32LE(counter, 0);
        nonce.copy(iv, 4);
        const expected = createCipheriv('chacha20', key, iv).update(data);
        const got = mem().slice(OUT, OUT + length);
        const first = got.findIndex((b, i) => b !== expected[i]);
        assert.equal(first, -1, `chacha20 length ${length}: first difference at byte ${first}`);
        checked++;
    }
    const bytes = files.reduce((sum, f) => sum + readFileSync(f).length, 0);
    console.log(`crypto corpus: ${files.length} files, ${bytes} bytes, ${checked} checks against published vectors and OpenSSL: ok`);
} finally {
    rmSync(dir, {recursive: true, force: true});
}
