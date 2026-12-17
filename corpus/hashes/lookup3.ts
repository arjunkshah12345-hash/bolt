/* hashword() from lookup3.c (Bob Jenkins, 2006, public domain): mix() and final() inlined
   because Bolt functions return one value. 0xdeadbeef written as -559038737. */
export function hashword(words: i32, length: i32, initval: i32): i32 {
    let a = -559038737 + (length << 2) + initval;
    let b = a;
    let c = a;
    let k = words;
    let n = length;
    while (n > 3) {
        a = a + load32(k);
        b = b + load32(k + 4);
        c = c + load32(k + 8);
        a = a - c; a = a ^ rotl(c, 4); c = c + b;
        b = b - a; b = b ^ rotl(a, 6); a = a + c;
        c = c - b; c = c ^ rotl(b, 8); b = b + a;
        a = a - c; a = a ^ rotl(c, 16); c = c + b;
        b = b - a; b = b ^ rotl(a, 19); a = a + c;
        c = c - b; c = c ^ rotl(b, 4); b = b + a;
        n = n - 3;
        k = k + 12;
    }
    if (n == 0) { return c; }
    if (n == 3) { c = c + load32(k + 8); }
    if (n >= 2) { b = b + load32(k + 4); }
    a = a + load32(k);
    c = c ^ b; c = c - rotl(b, 14);
    a = a ^ c; a = a - rotl(c, 11);
    b = b ^ a; b = b - rotl(a, 25);
    c = c ^ b; c = c - rotl(b, 16);
    a = a ^ c; a = a - rotl(c, 4);
    b = b ^ a; b = b - rotl(a, 14);
    c = c ^ b; c = c - rotl(b, 24);
    return c;
}
