/* Shared helper. */
function rotl(x: i32, r: i32): i32 {
    return (x << r) | (x >>> (32 - r));
}
