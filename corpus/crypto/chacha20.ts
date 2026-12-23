/* ChaCha20 block function and stream cipher, RFC 8439 section 2.3-2.4 (32-bit counter,
   96-bit nonce). Keys and nonces are read little-endian from memory. */
function chacha_quarter(a: i32, b: i32, c: i32, d: i32): i32 {
    store32(a, load32(a) + load32(b));
    store32(d, rotl(load32(d) ^ load32(a), 16));
    store32(c, load32(c) + load32(d));
    store32(b, rotl(load32(b) ^ load32(c), 12));
    store32(a, load32(a) + load32(b));
    store32(d, rotl(load32(d) ^ load32(a), 8));
    store32(c, load32(c) + load32(d));
    store32(b, rotl(load32(b) ^ load32(c), 7));
    return 0;
}

/* Writes the 64-byte keystream block for (key, counter, nonce) at out. */
export function chacha20_block(key: i32, counter: i32, nonce: i32, out: i32): i32 {
    store32(1824, 1634760805);
    store32(1828, 857760878);
    store32(1832, 2036477234);
    store32(1836, 1797285236);
    let i = 0;
    while (i < 8) {
        store32(1840 + i * 4, load32(key + i * 4));
        i = i + 1;
    }
    store32(1872, counter);
    store32(1876, load32(nonce));
    store32(1880, load32(nonce + 4));
    store32(1884, load32(nonce + 8));
    i = 0;
    while (i < 16) {
        store32(1760 + i * 4, load32(1824 + i * 4));
        i = i + 1;
    }
    let r = 0;
    let round = 0;
    while (round < 10) {
        r = chacha_quarter(1760, 1776, 1792, 1808);
        r = chacha_quarter(1764, 1780, 1796, 1812);
        r = chacha_quarter(1768, 1784, 1800, 1816);
        r = chacha_quarter(1772, 1788, 1804, 1820);
        r = chacha_quarter(1760, 1780, 1800, 1820);
        r = chacha_quarter(1764, 1784, 1804, 1808);
        r = chacha_quarter(1768, 1788, 1792, 1812);
        r = chacha_quarter(1772, 1776, 1796, 1816);
        round = round + 1;
    }
    i = 0;
    while (i < 16) {
        store32(out + i * 4, load32(1760 + i * 4) + load32(1824 + i * 4));
        i = i + 1;
    }
    return r;
}

/* Encrypts or decrypts length bytes from input to out, starting at block counter. */
export function chacha20_xor(key: i32, counter: i32, nonce: i32, input: i32, length: i32, out: i32): i32 {
    let done = 0;
    let block = counter;
    let r = 0;
    while (done < length) {
        r = chacha20_block(key, block, nonce, 1888);
        let j = 0;
        let n = length - done;
        if (n > 64) {
            n = 64;
        }
        while (j < n) {
            store8(out + done + j, load8(input + done + j) ^ load8(1888 + j));
            j = j + 1;
        }
        block = block + 1;
        done = done + 64;
    }
    return r;
}
