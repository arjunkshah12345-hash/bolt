/* C versions of corpus/hashes TS files (same algorithms, same exports) for the zig cc lane. */
#include <stdint.h>
static inline uint32_t rotl(uint32_t x, int r) { return (x << r) | (x >> (32 - r)); }
static inline uint32_t rd32(const uint8_t *p) { uint32_t v; __builtin_memcpy(&v, p, 4); return v; }

uint32_t murmur3(const uint8_t *p, int32_t len, uint32_t h1) {
    for (int32_t i = 0; i < (len >> 2); i++) {
        uint32_t k1 = rd32(p + i * 4) * 0xcc9e2d51u;
        k1 = rotl(k1, 15) * 0x1b873593u;
        h1 = rotl(h1 ^ k1, 13) * 5 + 0xe6546b64u;
    }
    const uint8_t *t = p + (len & ~3);
    uint32_t k1 = 0;
    switch (len & 3) {
    case 3: k1 ^= (uint32_t)t[2] << 16; /* fallthrough */
    case 2: k1 ^= (uint32_t)t[1] << 8;  /* fallthrough */
    case 1: k1 ^= t[0]; k1 *= 0xcc9e2d51u; k1 = rotl(k1, 15); k1 *= 0x1b873593u; h1 ^= k1;
    }
    h1 ^= (uint32_t)len;
    h1 ^= h1 >> 16; h1 *= 0x85ebca6bu; h1 ^= h1 >> 13; h1 *= 0xc2b2ae35u; h1 ^= h1 >> 16;
    return h1;
}

static inline uint32_t xxround(uint32_t acc, uint32_t in) { return rotl(acc + in * 0x85EBCA77u, 13) * 0x9E3779B1u; }
uint32_t xxhash32(const uint8_t *p, int32_t len, uint32_t seed) {
    int32_t rem = len;
    uint32_t h;
    if (rem >= 16) {
        uint32_t v1 = seed + 0x9E3779B1u + 0x85EBCA77u, v2 = seed + 0x85EBCA77u, v3 = seed, v4 = seed - 0x9E3779B1u;
        for (; rem >= 16; rem -= 16, p += 16) {
            v1 = xxround(v1, rd32(p)); v2 = xxround(v2, rd32(p + 4));
            v3 = xxround(v3, rd32(p + 8)); v4 = xxround(v4, rd32(p + 12));
        }
        h = rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18);
    } else h = seed + 0x165667B1u;
    h += (uint32_t)len;
    for (; rem >= 4; rem -= 4, p += 4) h = rotl(h + rd32(p) * 0xC2B2AE3Du, 17) * 0x27D4EB2Fu;
    for (; rem > 0; rem--, p++) h = rotl(h + *p * 0x165667B1u, 11) * 0x9E3779B1u;
    h ^= h >> 15; h *= 0x85EBCA77u; h ^= h >> 13; h *= 0xC2B2AE3Du; h ^= h >> 16;
    return h;
}

#define mix(a,b,c) { a -= c; a ^= rotl(c, 4); c += b; b -= a; b ^= rotl(a, 6); a += c; \
    c -= b; c ^= rotl(b, 8); b += a; a -= c; a ^= rotl(c,16); c += b; \
    b -= a; b ^= rotl(a,19); a += c; c -= b; c ^= rotl(b, 4); b += a; }
#define final(a,b,c) { c ^= b; c -= rotl(b,14); a ^= c; a -= rotl(c,11); b ^= a; b -= rotl(a,25); \
    c ^= b; c -= rotl(b,16); a ^= c; a -= rotl(c,4); b ^= a; b -= rotl(a,14); c ^= b; c -= rotl(b,24); }
uint32_t hashword(const uint8_t *k, int32_t length, uint32_t initval) {
    uint32_t a, b, c;
    a = b = c = 0xdeadbeefu + ((uint32_t)length << 2) + initval;
    for (; length > 3; length -= 3, k += 12) { a += rd32(k); b += rd32(k + 4); c += rd32(k + 8); mix(a, b, c); }
    switch (length) {
    case 3: c += rd32(k + 8); /* fallthrough */
    case 2: b += rd32(k + 4); /* fallthrough */
    case 1: a += rd32(k); final(a, b, c); /* fallthrough */
    case 0: break;
    }
    return c;
}

uint32_t fnv1a(const uint8_t *p, int32_t len) {
    uint32_t h = 0x811c9dc5u;
    for (int32_t i = 0; i < len; i++) h = (h ^ p[i]) * 16777619u;
    return h;
}
