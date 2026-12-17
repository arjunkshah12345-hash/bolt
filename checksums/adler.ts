export function adler32(start: i32, length: i32, seed: i32): i32 {
    let low = seed & 65535;
    let high = seed >>> 16;
    while (length > 0) {
        let chunk = length;
        if (chunk > 2048) { chunk = 2048; }
        length = length - chunk;
        while (chunk > 0) {
            low = low + load8(start);
            high = high + low;
            start = start + 1;
            chunk = chunk - 1;
        }
        low = low % 65521;
        high = high % 65521;
    }
    return (high << 16) | low;
}
