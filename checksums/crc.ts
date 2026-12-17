function advance4(word: i32): i32 {
    return load32(3072 + ((word & 255) << 2))
         ^ load32(2048 + (((word >>> 8) & 255) << 2))
         ^ load32(1024 + (((word >>> 16) & 255) << 2))
         ^ load32((word >>> 24) << 2);
}

export function crc32(start: i32, length: i32, seed: i32): i32 {
    let state = ~seed;
    const end = start + length;
    if (length >= 128) {
        let firstLane = state ^ load32(start);
        let secondLane = load32(start + 4);
        let thirdLane = load32(start + 8);
        let fourthLane = load32(start + 12);
        start = start + 16;
        while (start <= end - 16) {
            firstLane = (load32(15360 + ((firstLane & 255) << 2))
                       ^ load32(14336 + (((firstLane >>> 8) & 255) << 2))
                       ^ load32(13312 + (((firstLane >>> 16) & 255) << 2))
                       ^ load32(12288 + ((firstLane >>> 24) << 2))) ^ load32(start);
            secondLane = (load32(15360 + ((secondLane & 255) << 2))
                       ^ load32(14336 + (((secondLane >>> 8) & 255) << 2))
                       ^ load32(13312 + (((secondLane >>> 16) & 255) << 2))
                       ^ load32(12288 + ((secondLane >>> 24) << 2))) ^ load32(start + 4);
            thirdLane = (load32(15360 + ((thirdLane & 255) << 2))
                       ^ load32(14336 + (((thirdLane >>> 8) & 255) << 2))
                       ^ load32(13312 + (((thirdLane >>> 16) & 255) << 2))
                       ^ load32(12288 + ((thirdLane >>> 24) << 2))) ^ load32(start + 8);
            fourthLane = (load32(15360 + ((fourthLane & 255) << 2))
                       ^ load32(14336 + (((fourthLane >>> 8) & 255) << 2))
                       ^ load32(13312 + (((fourthLane >>> 16) & 255) << 2))
                       ^ load32(12288 + ((fourthLane >>> 24) << 2))) ^ load32(start + 12);
            start = start + 16;
        }
        state = advance4(firstLane);
        state = advance4(state ^ secondLane);
        state = advance4(state ^ thirdLane);
        state = advance4(state ^ fourthLane);
    }
    return finishCrc(start, end, state);
}

function finishCrc(start: i32, end: i32, state: i32): i32 {
    while (start <= end - 8) {
        const first = state ^ load32(start);
        const second = load32(start + 4);
        state = load32(7168 + ((first & 255) << 2))
              ^ load32(6144 + (((first >>> 8) & 255) << 2))
              ^ load32(5120 + (((first >>> 16) & 255) << 2))
              ^ load32(4096 + ((first >>> 24) << 2))
              ^ load32(3072 + ((second & 255) << 2))
              ^ load32(2048 + (((second >>> 8) & 255) << 2))
              ^ load32(1024 + (((second >>> 16) & 255) << 2))
              ^ load32((second >>> 24) << 2);
        start = start + 8;
    }
    while (start < end) {
        const slot = (state ^ load8(start)) & 255;
        state = (state >>> 8) ^ load32(tableAddress(slot));
        start = start + 1;
    }
    return ~state;
}
