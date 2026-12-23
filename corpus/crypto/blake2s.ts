/* BLAKE2s-256, unkeyed, RFC 7693. The IV is the SHA-256 initial hash value.
   blake2s(input, length, out) writes the 32-byte digest at out (inputs below 4 GiB). */
function b2s_init(): i32 {
    store32(1024, 1779033703);
    store32(1028, 3144134277);
    store32(1032, 1013904242);
    store32(1036, 2773480762);
    store32(1040, 1359893119);
    store32(1044, 2600822924);
    store32(1048, 528734635);
    store32(1052, 1541459225);
    store8(1536, 0);
    store8(1537, 1);
    store8(1538, 2);
    store8(1539, 3);
    store8(1540, 4);
    store8(1541, 5);
    store8(1542, 6);
    store8(1543, 7);
    store8(1544, 8);
    store8(1545, 9);
    store8(1546, 10);
    store8(1547, 11);
    store8(1548, 12);
    store8(1549, 13);
    store8(1550, 14);
    store8(1551, 15);
    store8(1552, 14);
    store8(1553, 10);
    store8(1554, 4);
    store8(1555, 8);
    store8(1556, 9);
    store8(1557, 15);
    store8(1558, 13);
    store8(1559, 6);
    store8(1560, 1);
    store8(1561, 12);
    store8(1562, 0);
    store8(1563, 2);
    store8(1564, 11);
    store8(1565, 7);
    store8(1566, 5);
    store8(1567, 3);
    store8(1568, 11);
    store8(1569, 8);
    store8(1570, 12);
    store8(1571, 0);
    store8(1572, 5);
    store8(1573, 2);
    store8(1574, 15);
    store8(1575, 13);
    store8(1576, 10);
    store8(1577, 14);
    store8(1578, 3);
    store8(1579, 6);
    store8(1580, 7);
    store8(1581, 1);
    store8(1582, 9);
    store8(1583, 4);
    store8(1584, 7);
    store8(1585, 9);
    store8(1586, 3);
    store8(1587, 1);
    store8(1588, 13);
    store8(1589, 12);
    store8(1590, 11);
    store8(1591, 14);
    store8(1592, 2);
    store8(1593, 6);
    store8(1594, 5);
    store8(1595, 10);
    store8(1596, 4);
    store8(1597, 0);
    store8(1598, 15);
    store8(1599, 8);
    store8(1600, 9);
    store8(1601, 0);
    store8(1602, 5);
    store8(1603, 7);
    store8(1604, 2);
    store8(1605, 4);
    store8(1606, 10);
    store8(1607, 15);
    store8(1608, 14);
    store8(1609, 1);
    store8(1610, 11);
    store8(1611, 12);
    store8(1612, 6);
    store8(1613, 8);
    store8(1614, 3);
    store8(1615, 13);
    store8(1616, 2);
    store8(1617, 12);
    store8(1618, 6);
    store8(1619, 10);
    store8(1620, 0);
    store8(1621, 11);
    store8(1622, 8);
    store8(1623, 3);
    store8(1624, 4);
    store8(1625, 13);
    store8(1626, 7);
    store8(1627, 5);
    store8(1628, 15);
    store8(1629, 14);
    store8(1630, 1);
    store8(1631, 9);
    store8(1632, 12);
    store8(1633, 5);
    store8(1634, 1);
    store8(1635, 15);
    store8(1636, 14);
    store8(1637, 13);
    store8(1638, 4);
    store8(1639, 10);
    store8(1640, 0);
    store8(1641, 7);
    store8(1642, 6);
    store8(1643, 3);
    store8(1644, 9);
    store8(1645, 2);
    store8(1646, 8);
    store8(1647, 11);
    store8(1648, 13);
    store8(1649, 11);
    store8(1650, 7);
    store8(1651, 14);
    store8(1652, 12);
    store8(1653, 1);
    store8(1654, 3);
    store8(1655, 9);
    store8(1656, 5);
    store8(1657, 0);
    store8(1658, 15);
    store8(1659, 4);
    store8(1660, 8);
    store8(1661, 6);
    store8(1662, 2);
    store8(1663, 10);
    store8(1664, 6);
    store8(1665, 15);
    store8(1666, 14);
    store8(1667, 9);
    store8(1668, 11);
    store8(1669, 3);
    store8(1670, 0);
    store8(1671, 8);
    store8(1672, 12);
    store8(1673, 2);
    store8(1674, 13);
    store8(1675, 7);
    store8(1676, 1);
    store8(1677, 4);
    store8(1678, 10);
    store8(1679, 5);
    store8(1680, 10);
    store8(1681, 2);
    store8(1682, 8);
    store8(1683, 4);
    store8(1684, 7);
    store8(1685, 6);
    store8(1686, 1);
    store8(1687, 5);
    store8(1688, 15);
    store8(1689, 11);
    store8(1690, 9);
    store8(1691, 14);
    store8(1692, 3);
    store8(1693, 12);
    store8(1694, 13);
    store8(1695, 0);
    let i = 0;
    while (i < 8) {
        store32(1408 + i * 4, load32(1024 + i * 4));
        i = i + 1;
    }
    store32(1408, load32(1408) ^ 16842784);
    return 0;
}

/* Mixing function G on four words of the work vector, addressed by byte offset. */
function b2s_g(a: i32, b: i32, c: i32, d: i32, x: i32, y: i32): i32 {
    store32(a, load32(a) + load32(b) + x);
    store32(d, rotr(load32(d) ^ load32(a), 16));
    store32(c, load32(c) + load32(d));
    store32(b, rotr(load32(b) ^ load32(c), 12));
    store32(a, load32(a) + load32(b) + y);
    store32(d, rotr(load32(d) ^ load32(a), 8));
    store32(c, load32(c) + load32(d));
    store32(b, rotr(load32(b) ^ load32(c), 7));
    return 0;
}

function b2s_word(m: i32, s: i32): i32 {
    return load32(m + load8(s) * 4);
}

function b2s_compress(m: i32, t: i32, last: i32): i32 {
    let i = 0;
    while (i < 8) {
        store32(1696 + i * 4, load32(1408 + i * 4));
        store32(1728 + i * 4, load32(1024 + i * 4));
        i = i + 1;
    }
    store32(1744, load32(1744) ^ t);
    if (last) {
        store32(1752, ~load32(1752));
    }
    let r = 0;
    let round = 0;
    while (round < 10) {
        const s = 1536 + round * 16;
        r = b2s_g(1696, 1712, 1728, 1744, b2s_word(m, s + 0), b2s_word(m, s + 1));
        r = b2s_g(1700, 1716, 1732, 1748, b2s_word(m, s + 2), b2s_word(m, s + 3));
        r = b2s_g(1704, 1720, 1736, 1752, b2s_word(m, s + 4), b2s_word(m, s + 5));
        r = b2s_g(1708, 1724, 1740, 1756, b2s_word(m, s + 6), b2s_word(m, s + 7));
        r = b2s_g(1696, 1716, 1736, 1756, b2s_word(m, s + 8), b2s_word(m, s + 9));
        r = b2s_g(1700, 1720, 1740, 1744, b2s_word(m, s + 10), b2s_word(m, s + 11));
        r = b2s_g(1704, 1724, 1728, 1748, b2s_word(m, s + 12), b2s_word(m, s + 13));
        r = b2s_g(1708, 1712, 1732, 1752, b2s_word(m, s + 14), b2s_word(m, s + 15));
        round = round + 1;
    }
    i = 0;
    while (i < 8) {
        store32(1408 + i * 4, load32(1408 + i * 4) ^ load32(1696 + i * 4) ^ load32(1728 + i * 4));
        i = i + 1;
    }
    return r;
}

export function blake2s(input: i32, length: i32, out: i32): i32 {
    let r = b2s_init();
    let p = input;
    let left = length;
    let t = 0;
    while (left > 64) {
        t = t + 64;
        r = b2s_compress(p, t, 0);
        p = p + 64;
        left = left - 64;
    }
    let i = 0;
    while (i < 64) {
        let byte = 0;
        if (i < left) {
            byte = load8(p + i);
        }
        store8(1280 + i, byte);
        i = i + 1;
    }
    r = b2s_compress(1280, length, 1);
    i = 0;
    while (i < 8) {
        store32(out + i * 4, load32(1408 + i * 4));
        i = i + 1;
    }
    return r;
}
