/* MD5, RFC 1321 (broken for collision resistance; kept as a real-code kernel). The sine table is
   generated from its definition, floor(abs(sin(i + 1)) * 2^32). md5(input, length, out) writes
   the 16-byte digest at out. */
function md5_init(): i32 {
    store32(1024, 3614090360);
    store32(1028, 3905402710);
    store32(1032, 606105819);
    store32(1036, 3250441966);
    store32(1040, 4118548399);
    store32(1044, 1200080426);
    store32(1048, 2821735955);
    store32(1052, 4249261313);
    store32(1056, 1770035416);
    store32(1060, 2336552879);
    store32(1064, 4294925233);
    store32(1068, 2304563134);
    store32(1072, 1804603682);
    store32(1076, 4254626195);
    store32(1080, 2792965006);
    store32(1084, 1236535329);
    store32(1088, 4129170786);
    store32(1092, 3225465664);
    store32(1096, 643717713);
    store32(1100, 3921069994);
    store32(1104, 3593408605);
    store32(1108, 38016083);
    store32(1112, 3634488961);
    store32(1116, 3889429448);
    store32(1120, 568446438);
    store32(1124, 3275163606);
    store32(1128, 4107603335);
    store32(1132, 1163531501);
    store32(1136, 2850285829);
    store32(1140, 4243563512);
    store32(1144, 1735328473);
    store32(1148, 2368359562);
    store32(1152, 4294588738);
    store32(1156, 2272392833);
    store32(1160, 1839030562);
    store32(1164, 4259657740);
    store32(1168, 2763975236);
    store32(1172, 1272893353);
    store32(1176, 4139469664);
    store32(1180, 3200236656);
    store32(1184, 681279174);
    store32(1188, 3936430074);
    store32(1192, 3572445317);
    store32(1196, 76029189);
    store32(1200, 3654602809);
    store32(1204, 3873151461);
    store32(1208, 530742520);
    store32(1212, 3299628645);
    store32(1216, 4096336452);
    store32(1220, 1126891415);
    store32(1224, 2878612391);
    store32(1228, 4237533241);
    store32(1232, 1700485571);
    store32(1236, 2399980690);
    store32(1240, 4293915773);
    store32(1244, 2240044497);
    store32(1248, 1873313359);
    store32(1252, 4264355552);
    store32(1256, 2734768916);
    store32(1260, 1309151649);
    store32(1264, 4149444226);
    store32(1268, 3174756917);
    store32(1272, 718787259);
    store32(1276, 3951481745);
    store8(1472, 7);
    store8(1473, 12);
    store8(1474, 17);
    store8(1475, 22);
    store8(1476, 7);
    store8(1477, 12);
    store8(1478, 17);
    store8(1479, 22);
    store8(1480, 7);
    store8(1481, 12);
    store8(1482, 17);
    store8(1483, 22);
    store8(1484, 7);
    store8(1485, 12);
    store8(1486, 17);
    store8(1487, 22);
    store8(1488, 5);
    store8(1489, 9);
    store8(1490, 14);
    store8(1491, 20);
    store8(1492, 5);
    store8(1493, 9);
    store8(1494, 14);
    store8(1495, 20);
    store8(1496, 5);
    store8(1497, 9);
    store8(1498, 14);
    store8(1499, 20);
    store8(1500, 5);
    store8(1501, 9);
    store8(1502, 14);
    store8(1503, 20);
    store8(1504, 4);
    store8(1505, 11);
    store8(1506, 16);
    store8(1507, 23);
    store8(1508, 4);
    store8(1509, 11);
    store8(1510, 16);
    store8(1511, 23);
    store8(1512, 4);
    store8(1513, 11);
    store8(1514, 16);
    store8(1515, 23);
    store8(1516, 4);
    store8(1517, 11);
    store8(1518, 16);
    store8(1519, 23);
    store8(1520, 6);
    store8(1521, 10);
    store8(1522, 15);
    store8(1523, 21);
    store8(1524, 6);
    store8(1525, 10);
    store8(1526, 15);
    store8(1527, 21);
    store8(1528, 6);
    store8(1529, 10);
    store8(1530, 15);
    store8(1531, 21);
    store8(1532, 6);
    store8(1533, 10);
    store8(1534, 15);
    store8(1535, 21);
    store32(1408, 1732584193);
    store32(1412, 4023233417);
    store32(1416, 2562383102);
    store32(1420, 271733878);
    return 0;
}

function md5_block(p: i32): i32 {
    let a = load32(1408);
    let b = load32(1412);
    let c = load32(1416);
    let d = load32(1420);
    let i = 0;
    while (i < 64) {
        let f = c ^ (b | ~d);
        let g = (7 * i) & 15;
        if (i < 16) {
            f = (b & c) | (~b & d);
            g = i;
        } else {
            if (i < 32) {
                f = (d & b) | (~d & c);
                g = (5 * i + 1) & 15;
            } else {
                if (i < 48) {
                    f = b ^ c ^ d;
                    g = (3 * i + 5) & 15;
                }
            }
        }
        const rotated = rotl(a + f + load32(1024 + i * 4) + load32(p + g * 4), load8(1472 + i));
        a = d;
        d = c;
        c = b;
        b = b + rotated;
        i = i + 1;
    }
    store32(1408, load32(1408) + a);
    store32(1412, load32(1412) + b);
    store32(1416, load32(1416) + c);
    store32(1420, load32(1420) + d);
    return 0;
}

export function md5(input: i32, length: i32, out: i32): i32 {
    let r = md5_init();
    let p = input;
    let left = length;
    while (left >= 64) {
        r = md5_block(p);
        p = p + 64;
        left = left - 64;
    }
    const blocks = md_pad(p, left, length, 0);
    r = md5_block(1280);
    if (blocks == 2) {
        r = md5_block(1344);
    }
    let i = 0;
    while (i < 4) {
        store32(out + i * 4, load32(1408 + i * 4));
        i = i + 1;
    }
    return r;
}
