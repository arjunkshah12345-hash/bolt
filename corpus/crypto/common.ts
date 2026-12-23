/* Shared helpers for the crypto corpus.
   Scratch memory (host input and output must start at or above 4096):
     256..575 message schedule, 1024..1279 constant table, 1280..1407 final-block buffer,
     1408..1471 chaining state, 1472..1535 MD5 shifts, 1536..1695 BLAKE2s sigma,
     1696..1759 BLAKE2s work vector, 1760..1887 ChaCha20 state, 1888..1951 ChaCha20 keystream. */
function rotl(x: i32, r: i32): i32 {
    return (x << r) | (x >>> (32 - r));
}

function rotr(x: i32, r: i32): i32 {
    return (x >>> r) | (x << (32 - r));
}

function be32(p: i32): i32 {
    return (load8(p) << 24) | (load8(p + 1) << 16) | (load8(p + 2) << 8) | load8(p + 3);
}

function put_be32(p: i32, v: i32): i32 {
    store8(p, v >>> 24);
    store8(p + 1, v >>> 16);
    store8(p + 2, v >>> 8);
    store8(p + 3, v);
    return 0;
}

/* Merkle-Damgard padding (MD5, SHA-1, SHA-256): copies the tail into the final-block buffer,
   appends 0x80, zeros and the 64-bit bit length, and returns the number of final blocks. */
function md_pad(p: i32, left: i32, length: i32, big: i32): i32 {
    let i = 0;
    while (i < left) {
        store8(1280 + i, load8(p + i));
        i = i + 1;
    }
    store8(1280 + i, 128);
    i = i + 1;
    let end = 64;
    if (left >= 56) {
        end = 128;
    }
    while (i < end - 8) {
        store8(1280 + i, 0);
        i = i + 1;
    }
    const lo = length << 3;
    const hi = length >>> 29;
    let r = 0;
    if (big) {
        r = put_be32(1280 + end - 8, hi);
        r = put_be32(1280 + end - 4, lo);
    } else {
        store32(1280 + end - 8, lo);
        store32(1280 + end - 4, hi);
    }
    return end >> 6;
}
