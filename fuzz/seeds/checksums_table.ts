function tableAddress(slot: i32): i32 {
    return slot << 2;
}

export function initTable(): i32 {
    let slot = 0;
    while (slot < 256) {
        let state = slot;
        let bits = 8;
        while (bits > 0) {
            state = (state >>> 1) ^ (-(state & 1) & 3988292384);
            bits = bits - 1;
        }
        store32(tableAddress(slot), state);
        slot = slot + 1;
    }
    slot = 0;
    while (slot < 256) {
        let state = load32(tableAddress(slot));
        let slice = 1;
        while (slice < 16) {
            state = (state >>> 8) ^ load32(tableAddress(state & 255));
            store32(tableAddress(slot) + (slice << 10), state);
            slice = slice + 1;
        }
        slot = slot + 1;
    }
    return tableAddress(4096);
}
