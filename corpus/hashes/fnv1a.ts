/* FNV-1a 32-bit (Fowler/Noll/Vo, public domain). Offset basis 0x811c9dc5, prime 16777619. */
export function fnv1a(start: i32, length: i32): i32 {
    let h = -2128831035;
    let p = start;
    const end = start + length;
    while (p < end) {
        h = h ^ load8(p);
        h = h * 16777619;
        p = p + 1;
    }
    return h;
}
