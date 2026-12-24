/* Runtime driver for the crypto corpus: link after corpus/crypto/*.ts with --project --memory.
   Each bench fills `length` bytes at 8192 with an xorshift stream, runs the primitive `rounds`
   times (feeding the previous output back into the input) and folds the output into one i32,
   so the same result can be checked on the Wasm and native paths. Idempotent per call. */
function fill(length: i32, seed: i32): i32 {
    let x = seed | 1;
    let i = 0;
    while (i < length) {
        x = x ^ (x << 13);
        x = x ^ (x >>> 17);
        x = x ^ (x << 5);
        store8(8192 + i, x);
        i = i + 1;
    }
    return x;
}

function fold(p: i32, bytes: i32): i32 {
    let h = -2128831035;
    let i = 0;
    while (i < bytes) {
        h = (h ^ load8(p + i)) * 16777619;
        i = i + 1;
    }
    return h;
}

function feed(bytes: i32): i32 {
    let i = 0;
    while (i < bytes) {
        store8(8192 + i, load8(4096 + i));
        i = i + 1;
    }
    return 0;
}

export function benchSha256(length: i32, rounds: i32): i32 {
    let r = fill(length, 1) & 0;
    while (r < rounds) { r = r + 1 + (sha256(8192, length, 4096) & 0) + feed(32); }
    return fold(4096, 32);
}

export function benchSha1(length: i32, rounds: i32): i32 {
    let r = fill(length, 2) & 0;
    while (r < rounds) { r = r + 1 + (sha1(8192, length, 4096) & 0) + feed(20); }
    return fold(4096, 20);
}

export function benchMd5(length: i32, rounds: i32): i32 {
    let r = fill(length, 3) & 0;
    while (r < rounds) { r = r + 1 + (md5(8192, length, 4096) & 0) + feed(16); }
    return fold(4096, 16);
}

export function benchBlake2s(length: i32, rounds: i32): i32 {
    let r = fill(length, 4) & 0;
    while (r < rounds) { r = r + 1 + (blake2s(8192, length, 4096) & 0) + feed(32); }
    return fold(4096, 32);
}

export function benchChacha20(length: i32, rounds: i32): i32 {
    let i = fill(length, 5) & 0;
    while (i < 44) { store8(2048 + i, i * 7 + 1); i = i + 1; }
    let r = 0;
    while (r < rounds) { r = r + 1 + (chacha20_xor(2048, r, 2112, 8192, length, 8192) & 0); }
    return fold(8192, length);
}
