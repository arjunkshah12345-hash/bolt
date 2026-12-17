/* XXH32, transcribed from the xxHash specification (doc/xxhash_spec.md, Yann Collet, BSD-2-Clause).
   PRIME32_1 0x9E3779B1, _2 0x85EBCA77, _3 0xC2B2AE3D, _4 0x27D4EB2F, _5 0x165667B1. */
function xxround(acc: i32, input: i32): i32 {
    return rotl(acc + input * -2048144777, 13) * -1640531535;
}

export function xxhash32(start: i32, length: i32, seed: i32): i32 {
    let p = start;
    let remaining = length;
    let h = 0;
    if (remaining >= 16) {
        let v1 = seed + -1640531535 + -2048144777;
        let v2 = seed + -2048144777;
        let v3 = seed;
        let v4 = seed - -1640531535;
        while (remaining >= 16) {
            v1 = xxround(v1, load32(p));
            v2 = xxround(v2, load32(p + 4));
            v3 = xxround(v3, load32(p + 8));
            v4 = xxround(v4, load32(p + 12));
            p = p + 16;
            remaining = remaining - 16;
        }
        h = rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18);
    } else {
        h = seed + 374761393;
    }
    h = h + length;
    while (remaining >= 4) {
        h = h + load32(p) * -1028477379;
        h = rotl(h, 17) * 668265263;
        p = p + 4;
        remaining = remaining - 4;
    }
    while (remaining > 0) {
        h = h + load8(p) * 374761393;
        h = rotl(h, 11) * -1640531535;
        p = p + 1;
        remaining = remaining - 1;
    }
    h = h ^ (h >>> 15);
    h = h * -2048144777;
    h = h ^ (h >>> 13);
    h = h * -1028477379;
    h = h ^ (h >>> 16);
    return h;
}
