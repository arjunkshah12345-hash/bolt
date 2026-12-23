/* SHA-256, FIPS 180-4 section 6.2. Constants generated from their definitions (cube and square
   roots of the first primes). sha256(input, length, out) writes the 32-byte digest at out. */
function sha256_init(): i32 {
    store32(1024, 1116352408);
    store32(1028, 1899447441);
    store32(1032, 3049323471);
    store32(1036, 3921009573);
    store32(1040, 961987163);
    store32(1044, 1508970993);
    store32(1048, 2453635748);
    store32(1052, 2870763221);
    store32(1056, 3624381080);
    store32(1060, 310598401);
    store32(1064, 607225278);
    store32(1068, 1426881987);
    store32(1072, 1925078388);
    store32(1076, 2162078206);
    store32(1080, 2614888103);
    store32(1084, 3248222580);
    store32(1088, 3835390401);
    store32(1092, 4022224774);
    store32(1096, 264347078);
    store32(1100, 604807628);
    store32(1104, 770255983);
    store32(1108, 1249150122);
    store32(1112, 1555081692);
    store32(1116, 1996064986);
    store32(1120, 2554220882);
    store32(1124, 2821834349);
    store32(1128, 2952996808);
    store32(1132, 3210313671);
    store32(1136, 3336571891);
    store32(1140, 3584528711);
    store32(1144, 113926993);
    store32(1148, 338241895);
    store32(1152, 666307205);
    store32(1156, 773529912);
    store32(1160, 1294757372);
    store32(1164, 1396182291);
    store32(1168, 1695183700);
    store32(1172, 1986661051);
    store32(1176, 2177026350);
    store32(1180, 2456956037);
    store32(1184, 2730485921);
    store32(1188, 2820302411);
    store32(1192, 3259730800);
    store32(1196, 3345764771);
    store32(1200, 3516065817);
    store32(1204, 3600352804);
    store32(1208, 4094571909);
    store32(1212, 275423344);
    store32(1216, 430227734);
    store32(1220, 506948616);
    store32(1224, 659060556);
    store32(1228, 883997877);
    store32(1232, 958139571);
    store32(1236, 1322822218);
    store32(1240, 1537002063);
    store32(1244, 1747873779);
    store32(1248, 1955562222);
    store32(1252, 2024104815);
    store32(1256, 2227730452);
    store32(1260, 2361852424);
    store32(1264, 2428436474);
    store32(1268, 2756734187);
    store32(1272, 3204031479);
    store32(1276, 3329325298);
    store32(1408, 1779033703);
    store32(1412, 3144134277);
    store32(1416, 1013904242);
    store32(1420, 2773480762);
    store32(1424, 1359893119);
    store32(1428, 2600822924);
    store32(1432, 528734635);
    store32(1436, 1541459225);
    return 0;
}

function sha256_block(p: i32): i32 {
    let i = 0;
    while (i < 16) {
        store32(256 + i * 4, be32(p + i * 4));
        i = i + 1;
    }
    while (i < 64) {
        const w15 = load32(256 + (i - 15) * 4);
        const w2 = load32(256 + (i - 2) * 4);
        const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
        const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
        store32(256 + i * 4, load32(256 + (i - 16) * 4) + s0 + load32(256 + (i - 7) * 4) + s1);
        i = i + 1;
    }
    let a = load32(1408);
    let b = load32(1412);
    let c = load32(1416);
    let d = load32(1420);
    let e = load32(1424);
    let f = load32(1428);
    let g = load32(1432);
    let h = load32(1436);
    i = 0;
    while (i < 64) {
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
    }
    store32(1408, load32(1408) + a);
    store32(1412, load32(1412) + b);
    store32(1416, load32(1416) + c);
    store32(1420, load32(1420) + d);
    store32(1424, load32(1424) + e);
    store32(1428, load32(1428) + f);
    store32(1432, load32(1432) + g);
    store32(1436, load32(1436) + h);
    return 0;
}

export function sha256(input: i32, length: i32, out: i32): i32 {
    let r = sha256_init();
    let p = input;
    let left = length;
    while (left >= 64) {
        r = sha256_block(p);
        p = p + 64;
        left = left - 64;
    }
    const blocks = md_pad(p, left, length, 1);
    r = sha256_block(1280);
    if (blocks == 2) {
        r = sha256_block(1344);
    }
    let i = 0;
    while (i < 8) {
        r = put_be32(out + i * 4, load32(1408 + i * 4));
        i = i + 1;
    }
    return r;
}
