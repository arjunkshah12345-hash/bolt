/* Practical small-integer suite: civil calendar, CRC-32 over words, fixed-point pricing.
   Narrow Bolt i32 dialect. Distinct exports (not replicated kernels). No ternaries. */

export function daysFromCivil(y: i32, m: i32, d: i32): i32 {
    if (m <= 2) { y = y - 1; }
    let adjusted = y;
    if (y < 0) { adjusted = y - 399; }
    const era = adjusted / 400;
    const yoe = y - era * 400;
    let mp = m + 9;
    if (m > 2) { mp = m - 3; }
    const doy = (153 * mp + 2) / 5 + d - 1;
    const doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + doe - 719468;
}

export function civilYearFromDays(z: i32): i32 {
    z = z + 719468;
    let adjusted = z;
    if (z < 0) { adjusted = z - 146096; }
    const era = adjusted / 146097;
    const doe = z - era * 146097;
    const yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    const y = yoe + era * 400;
    const doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    const mp = (5 * doy + 2) / 153;
    let m = mp - 9;
    if (mp < 10) { m = mp + 3; }
    if (m <= 2) { return y + 1; }
    return y;
}

export function civilMonthFromDays(z: i32): i32 {
    z = z + 719468;
    let adjusted = z;
    if (z < 0) { adjusted = z - 146096; }
    const era = adjusted / 146097;
    const doe = z - era * 146097;
    const yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    const doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    const mp = (5 * doy + 2) / 153;
    if (mp < 10) { return mp + 3; }
    return mp - 9;
}

export function civilDayFromDays(z: i32): i32 {
    z = z + 719468;
    let adjusted = z;
    if (z < 0) { adjusted = z - 146096; }
    const era = adjusted / 146097;
    const doe = z - era * 146097;
    const yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    const doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    const mp = (5 * doy + 2) / 153;
    return doy - (153 * mp + 2) / 5 + 1;
}

export function weekdayFromDays(z: i32): i32 {
    let w = (z + 4) % 7;
    if (w < 0) { w = w + 7; }
    return w;
}

export function isLeapGregorian(y: i32): i32 {
    if ((y % 4) != 0) { return 0; }
    if ((y % 100) != 0) { return 1; }
    if ((y % 400) == 0) { return 1; }
    return 0;
}

function crcByte(state: i32, byte: i32): i32 {
    state = state ^ (byte & 255);
    let bit = 8;
    while (bit > 0) {
        if ((state & 1) != 0) { state = (state >>> 1) ^ -306674912; }
        else { state = state >>> 1; }
        bit = bit - 1;
    }
    return state;
}

export function crc32UpdateWord(prev: i32, word: i32): i32 {
    let state = ~prev;
    state = crcByte(state, word);
    state = crcByte(state, word >>> 8);
    state = crcByte(state, word >>> 16);
    state = crcByte(state, word >>> 24);
    return ~state;
}

export function crc32Words(seed: i32, count: i32): i32 {
    let crc = seed;
    let word = seed;
    let left = count;
    while (left > 0) {
        word = word * 1664525 + 1013904223;
        crc = crc32UpdateWord(crc, word);
        left = left - 1;
    }
    return crc;
}

export function applyBps(amount: i32, bps: i32): i32 {
    const q = amount / 10000;
    const r = amount % 10000;
    return q * bps + (r * bps + 5000) / 10000;
}

export function mulDivRound(a: i32, b: i32, d: i32): i32 {
    const q = a / d;
    const r = a % d;
    return q * b + (r * b + d / 2) / d;
}

export function lineTotalCents(qty: i32, unitCents: i32, discountBps: i32, taxBps: i32): i32 {
    const gross = qty * unitCents;
    const net = gross - applyBps(gross, discountBps);
    return net + applyBps(net, taxBps);
}

export function allocateProportion(total: i32, part: i32, whole: i32): i32 {
    return mulDivRound(total, part, whole);
}

export function compoundBps(amount: i32, bps1: i32, bps2: i32): i32 {
    const after = amount - applyBps(amount, bps1);
    return after - applyBps(after, bps2);
}

export function calendarScan(y0: i32, months: i32): i32 {
    let acc = 0;
    let y = y0;
    let m = 1;
    let left = months;
    while (left > 0) {
        const z = daysFromCivil(y, m, 1);
        acc = acc + z + weekdayFromDays(z) + isLeapGregorian(y);
        m = m + 1;
        if (m > 12) { m = 1; y = y + 1; }
        left = left - 1;
    }
    return acc;
}

export function pricingScan(n: i32, unitCents: i32): i32 {
    let acc = 0;
    let qty = 1;
    let left = n;
    while (left > 0) {
        acc = acc + lineTotalCents(qty, unitCents, 150, 875);
        acc = acc + compoundBps(acc & 1048575, 250, 100);
        qty = qty + 1;
        if (qty > 20) { qty = 1; }
        left = left - 1;
    }
    return acc;
}
