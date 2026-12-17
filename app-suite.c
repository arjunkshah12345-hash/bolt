/* Same algorithms/exports as app-suite.ts for C→Wasm (zig cc / clang). Freestanding. */

#ifdef __cplusplus
extern "C" {
#endif

__attribute__((export_name("daysFromCivil")))
int daysFromCivil(int y, int m, int d) {
    y = y - (m <= 2 ? 1 : 0);
    int era = (y >= 0 ? y : y - 399) / 400;
    int yoe = y - era * 400;
    int mp = m > 2 ? m - 3 : m + 9;
    int doy = (153 * mp + 2) / 5 + d - 1;
    int doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + doe - 719468;
}

__attribute__((export_name("civilYearFromDays")))
int civilYearFromDays(int z) {
    z = z + 719468;
    int era = (z >= 0 ? z : z - 146096) / 146097;
    int doe = z - era * 146097;
    int yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    int y = yoe + era * 400;
    int doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    int mp = (5 * doy + 2) / 153;
    int m = mp < 10 ? mp + 3 : mp - 9;
    return y + (m <= 2 ? 1 : 0);
}

__attribute__((export_name("civilMonthFromDays")))
int civilMonthFromDays(int z) {
    z = z + 719468;
    int era = (z >= 0 ? z : z - 146096) / 146097;
    int doe = z - era * 146097;
    int yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    int doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    int mp = (5 * doy + 2) / 153;
    return mp < 10 ? mp + 3 : mp - 9;
}

__attribute__((export_name("civilDayFromDays")))
int civilDayFromDays(int z) {
    z = z + 719468;
    int era = (z >= 0 ? z : z - 146096) / 146097;
    int doe = z - era * 146097;
    int yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    int doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    int mp = (5 * doy + 2) / 153;
    return doy - (153 * mp + 2) / 5 + 1;
}

__attribute__((export_name("weekdayFromDays")))
int weekdayFromDays(int z) {
    int w = (z + 4) % 7;
    if (w < 0) w = w + 7;
    return w;
}

__attribute__((export_name("isLeapGregorian")))
int isLeapGregorian(int y) {
    if ((y % 4) != 0) return 0;
    if ((y % 100) != 0) return 1;
    if ((y % 400) == 0) return 1;
    return 0;
}

static int crcByte(int state, int byte) {
    state = state ^ (byte & 255);
    int bit = 8;
    while (bit > 0) {
        if ((state & 1) != 0) state = ((int)((unsigned)state >> 1)) ^ -306674912;
        else state = (int)((unsigned)state >> 1);
        bit = bit - 1;
    }
    return state;
}

__attribute__((export_name("crc32UpdateWord")))
int crc32UpdateWord(int prev, int word) {
    int state = ~prev;
    state = crcByte(state, word);
    state = crcByte(state, (int)((unsigned)word >> 8));
    state = crcByte(state, (int)((unsigned)word >> 16));
    state = crcByte(state, (int)((unsigned)word >> 24));
    return ~state;
}

__attribute__((export_name("crc32Words")))
int crc32Words(int seed, int count) {
    int crc = seed;
    int word = seed;
    int left = count;
    while (left > 0) {
        word = word * 1664525 + 1013904223;
        crc = crc32UpdateWord(crc, word);
        left = left - 1;
    }
    return crc;
}

__attribute__((export_name("applyBps")))
int applyBps(int amount, int bps) {
    int q = amount / 10000;
    int r = amount % 10000;
    return q * bps + (r * bps + 5000) / 10000;
}

__attribute__((export_name("mulDivRound")))
int mulDivRound(int a, int b, int d) {
    int q = a / d;
    int r = a % d;
    return q * b + (r * b + d / 2) / d;
}

__attribute__((export_name("lineTotalCents")))
int lineTotalCents(int qty, int unitCents, int discountBps, int taxBps) {
    int gross = qty * unitCents;
    int net = gross - applyBps(gross, discountBps);
    return net + applyBps(net, taxBps);
}

__attribute__((export_name("allocateProportion")))
int allocateProportion(int total, int part, int whole) {
    return mulDivRound(total, part, whole);
}

__attribute__((export_name("compoundBps")))
int compoundBps(int amount, int bps1, int bps2) {
    int after = amount - applyBps(amount, bps1);
    return after - applyBps(after, bps2);
}

__attribute__((export_name("calendarScan")))
int calendarScan(int y0, int months) {
    int acc = 0;
    int y = y0;
    int m = 1;
    int left = months;
    while (left > 0) {
        int z = daysFromCivil(y, m, 1);
        acc = acc + z + weekdayFromDays(z) + isLeapGregorian(y);
        m = m + 1;
        if (m > 12) { m = 1; y = y + 1; }
        left = left - 1;
    }
    return acc;
}

__attribute__((export_name("pricingScan")))
int pricingScan(int n, int unitCents) {
    int acc = 0;
    int qty = 1;
    int left = n;
    while (left > 0) {
        acc = acc + lineTotalCents(qty, unitCents, 150, 875);
        acc = acc + compoundBps(acc & 1048575, 250, 100);
        qty = qty + 1;
        if (qty > 20) qty = 1;
        left = left - 1;
    }
    return acc;
}

#ifdef __cplusplus
}
#endif
