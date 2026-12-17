#![no_std]
#![allow(non_snake_case)]

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[no_mangle]
pub extern "C" fn daysFromCivil(mut y: i32, m: i32, d: i32) -> i32 {
    y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

#[no_mangle]
pub extern "C" fn civilYearFromDays(mut z: i32) -> i32 {
    z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    y + if m <= 2 { 1 } else { 0 }
}

#[no_mangle]
pub extern "C" fn civilMonthFromDays(mut z: i32) -> i32 {
    z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    if mp < 10 { mp + 3 } else { mp - 9 }
}

#[no_mangle]
pub extern "C" fn civilDayFromDays(mut z: i32) -> i32 {
    z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    doy - (153 * mp + 2) / 5 + 1
}

#[no_mangle]
pub extern "C" fn weekdayFromDays(z: i32) -> i32 {
    let mut w = (z + 4) % 7;
    if w < 0 {
        w = w + 7;
    }
    w
}

#[no_mangle]
pub extern "C" fn isLeapGregorian(y: i32) -> i32 {
    if y % 4 != 0 {
        return 0;
    }
    if y % 100 != 0 {
        return 1;
    }
    if y % 400 == 0 {
        1
    } else {
        0
    }
}

fn crc_byte(mut state: u32, byte: u32) -> u32 {
    state ^= byte & 255;
    let mut bit = 8;
    while bit > 0 {
        if state & 1 != 0 {
            state = (state >> 1) ^ 0xEDB88320;
        } else {
            state >>= 1;
        }
        bit -= 1;
    }
    state
}

#[no_mangle]
pub extern "C" fn crc32UpdateWord(prev: i32, word: i32) -> i32 {
    let mut state = !(prev as u32);
    let w = word as u32;
    state = crc_byte(state, w);
    state = crc_byte(state, w >> 8);
    state = crc_byte(state, w >> 16);
    state = crc_byte(state, w >> 24);
    (!state) as i32
}

#[no_mangle]
pub extern "C" fn crc32Words(seed: i32, mut count: i32) -> i32 {
    let mut crc = seed;
    let mut word = seed;
    while count > 0 {
        word = word.wrapping_mul(1664525).wrapping_add(1013904223);
        crc = crc32UpdateWord(crc, word);
        count -= 1;
    }
    crc
}

#[no_mangle]
pub extern "C" fn applyBps(amount: i32, bps: i32) -> i32 {
    let q = amount / 10000;
    let r = amount % 10000;
    q * bps + (r * bps + 5000) / 10000
}

#[no_mangle]
pub extern "C" fn mulDivRound(a: i32, b: i32, d: i32) -> i32 {
    let q = a / d;
    let r = a % d;
    q * b + (r * b + d / 2) / d
}

#[no_mangle]
pub extern "C" fn lineTotalCents(qty: i32, unitCents: i32, discountBps: i32, taxBps: i32) -> i32 {
    let gross = qty * unitCents;
    let net = gross - applyBps(gross, discountBps);
    net + applyBps(net, taxBps)
}

#[no_mangle]
pub extern "C" fn allocateProportion(total: i32, part: i32, whole: i32) -> i32 {
    mulDivRound(total, part, whole)
}

#[no_mangle]
pub extern "C" fn compoundBps(amount: i32, bps1: i32, bps2: i32) -> i32 {
    let after = amount - applyBps(amount, bps1);
    after - applyBps(after, bps2)
}

#[no_mangle]
pub extern "C" fn calendarScan(y0: i32, mut months: i32) -> i32 {
    let mut acc = 0i32;
    let mut y = y0;
    let mut m = 1;
    while months > 0 {
        let z = daysFromCivil(y, m, 1);
        acc = acc
            .wrapping_add(z)
            .wrapping_add(weekdayFromDays(z))
            .wrapping_add(isLeapGregorian(y));
        m += 1;
        if m > 12 {
            m = 1;
            y = y.wrapping_add(1);
        }
        months -= 1;
    }
    acc
}

#[no_mangle]
pub extern "C" fn pricingScan(mut n: i32, unitCents: i32) -> i32 {
    let mut acc = 0i32;
    let mut qty = 1;
    while n > 0 {
        acc = acc.wrapping_add(lineTotalCents(qty, unitCents, 150, 875));
        acc = acc.wrapping_add(compoundBps(acc & 1048575, 250, 100));
        qty += 1;
        if qty > 20 {
            qty = 1;
        }
        n -= 1;
    }
    acc
}
