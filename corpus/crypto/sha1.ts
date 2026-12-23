/* SHA-1, FIPS 180-4 section 6.1 (broken for collision resistance; kept as a real-code kernel).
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
