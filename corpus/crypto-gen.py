# Generates corpus/crypto/ (constant tables computed from their definitions). Usage: python3 corpus/crypto-gen.py corpus/crypto
import math, sys, os
out = sys.argv[1]
def primes(n):
    p=[];k=2
    while len(p)<n:
        if all(k%q for q in p): p.append(k)
        k+=1
    return p
def cbrt_frac(p):
    x=int(round(p**(1/3)*2**32))
    while x**3 > p*2**96: x-=1
    while (x+1)**3 <= p*2**96: x+=1
    return x & 0xffffffff
def sqrt_frac(p): return math.isqrt(p*2**64) & 0xffffffff
K=[cbrt_frac(p) for p in primes(64)]
H=[sqrt_frac(p) for p in primes(8)]
T=[int(abs(math.sin(i+1))*2**32)&0xffffffff for i in range(64)]
S=[7,12,17,22]*4+[5,9,14,20]*4+[4,11,16,23]*4+[6,10,15,21]*4
SIGMA=[[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15],[14,10,4,8,9,15,13,6,1,12,0,2,11,7,5,3],
[11,8,12,0,5,2,15,13,10,14,3,6,7,1,9,4],[7,9,3,1,13,12,11,14,2,6,5,10,4,0,15,8],
[9,0,5,7,2,4,10,15,14,1,11,12,6,8,3,13],[2,12,6,10,0,11,8,3,4,13,7,5,15,14,1,9],
[12,5,1,15,14,13,4,10,0,7,6,3,9,2,8,11],[13,11,7,14,12,1,3,9,5,0,15,4,8,6,2,10],
[6,15,14,9,11,3,0,8,12,2,13,7,1,4,10,5],[10,2,8,4,7,6,1,5,15,11,9,14,3,12,13,0]]
def words(base, vals, per=4, indent='    '):
    return ''.join(f'{indent}store32({base + i*4}, {v});\n' for i, v in enumerate(vals))
def bytes_(base, vals, indent='    '):
    return ''.join(f'{indent}store8({base + i}, {v});\n' for i, v in enumerate(vals))
MAP = '''   Scratch memory (host input and output must start at or above 4096):
     256..575 message schedule, 1024..1279 constant table, 1280..1407 final-block buffer,
     1408..1471 chaining state, 1472..1535 MD5 shifts, 1536..1695 BLAKE2s sigma,
     1696..1759 BLAKE2s work vector, 1760..1887 ChaCha20 state, 1888..1951 ChaCha20 keystream. */'''
files = {}
files['common.ts'] = f'''/* Shared helpers for the crypto corpus.
{MAP}
function rotl(x: i32, r: i32): i32 {{
    return (x << r) | (x >>> (32 - r));
}}

function rotr(x: i32, r: i32): i32 {{
    return (x >>> r) | (x << (32 - r));
}}

function be32(p: i32): i32 {{
    return (load8(p) << 24) | (load8(p + 1) << 16) | (load8(p + 2) << 8) | load8(p + 3);
}}

function put_be32(p: i32, v: i32): i32 {{
    store8(p, v >>> 24);
    store8(p + 1, v >>> 16);
    store8(p + 2, v >>> 8);
    store8(p + 3, v);
    return 0;
}}

/* Merkle-Damgard padding (MD5, SHA-1, SHA-256): copies the tail into the final-block buffer,
   appends 0x80, zeros and the 64-bit bit length, and returns the number of final blocks. */
function md_pad(p: i32, left: i32, length: i32, big: i32): i32 {{
    let i = 0;
    while (i < left) {{
        store8(1280 + i, load8(p + i));
        i = i + 1;
    }}
    store8(1280 + i, 128);
    i = i + 1;
    let end = 64;
    if (left >= 56) {{
        end = 128;
    }}
    while (i < end - 8) {{
        store8(1280 + i, 0);
        i = i + 1;
    }}
    const lo = length << 3;
    const hi = length >>> 29;
    let r = 0;
    if (big) {{
        r = put_be32(1280 + end - 8, hi);
        r = put_be32(1280 + end - 4, lo);
    }} else {{
        store32(1280 + end - 8, lo);
        store32(1280 + end - 4, hi);
    }}
    return end >> 6;
}}
'''
files['sha256.ts'] = f'''/* SHA-256, FIPS 180-4 section 6.2. Constants generated from their definitions (cube and square
   roots of the first primes). sha256(input, length, out) writes the 32-byte digest at out. */
function sha256_init(): i32 {{
{words(1024, K)}{words(1408, H)}    return 0;
}}

function sha256_block(p: i32): i32 {{
    let i = 0;
    while (i < 16) {{
        store32(256 + i * 4, be32(p + i * 4));
        i = i + 1;
    }}
    while (i < 64) {{
        const w15 = load32(256 + (i - 15) * 4);
        const w2 = load32(256 + (i - 2) * 4);
        const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
        const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
        store32(256 + i * 4, load32(256 + (i - 16) * 4) + s0 + load32(256 + (i - 7) * 4) + s1);
        i = i + 1;
    }}
    let a = load32(1408);
    let b = load32(1412);
    let c = load32(1416);
    let d = load32(1420);
    let e = load32(1424);
    let f = load32(1428);
    let g = load32(1432);
    let h = load32(1436);
    i = 0;
    while (i < 64) {{
        const e1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = h + e1 + ch + load32(1024 + i * 4) + load32(256 + i * 4);
        const a0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        h = g;
        g = f;
        f = e;
        e = d + t1;
        d = c;
        c = b;
        b = a;
        a = t1 + a0 + maj;
        i = i + 1;
    }}
    store32(1408, load32(1408) + a);
    store32(1412, load32(1412) + b);
    store32(1416, load32(1416) + c);
    store32(1420, load32(1420) + d);
    store32(1424, load32(1424) + e);
    store32(1428, load32(1428) + f);
    store32(1432, load32(1432) + g);
    store32(1436, load32(1436) + h);
    return 0;
}}

export function sha256(input: i32, length: i32, out: i32): i32 {{
    let r = sha256_init();
    let p = input;
    let left = length;
    while (left >= 64) {{
        r = sha256_block(p);
        p = p + 64;
        left = left - 64;
    }}
    const blocks = md_pad(p, left, length, 1);
    r = sha256_block(1280);
    if (blocks == 2) {{
        r = sha256_block(1344);
    }}
    let i = 0;
    while (i < 8) {{
        r = put_be32(out + i * 4, load32(1408 + i * 4));
        i = i + 1;
    }}
    return r;
}}
'''
files['sha1.ts'] = '''/* SHA-1, FIPS 180-4 section 6.1 (broken for collision resistance; kept as a real-code kernel).
   sha1(input, length, out) writes the 20-byte digest at out. */
function sha1_block(p: i32): i32 {
    let i = 0;
    while (i < 16) {
        store32(256 + i * 4, be32(p + i * 4));
        i = i + 1;
    }
    while (i < 80) {
        const x = load32(256 + (i - 3) * 4) ^ load32(256 + (i - 8) * 4) ^ load32(256 + (i - 14) * 4) ^ load32(256 + (i - 16) * 4);
        store32(256 + i * 4, rotl(x, 1));
        i = i + 1;
    }
    let a = load32(1408);
    let b = load32(1412);
    let c = load32(1416);
    let d = load32(1420);
    let e = load32(1424);
    i = 0;
    while (i < 80) {
        let f = b ^ c ^ d;
        let k = 3395469782;
        if (i < 20) {
            f = (b & c) | (~b & d);
            k = 1518500249;
        } else {
            if (i < 40) {
                k = 1859775393;
            } else {
                if (i < 60) {
                    f = (b & c) | (b & d) | (c & d);
                    k = 2400959708;
                }
            }
        }
        const temp = rotl(a, 5) + f + e + k + load32(256 + i * 4);
        e = d;
        d = c;
        c = rotl(b, 30);
        b = a;
        a = temp;
        i = i + 1;
    }
    store32(1408, load32(1408) + a);
    store32(1412, load32(1412) + b);
    store32(1416, load32(1416) + c);
    store32(1420, load32(1420) + d);
    store32(1424, load32(1424) + e);
    return 0;
}

export function sha1(input: i32, length: i32, out: i32): i32 {
    store32(1408, 1732584193);
    store32(1412, 4023233417);
    store32(1416, 2562383102);
    store32(1420, 271733878);
    store32(1424, 3285377520);
    let r = 0;
    let p = input;
    let left = length;
    while (left >= 64) {
        r = sha1_block(p);
        p = p + 64;
        left = left - 64;
    }
    const blocks = md_pad(p, left, length, 1);
    r = sha1_block(1280);
    if (blocks == 2) {
        r = sha1_block(1344);
    }
    let i = 0;
    while (i < 5) {
        r = put_be32(out + i * 4, load32(1408 + i * 4));
        i = i + 1;
    }
    return r;
}
'''
files['md5.ts'] = f'''/* MD5, RFC 1321 (broken for collision resistance; kept as a real-code kernel). The sine table is
   generated from its definition, floor(abs(sin(i + 1)) * 2^32). md5(input, length, out) writes
   the 16-byte digest at out. */
function md5_init(): i32 {{
{words(1024, T)}{bytes_(1472, S)}    store32(1408, 1732584193);
    store32(1412, 4023233417);
    store32(1416, 2562383102);
    store32(1420, 271733878);
    return 0;
}}

function md5_block(p: i32): i32 {{
    let a = load32(1408);
    let b = load32(1412);
    let c = load32(1416);
    let d = load32(1420);
    let i = 0;
    while (i < 64) {{
        let f = c ^ (b | ~d);
        let g = (7 * i) & 15;
        if (i < 16) {{
            f = (b & c) | (~b & d);
            g = i;
        }} else {{
            if (i < 32) {{
                f = (d & b) | (~d & c);
                g = (5 * i + 1) & 15;
            }} else {{
                if (i < 48) {{
                    f = b ^ c ^ d;
                    g = (3 * i + 5) & 15;
                }}
            }}
        }}
        const rotated = rotl(a + f + load32(1024 + i * 4) + load32(p + g * 4), load8(1472 + i));
        a = d;
        d = c;
        c = b;
        b = b + rotated;
        i = i + 1;
    }}
    store32(1408, load32(1408) + a);
    store32(1412, load32(1412) + b);
    store32(1416, load32(1416) + c);
    store32(1420, load32(1420) + d);
    return 0;
}}

export function md5(input: i32, length: i32, out: i32): i32 {{
    let r = md5_init();
    let p = input;
    let left = length;
    while (left >= 64) {{
        r = md5_block(p);
        p = p + 64;
        left = left - 64;
    }}
    const blocks = md_pad(p, left, length, 0);
    r = md5_block(1280);
    if (blocks == 2) {{
        r = md5_block(1344);
    }}
    let i = 0;
    while (i < 4) {{
        store32(out + i * 4, load32(1408 + i * 4));
        i = i + 1;
    }}
    return r;
}}
'''
sig = [x for row in SIGMA for x in row]
V = lambda k: 1696 + 4*k
def g(a,b,c,d,s):
    return f'        r = b2s_g({V(a)}, {V(b)}, {V(c)}, {V(d)}, b2s_word(m, s + {s}), b2s_word(m, s + {s+1}));\n'
rounds = ''.join([g(0,4,8,12,0),g(1,5,9,13,2),g(2,6,10,14,4),g(3,7,11,15,6),
                  g(0,5,10,15,8),g(1,6,11,12,10),g(2,7,8,13,12),g(3,4,9,14,14)])
files['blake2s.ts'] = f'''/* BLAKE2s-256, unkeyed, RFC 7693. The IV is the SHA-256 initial hash value.
   blake2s(input, length, out) writes the 32-byte digest at out (inputs below 4 GiB). */
function b2s_init(): i32 {{
{words(1024, H)}{bytes_(1536, sig)}    let i = 0;
    while (i < 8) {{
        store32(1408 + i * 4, load32(1024 + i * 4));
        i = i + 1;
    }}
    store32(1408, load32(1408) ^ 16842784);
    return 0;
}}

/* Mixing function G on four words of the work vector, addressed by byte offset. */
function b2s_g(a: i32, b: i32, c: i32, d: i32, x: i32, y: i32): i32 {{
    store32(a, load32(a) + load32(b) + x);
    store32(d, rotr(load32(d) ^ load32(a), 16));
    store32(c, load32(c) + load32(d));
    store32(b, rotr(load32(b) ^ load32(c), 12));
    store32(a, load32(a) + load32(b) + y);
    store32(d, rotr(load32(d) ^ load32(a), 8));
    store32(c, load32(c) + load32(d));
    store32(b, rotr(load32(b) ^ load32(c), 7));
    return 0;
}}

function b2s_word(m: i32, s: i32): i32 {{
    return load32(m + load8(s) * 4);
}}

function b2s_compress(m: i32, t: i32, last: i32): i32 {{
    let i = 0;
    while (i < 8) {{
        store32(1696 + i * 4, load32(1408 + i * 4));
        store32(1728 + i * 4, load32(1024 + i * 4));
        i = i + 1;
    }}
    store32(1744, load32(1744) ^ t);
    if (last) {{
        store32(1752, ~load32(1752));
    }}
    let r = 0;
    let round = 0;
    while (round < 10) {{
        const s = 1536 + round * 16;
{rounds}        round = round + 1;
    }}
    i = 0;
    while (i < 8) {{
        store32(1408 + i * 4, load32(1408 + i * 4) ^ load32(1696 + i * 4) ^ load32(1728 + i * 4));
        i = i + 1;
    }}
    return r;
}}

export function blake2s(input: i32, length: i32, out: i32): i32 {{
    let r = b2s_init();
    let p = input;
    let left = length;
    let t = 0;
    while (left > 64) {{
        t = t + 64;
        r = b2s_compress(p, t, 0);
        p = p + 64;
        left = left - 64;
    }}
    let i = 0;
    while (i < 64) {{
        let byte = 0;
        if (i < left) {{
            byte = load8(p + i);
        }}
        store8(1280 + i, byte);
        i = i + 1;
    }}
    r = b2s_compress(1280, length, 1);
    i = 0;
    while (i < 8) {{
        store32(out + i * 4, load32(1408 + i * 4));
        i = i + 1;
    }}
    return r;
}}
'''
X = lambda k: 1760 + 4*k
def qr(a,b,c,d): return f'        r = chacha_quarter({X(a)}, {X(b)}, {X(c)}, {X(d)});\n'
dr = ''.join([qr(0,4,8,12),qr(1,5,9,13),qr(2,6,10,14),qr(3,7,11,15),qr(0,5,10,15),qr(1,6,11,12),qr(2,7,8,13),qr(3,4,9,14)])
files['chacha20.ts'] = f'''/* ChaCha20 block function and stream cipher, RFC 8439 section 2.3-2.4 (32-bit counter,
   96-bit nonce). Keys and nonces are read little-endian from memory. */
function chacha_quarter(a: i32, b: i32, c: i32, d: i32): i32 {{
    store32(a, load32(a) + load32(b));
    store32(d, rotl(load32(d) ^ load32(a), 16));
    store32(c, load32(c) + load32(d));
    store32(b, rotl(load32(b) ^ load32(c), 12));
    store32(a, load32(a) + load32(b));
    store32(d, rotl(load32(d) ^ load32(a), 8));
    store32(c, load32(c) + load32(d));
    store32(b, rotl(load32(b) ^ load32(c), 7));
    return 0;
}}

/* Writes the 64-byte keystream block for (key, counter, nonce) at out. */
export function chacha20_block(key: i32, counter: i32, nonce: i32, out: i32): i32 {{
    store32(1824, 1634760805);
    store32(1828, 857760878);
    store32(1832, 2036477234);
    store32(1836, 1797285236);
    let i = 0;
    while (i < 8) {{
        store32(1840 + i * 4, load32(key + i * 4));
        i = i + 1;
    }}
    store32(1872, counter);
    store32(1876, load32(nonce));
    store32(1880, load32(nonce + 4));
    store32(1884, load32(nonce + 8));
    i = 0;
    while (i < 16) {{
        store32(1760 + i * 4, load32(1824 + i * 4));
        i = i + 1;
    }}
    let r = 0;
    let round = 0;
    while (round < 10) {{
{dr}        round = round + 1;
    }}
    i = 0;
    while (i < 16) {{
        store32(out + i * 4, load32(1760 + i * 4) + load32(1824 + i * 4));
        i = i + 1;
    }}
    return r;
}}

/* Encrypts or decrypts length bytes from input to out, starting at block counter. */
export function chacha20_xor(key: i32, counter: i32, nonce: i32, input: i32, length: i32, out: i32): i32 {{
    let done = 0;
    let block = counter;
    let r = 0;
    while (done < length) {{
        r = chacha20_block(key, block, nonce, 1888);
        let j = 0;
        let n = length - done;
        if (n > 64) {{
            n = 64;
        }}
        while (j < n) {{
            store8(out + done + j, load8(input + done + j) ^ load8(1888 + j));
            j = j + 1;
        }}
        block = block + 1;
        done = done + 64;
    }}
    return r;
}}
'''
os.makedirs(out, exist_ok=True)
for name, text in files.items():
    open(os.path.join(out, name), 'w').write(text)
open(os.path.join(out, 'bolt.project'), 'w').write('# Sources for `bolt --project`; also read by `bolt --lsp`.\n--memory\n' + '\n'.join(sorted(files)) + '\n')
print('wrote', sorted(files))
