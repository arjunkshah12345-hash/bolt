/* MurmurHash3_x86_32, transcribed from SMHasher MurmurHash3.cpp (Austin Appleby, public domain).
   Hex constants written as signed decimal: c1 0xcc9e2d51, c2 0x1b873593, 0xe6546b64,
   fmix 0x85ebca6b / 0xc2b2ae35. */
export function murmur3(start: i32, length: i32, seed: i32): i32 {
    let h1 = seed;
    let p = start;
    let blocks = length >> 2;
    while (blocks > 0) {
        let k1 = load32(p);
        k1 = k1 * -862048943;
        k1 = rotl(k1, 15);
        k1 = k1 * 461845907;
        h1 = h1 ^ k1;
        h1 = rotl(h1, 13);
        h1 = h1 * 5 + -430675100;
        p = p + 4;
        blocks = blocks - 1;
    }
    const tail = length & 3;
    let k1 = 0;
    if (tail == 3) { k1 = k1 ^ (load8(p + 2) << 16); }
    if (tail >= 2) { k1 = k1 ^ (load8(p + 1) << 8); }
    if (tail >= 1) {
        k1 = k1 ^ load8(p);
        k1 = k1 * -862048943;
        k1 = rotl(k1, 15);
        k1 = k1 * 461845907;
        h1 = h1 ^ k1;
    }
    h1 = h1 ^ length;
    h1 = h1 ^ (h1 >>> 16);
    h1 = h1 * -2048144789;
    h1 = h1 ^ (h1 >>> 13);
    h1 = h1 * -1028477387;
    h1 = h1 ^ (h1 >>> 16);
    return h1;
}
