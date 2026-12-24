#if defined(__APPLE__) && defined(__aarch64__)
#include <errno.h>
#include <libkern/OSCacheControl.h>
#include <pthread.h>
#include <sys/mman.h>

#ifndef MAP_JIT
#define MAP_JIT 0x0800
#define MAP_ANON 0x1000
extern void pthread_jit_write_protect_np(int enabled);
#endif

typedef struct { const uint8_t *pos, *end; } NativeReader;
typedef struct { unsigned params, start, calls, tails, inspected; NativeReader body, leaf; } NativeFunction;
typedef struct { unsigned kind, start, exits, body; const uint8_t *at, *cond; } NativeBlock;
typedef struct {
    Buffer code;
    unsigned unreachable, zero, overflow, exhausted;
    unsigned *queue, queued;
} NativeJit;

static _Noreturn void native_error(const char *message) {
    fprintf(stderr, "bolt: %s\n", message);
    exit(1);
}

static void native_check(int valid) {
    if (!valid) native_error("unsupported or malformed native module");
}

static unsigned native_byte(NativeReader *reader) {
    native_check(reader->pos < reader->end);
    return *reader->pos++;
}

static unsigned native_leb(NativeReader *reader, int sign) {
    unsigned value = 0;
    for (unsigned shift = 0; shift <= 28; shift += 7) {
        unsigned part = native_byte(reader);
        if (shift == 28) native_check(sign ? (part < 8 || (part >= 120 && part < 128)) : part < 16);
        value |= (part & 127) << shift;
        if (part < 128) {
            if (sign && (part & 64) && shift < 28) value |= UINT32_MAX << (shift + 7);
            return value;
        }
    }
    native_error("invalid native integer");
}

static unsigned native_uint(NativeReader *reader) { return native_leb(reader, 0); }

static NativeReader native_slice(NativeReader *reader) {
    unsigned length = native_uint(reader);
    native_check(length <= (size_t)(reader->end - reader->pos));
    NativeReader slice = {reader->pos, reader->pos + length};
    reader->pos += length;
    return slice;
}

static NativeReader native_section(NativeReader *reader, unsigned id) {
    native_check(native_byte(reader) == id);
    return native_slice(reader);
}

static unsigned native_pc(NativeJit *jit) { return jit->code.len / 4; }

static void native_emit(NativeJit *jit, uint32_t word) {
    if (native_pc(jit) >= 1u << 25) native_error("native code exceeds branch range");
    append(&jit->code, &word, sizeof(word));
}

static void native_branch(NativeJit *jit, unsigned target) {
    native_emit(jit, 0x14000000 | ((target - native_pc(jit)) & 0x03ffffff));
}

static void native_link(NativeJit *jit, unsigned *chain) {
    unsigned previous = *chain;
    *chain = native_pc(jit);
    native_emit(jit, previous);
}

/* Forward-branch chains thread through the placeholder words (pc < 2^25). Bit 31 tags a
   b.cond (condition in bits 26-29), bit 30 a cbz (register in bits 25-29); callers only emit
   those 19-bit forms when the rest of the function cannot push the target out of range. */
static void native_link_short(NativeJit *jit, unsigned *chain, unsigned tag) {
    unsigned previous = *chain;
    *chain = native_pc(jit);
    native_emit(jit, previous | tag);
}

static void native_patch(NativeJit *jit, unsigned chain, unsigned target, unsigned opcode) {
    uint32_t *words = (uint32_t *)jit->code.data;
    while (chain) {
        unsigned word = words[chain], previous = word & 0x01ffffff, offset = target - chain;
        if (word >> 31) words[chain] = 0x54000000 | ((offset & 0x7ffff) << 5) | ((word >> 26) & 15);
        else if (word >> 30) words[chain] = 0x34000000 | ((offset & 0x7ffff) << 5) | ((word >> 25) & 31);
        else words[chain] = opcode | (offset & 0x03ffffff);
        chain = previous;
    }
}

enum { NATIVE_SHORT_BYTES = 2048 };

static int native_short(NativeReader code) { return code.end - code.pos < NATIVE_SHORT_BYTES; }

static void native_load(NativeJit *jit, unsigned reg, unsigned slot) {
    native_emit(jit, 0xb9400000 | (slot << 10) | reg);
}

static void native_store(NativeJit *jit, unsigned reg, unsigned slot) {
    native_emit(jit, 0xb9000000 | (slot << 10) | reg);
}

enum { REGISTER_SLOTS = 11 };

static unsigned native_read(NativeJit *jit, unsigned slot, unsigned scratch) {
    if (slot < REGISTER_SLOTS) return 7 + slot;
    native_load(jit, scratch, slot);
    return scratch;
}

static void native_write(NativeJit *jit, unsigned slot, unsigned reg) {
    if (slot >= REGISTER_SLOTS) native_store(jit, reg, slot);
    else if (reg != 7 + slot) native_emit(jit, 0x2a0003e0 | (reg << 16) | (7 + slot));
}

static unsigned native_condition(unsigned op) {
    static const unsigned conditions[] = {0, 1, 11, 0, 12, 0, 13, 0, 10};
    return conditions[op - 0x46];
}

enum { NATIVE_FLAGS_ZERO = 0xffffffffu };

/* Encode a 32-bit ARM64 bitmask immediate (N:immr:imms with N=0). */
static int native_logical_imm(unsigned imm, unsigned *encoded) {
    if (!imm || imm == UINT32_MAX) return 0;
    for (unsigned e = 2; e <= 32; e <<= 1) {
        unsigned mask = e == 32 ? UINT32_MAX : (1u << e) - 1, elem = imm & mask, i;
        for (i = 0; i < 32; i += e) if (((imm >> i) & mask) != elem) break;
        if (i < 32 || elem == 0 || elem == mask) continue;
        for (unsigned ones = 1; ones < e; ones++) {
            unsigned base = (1u << ones) - 1;
            for (unsigned r = 0; r < e; r++) {
                unsigned rot = r ? (base >> r) | (base << (e - r)) : base;
                if (e != 32) rot &= mask;
                if (rot != elem) continue;
                unsigned imms = e == 32 ? ones - 1 : e == 16 ? 0x20 | (ones - 1) :
                                e == 8 ? 0x30 | (ones - 1) : e == 4 ? 0x38 | (ones - 1) : 0x3c | (ones - 1);
                *encoded = (r << 6) | imms;
                return 1;
            }
        }
    }
    return 0;
}

static int native_immediate(unsigned op, unsigned value) {
    if (op == 0x74 || op == 0x75 || op == 0x76 || op == 0x78 || op == 0x6c) return 1;
    if (op == 0x71 || op == 0x72 || op == 0x73) {
        unsigned encoded;
        return native_logical_imm(value, &encoded);
    }
    return value < 4096 && (op == 0x6a || op == 0x6b || op == 0x46 || op == 0x47 ||
           op == 0x48 || op == 0x4a || op == 0x4c || op == 0x4e);
}

static void native_mov_imm(NativeJit *jit, unsigned dest, unsigned literal) {
    native_emit(jit, 0x52800000 | dest | ((literal & 65535) << 5));
    if (literal >> 16) native_emit(jit, 0x72a00000 | dest | ((literal >> 16) << 5));
}

static void native_lsl_imm(NativeJit *jit, unsigned dest, unsigned src, unsigned shift) {
    shift &= 31;
    if (!shift) {
        if (dest != src) native_emit(jit, 0x2a0003e0 | (src << 16) | dest);
        return;
    }
    native_emit(jit, 0x53000000 | (((-shift) & 31) << 16) | ((31 - shift) << 10) | (src << 5) | dest);
}

/* Constant multiply via shift/add/sub when short; otherwise mov + mul. */
static void native_mul_imm(NativeJit *jit, unsigned left, unsigned imm, unsigned dest) {
    if (!imm) {
        native_emit(jit, 0x2a1f03e0 | dest);
        return;
    }
    if (imm == 1) {
        if (dest != left) native_emit(jit, 0x2a0003e0 | (left << 16) | dest);
        return;
    }
    if (!(imm & (imm - 1))) {
        native_lsl_imm(jit, dest, left, (unsigned)__builtin_ctz(imm));
        return;
    }
    if (!((imm - 1) & (imm - 2))) {
        unsigned shift = (unsigned)__builtin_ctz(imm - 1);
        native_emit(jit, 0x0b000000 | (left << 16) | (shift << 10) | (left << 5) | dest);
        return;
    }
    if (imm != UINT32_MAX && !((imm + 1) & imm)) {
        unsigned shift = (unsigned)__builtin_ctz(imm + 1), scratch = dest == left ? 4 : dest;
        native_lsl_imm(jit, scratch, left, shift);
        native_emit(jit, 0x4b000000 | (left << 16) | (scratch << 5) | dest);
        return;
    }
    unsigned low = imm & (imm - 1);
    if (low && !(low & (low - 1))) {
        unsigned high = imm ^ low;
        unsigned s0 = (unsigned)__builtin_ctz(low), s1 = (unsigned)__builtin_ctz(high), scratch = dest == left ? 4 : dest;
        native_lsl_imm(jit, scratch, left, s0);
        native_emit(jit, 0x0b000000 | (left << 16) | (s1 << 10) | (scratch << 5) | dest);
        return;
    }
    unsigned scratch = dest == left ? 4 : dest;
    native_mov_imm(jit, scratch, imm);
    native_emit(jit, 0x1b007c00 | (scratch << 16) | (left << 5) | dest);
}

/* Point the last instruction's destination at `to` if it fully writes `from` (no movk). */
static int native_retarget(NativeJit *jit, unsigned from, unsigned to) {
    if (jit->code.len < 4) return 0;
    uint32_t word;
    memcpy(&word, jit->code.data + jit->code.len - 4, 4);
    if ((word & 31) != from || word >> 31) return 0;
    if ((word & 0x1f000000) == 0x11000000 || (word & 0x1f800000) == 0x12000000 ||
        (word & 0x1f800000) == 0x13000000 || (word & 0x1f000000) == 0x0a000000 ||
        (word & 0x1f200000) == 0x0b000000 || (word & 0x7fe00000) == 0x1ac00000 ||
        (word & 0x7f000000) == 0x1b000000 || (word & 0x7fe00000) == 0x1a800000 ||
        (word & 0x7f800000) == 0x52800000) {
        word = (word & ~31u) | to;
        memcpy(jit->code.data + jit->code.len - 4, &word, 4);
        return 1;
    }
    return 0;
}

/* Read a value being consumed; an operand-stack temporary is redirected into `reg` when
   its defining instruction was the last one emitted (no label can fall in between). */
static unsigned native_take(NativeJit *jit, const unsigned *values, unsigned slot, unsigned base, unsigned reg) {
    if (values[slot] == slot && slot >= base && slot < REGISTER_SLOTS && native_retarget(jit, 7 + slot, reg))
        return reg;
    return native_read(jit, values[slot], 5);
}

static void native_binary(NativeJit *jit, unsigned op, unsigned left, unsigned right, unsigned dest, int immediate) {
    unsigned operands = (right << 16) | (left << 5) | dest;
    if (immediate) {
        unsigned shift = right & 31;
        unsigned registers = (left << 5) | dest;
        unsigned logical;
        switch (op) {
            case 0x6a: native_emit(jit, 0x11000000 | (right << 10) | registers); return;
            case 0x6b: native_emit(jit, 0x51000000 | (right << 10) | registers); return;
            case 0x6c: native_mul_imm(jit, left, right, dest); return;
            case 0x71: case 0x72: case 0x73:
                if (!native_logical_imm(right, &logical)) native_error("invalid logical immediate");
                native_emit(jit, (op == 0x71 ? 0x12000000 : op == 0x72 ? 0x32000000 : 0x52000000) |
                            (logical << 10) | registers);
                return;
            case 0x74: native_emit(jit, 0x53000000 | ((-shift & 31) << 16) | ((31 - shift) << 10) | registers); return;
            case 0x75: native_emit(jit, 0x13007c00 | (shift << 16) | registers); return;
            case 0x76: native_emit(jit, 0x53007c00 | (shift << 16) | registers); return;
            case 0x78: native_emit(jit, 0x13800000 | (left << 16) | (shift << 10) | registers); return;
        }
    }
    switch (op) {
        case 0x46: case 0x47: case 0x48: case 0x4a: case 0x4c: case 0x4e: {
            if (immediate) native_emit(jit, 0x7100001f | (right << 10) | (left << 5));
            else native_emit(jit, 0x6b00001f | (right << 16) | (left << 5));
            if (dest != 31) native_emit(jit, 0x1a9f07e0 | dest | ((native_condition(op) ^ 1) << 12));
            break;
        }
        case 0x6a: native_emit(jit, 0x0b000000 | operands); break;
        case 0x6b: native_emit(jit, 0x4b000000 | operands); break;
        case 0x6c: native_emit(jit, 0x1b007c00 | operands); break;
        case 0x6d: case 0x6f:
            native_emit(jit, 0x35000040 | right);
            native_branch(jit, jit->zero);
            if (op == 0x6d) {
                native_emit(jit, 0x3100041f | (right << 5));
                native_emit(jit, 0x540000a1);
                native_emit(jit, 0x52b00006);
                native_emit(jit, 0x6b06001f | (left << 5));
                native_emit(jit, 0x54000041);
                native_branch(jit, jit->overflow);
                native_emit(jit, 0x1ac00c00 | operands);
            } else {
                native_emit(jit, 0x1ac00c06 | (right << 16) | (left << 5));
                native_emit(jit, 0x1b0080c0 | (right << 16) | (left << 10) | dest);
            }
            break;
        case 0x71: native_emit(jit, 0x0a000000 | operands); break;
        case 0x72: native_emit(jit, 0x2a000000 | operands); break;
        case 0x73: native_emit(jit, 0x4a000000 | operands); break;
        case 0x74: native_emit(jit, 0x1ac02000 | operands); break;
        case 0x75: native_emit(jit, 0x1ac02800 | operands); break;
        case 0x76: native_emit(jit, 0x1ac02400 | operands); break;
        case 0x78: native_emit(jit, 0x1ac02c00 | operands); break;
        default: native_error("unsupported native opcode");
    }
}

static void native_frame(NativeJit *jit, unsigned slots_used, int restore) {
    unsigned bytes = slots_used * 4;
    unsigned opcode = restore ? 0xd1000000 : 0x91000000;
    if (bytes >> 12) native_emit(jit, opcode | 0x400000 | ((bytes >> 12) << 10));
    if (bytes & 4095) native_emit(jit, opcode | ((bytes & 4095) << 10));
}

enum { LEAF_LIMIT = 24 };

static void native_find_leaf(NativeFunction *function, NativeReader code) {
    function->inspected = 1;
    if (code.end - code.pos > LEAF_LIMIT || native_uint(&code)) return;
    NativeReader expression = code;
    unsigned depth = 0;
    while (code.pos < code.end) {
        unsigned op = native_byte(&code);
        if (op == 0x0b) {
            if (code.pos == code.end && depth == 1) function->leaf = expression;
            return;
        }
        if (op == 0x20) {
            if (native_uint(&code) >= function->params) return;
            depth++;
        } else if (op == 0x41) {
            native_leb(&code, 1);
            depth++;
        } else if (op == 0x45) {
            if (!depth) return;
        } else if ((op >= 0x46 && op <= 0x4e) || (op >= 0x6a && op <= 0x78)) {
            if (depth < 2) return;
            depth--;
        } else return;
    }
}

/* Conservative local-access summary for register slots; 0 means "unknown, assume everything". */
static int native_scan(const uint8_t *pos, const uint8_t *end, unsigned *reads, unsigned *writes) {
    *reads = *writes = 0;
    while (pos < end) {
        unsigned op = *pos++;
        if (op == 0x02 || op == 0x03 || op == 0x04) {
            if (pos == end) return 0;
            pos++;
        } else if (op == 0x0c || op == 0x0d || op == 0x10 || op == 0x41 || (op >= 0x20 && op <= 0x22)) {
            unsigned value = 0, shift = 0, part;
            do {
                if (pos == end || shift > 28) return 0;
                part = *pos++;
                value |= (part & 127) << shift;
                shift += 7;
            } while (part & 128);
            if (op >= 0x20 && op <= 0x22 && value < REGISTER_SLOTS) *(op == 0x20 ? reads : writes) |= 1u << value;
        } else if (!(op <= 0x01 || op == 0x05 || op == 0x0b || op == 0x0f || op == 0x1a || op == 0x1b ||
                     (op >= 0x45 && op <= 0x78))) return 0;
    }
    return 1;
}

/* Does the block starting at pos (just past its blocktype) contain a call? 1 if unsure. */
static int native_block_calls(const uint8_t *pos, const uint8_t *end) {
    unsigned depth = 1;
    while (pos < end) {
        unsigned op = *pos++;
        if (op == 0x10) return 1;
        if (op == 0x02 || op == 0x03 || op == 0x04) {
            if (pos++ == end) return 1;
            depth++;
        } else if (op == 0x0b) {
            if (!--depth) return 0;
        } else if (op == 0x0c || op == 0x0d || op == 0x41 || (op >= 0x20 && op <= 0x22)) {
            unsigned shift = 0;
            do {
                if (pos == end || shift > 28) return 1;
                shift += 7;
            } while (*pos++ & 128);
        } else if (!(op <= 0x01 || op == 0x05 || op == 0x0f || op == 0x1a || op == 0x1b ||
                     (op >= 0x45 && op <= 0x78))) return 1;
    }
    return 1;
}

/* The return address is pushed lazily (shrink-wrapping): only once a call is reachable. */
static void native_save(NativeJit *jit, int *saved, unsigned clean) {
    if (*saved) return;
    native_emit(jit, 0xf81f8c3e);
    /* Parameters arrive in w7..w17; calls reload never-written ones from the frame. */
    for (unsigned slot = 0; slot < REGISTER_SLOTS; slot++)
        if (clean >> slot & 1) native_store(jit, 7 + slot, slot);
    *saved = 1;
}

static void native_return(NativeJit *jit, unsigned result, int saved) {
    if (result != 5) native_emit(jit, 0x2a0003e5 | (result << 16));
    if (saved) native_emit(jit, 0xf840843e);
    native_emit(jit, 0xd65f03c0);
}

/* while (local cmp local|small const): rotate the guard to the loop bottom. */
static const uint8_t *native_rotatable(NativeReader code) {
    const uint8_t *p = code.pos;
    if (code.end - p < 8 || p[0] != 0x20 || p[1] >= 0x80) return NULL;
    if (!((p[2] == 0x20 && p[3] < 0x80) || (p[2] == 0x41 && p[3] < 0x40))) return NULL;
    unsigned op = p[4];
    if (op != 0x46 && op != 0x47 && op != 0x48 && op != 0x4a && op != 0x4c && op != 0x4e) return NULL;
    return memcmp(p + 5, "\x45\x0d\x01", 3) ? NULL : p;
}

static int native_selectable(NativeReader code) {
    unsigned slot = 0;
    for (unsigned arm = 0; arm < 2; arm++) {
        unsigned depth = 0, length = 0;
        for (;;) {
            if (++length > 8 || code.pos == code.end) return 0;
            unsigned op = native_byte(&code);
            if (op == 0x21) {
                unsigned target = native_uint(&code);
                if (depth != 1 || (arm && slot != target)) return 0;
                slot = target;
                break;
            }
            if (op == 0x20 || op == 0x41) {
                native_leb(&code, op == 0x41);
                depth++;
            } else if ((op >= 0x6a && op <= 0x6c) || (op >= 0x71 && op <= 0x76) || op == 0x78) {
                if (depth < 2) return 0;
                depth--;
            } else return 0;
        }
        if (code.pos == code.end || native_byte(&code) != (arm ? 0x0b : 0x05)) return 0;
    }
    return 1;
}

static int native_reduction(NativeJit *jit, NativeReader *input, unsigned base, unsigned *exits) {
    NativeReader code = *input;
    if (code.end - code.pos < 25 || native_byte(&code) != 0x20) return 0;
    unsigned counter = native_uint(&code);
    if (counter >= base || code.end - code.pos < 7 || memcmp(code.pos, "\x41\0\x4a\x45\x0d\x01\x20", 7)) return 0;
    code.pos += 7;
    unsigned accumulator = native_uint(&code);
    if (accumulator >= base || accumulator == counter || native_byte(&code) != 0x20) return 0;
    unsigned term = native_uint(&code);
    unsigned op = native_byte(&code);
    if (term >= base || term == accumulator || (op != 0x6a && op != 0x6b) ||
        native_byte(&code) != 0x21 || native_uint(&code) != accumulator ||
        native_byte(&code) != 0x20 || native_uint(&code) != counter) return 0;
    if (code.end - code.pos < 9 || memcmp(code.pos, "\x41\x01\x6b\x21", 4)) return 0;
    code.pos += 4;
    if (native_uint(&code) != counter || code.end - code.pos < 4 || memcmp(code.pos, "\x0c\0\x0b\x0b", 4)) return 0;
    input->pos = code.pos + 3;
    unsigned count = native_read(jit, counter, 4);
    native_emit(jit, 0x7100001f | (count << 5));
    native_emit(jit, 0x5400004c);
    native_link(jit, exits);
    if (term == counter) {
        native_emit(jit, 0x11000405 | (count << 5));
        native_emit(jit, 0x9ba57c04 | (count << 5));
        native_emit(jit, 0xd341fc84);
    } else {
        unsigned factor = native_read(jit, term, 5);
        native_emit(jit, 0x1b007c04 | (factor << 16) | (count << 5));
    }
    unsigned initial = native_read(jit, accumulator, 5);
    native_binary(jit, op, initial, 4, 5, 0);
    native_write(jit, accumulator, 5);
    native_write(jit, counter, 31);
    return 1;
}

/* Accumulator recursion: a body whose last statement is `X ... self(args) OP` with OP
   associative and commutative becomes `acc OP= X; params = args; loop`, as LLVM does for
   Fibonacci. Returns the statement start and the position after the final call's index. */
typedef struct { const uint8_t *start, *after; unsigned op; } NativeAccumulator;

static NativeAccumulator native_accumulator(NativeReader code, NativeFunction *table,
                                            unsigned total, unsigned self) {
    NativeAccumulator none = {0}, found = {0};
    if (code.end - code.pos > 1024) return none;
    const uint8_t *pos = code.pos, *statement = pos, *last_call = NULL;
    unsigned depth = 0, self_calls = 0;
    int height = 0;
    while (pos < code.end) {
        const uint8_t *at = pos;
        unsigned op = *pos++, value = 0, shift = 0, part;
        if (op == 0x0c || op == 0x0d || op == 0x10 || op == 0x41 || (op >= 0x20 && op <= 0x22)) {
            do {
                if (pos == code.end || shift > 28) return none;
                part = *pos++;
                value |= (part & 127) << shift;
                shift += 7;
            } while (part & 128);
        } else if (op == 0x02 || op == 0x03 || op == 0x04) {
            if (pos++ == code.end) return none;
        }
        if (depth) {
            if (op == 0x02 || op == 0x03 || op == 0x04) depth++;
            else if (op == 0x0b) depth--;
            else if (!(op <= 0x01 || op == 0x05 || op == 0x0c || op == 0x0d || op == 0x0f || op == 0x10 ||
                       op == 0x1a || op == 0x1b || op == 0x41 || (op >= 0x20 && op <= 0x22) ||
                       (op >= 0x45 && op <= 0x78))) return none;
            if (!depth) { height = 0; statement = pos; self_calls = 0; }
            continue;
        }
        switch (op) {
            case 0x02: case 0x03: depth = 1; break;
            case 0x04: depth = 1; height--; break;
            case 0x0f: case 0x00: height = 0; break;
            case 0x20: case 0x41: height++; break;
            case 0x21: case 0x1a: height--; break;
            case 0x22: case 0x45: case 0x67: case 0x68: case 0x69: break;
            case 0x1b: height -= 2; break;
            case 0x10:
                if (value >= total) return none;
                height += 1 - (int)table[value].params;
                if (value == self) { self_calls++; last_call = at; found.after = pos; }
                break;
            case 0x0b:
                if (pos != code.end || height != 1 || self_calls < 2 || !last_call) return none;
                /* last statement must be `... call self; OP; end` with no stores. */
                if (found.after + 2 != code.end) return none;
                found.op = *found.after;
                if (!(found.op == 0x6a || found.op == 0x6c || (found.op >= 0x71 && found.op <= 0x73))) return none;
                found.start = statement;
                return found;
            default:
                if (op >= 0x46 && op <= 0x78) { height--; break; }
                return none;
        }
        if (height < 0) return none;
        if (!height && op != 0x04) { statement = pos; self_calls = 0; }
    }
    return none;
}

static void native_body(NativeJit *jit, NativeReader code, NativeFunction *table,
                        unsigned total, unsigned params, unsigned self) {
    unsigned groups = native_uint(&code), base = params;
    native_check(groups <= 1);
    if (groups) {
        unsigned extra = native_uint(&code);
        native_check(extra <= 1024 - params && native_byte(&code) == 0x7f);
        base += extra;
    }
    /* Accumulator recursion: slot `acc` holds the accumulator, the next two save x1.
       Pass 1 lowers the leading statements normally (base cases stay leaf-cheap); pass 2
       is the loop: last statement, then the leading statements again with returns
       folding in the accumulator. Each iteration takes 16 bytes of return stack so
       runaway recursion still reports stack exhaustion. */
    const uint8_t *body_start = code.pos;
    NativeAccumulator accumulate = {0};
    unsigned acc = 0, acc_pass = 0, loop_pc = 0, original_base = base;
    int rerun = 0;
    if (base + 3 <= REGISTER_SLOTS) {
        accumulate = native_accumulator(code, table, total, self);
        if (accumulate.start) {
            acc = base;
            base += 3;
            acc_pass = 1;
        }
    }
    NativeBlock blocks[512];
    unsigned values[4096];
    NativeReader resume = {0};
    unsigned arguments = 0, argument_end = 0;
    unsigned level = 0, top = base;
    unsigned select_arm = 0;
    unsigned clean = 0;
    int saved = 0;
    {
        unsigned reads, writes;
        if (!acc_pass && native_scan(code.pos, code.end, &reads, &writes))
            clean = ((params < REGISTER_SLOTS ? 1u << params : 1u << REGISTER_SLOTS) - 1) & ~writes;
    }
    native_emit(jit, 0xcb000026);
    native_emit(jit, 0xf14014df);
    if (native_pc(jit) - jit->exhausted < 1u << 18)
        native_emit(jit, 0x54000003 | (((jit->exhausted - native_pc(jit)) & 0x7ffff) << 5));
    else {
        native_emit(jit, 0x54000042);
        native_branch(jit, jit->exhausted);
    }
    for (unsigned slot = params; slot < original_base; slot++) native_write(jit, slot, 31);
    for (;;) {
        if (acc_pass && code.pos == accumulate.start && !resume.pos) {
            native_check(!level && top == base);
            if (rerun) {
                native_branch(jit, loop_pc);
                return;
            }
            if (acc_pass == 1) {
                native_save(jit, &saved, 0);
                native_emit(jit, 0xf8000001 | ((acc + 1) * 4) << 12);
                if (accumulate.op == 0x71) native_emit(jit, 0x12800000 | (7 + acc));
                else if (accumulate.op == 0x6c) native_emit(jit, 0x52800020 | (7 + acc));
                else native_write(jit, acc, 31);
                loop_pc = native_pc(jit);
                acc_pass = 2;
            }
        }
        unsigned op = native_byte(&code);
        int immediate = 0;
        unsigned literal = 0;
        if (op == 0x41) {
            literal = native_leb(&code, 1);
            if (top > base && code.pos < code.end && native_immediate(*code.pos, literal)) {
                op = native_byte(&code);
                immediate = 1;
            }
        }
        switch (op) {
            case 0x00: native_branch(jit, jit->unreachable); break;
            case 0x02: case 0x03: case 0x04:
                native_check(level < 512 && native_byte(&code) == 0x40);
                if (op == 0x03 && level && blocks[level - 1].kind == 0x02 && top == base &&
                    native_reduction(jit, &code, base, &blocks[level - 1].exits)) break;
                if (!saved && native_block_calls(code.pos, code.end)) native_save(jit, &saved, clean);
                blocks[level] = (NativeBlock){op, native_pc(jit), 0, 0, code.pos, NULL};
                if (op == 0x03 && level && blocks[level - 1].kind == 0x02) blocks[level].cond = native_rotatable(code);
                if (op == 0x04) {
                    native_check(top == base + 1);
                    unsigned condition = native_read(jit, values[--top], 5);
                    if (native_selectable(code)) {
                        native_emit(jit, 0x7100001f | (condition << 5));
                        select_arm = 1;
                        break;
                    }
                    if (native_short(code)) native_link_short(jit, &blocks[level].exits, 0x40000000 | condition << 25);
                    else {
                        native_emit(jit, 0x35000040 | condition);
                        native_link(jit, &blocks[level].exits);
                    }
                }
                native_check(top == base);
                level++;
                break;
            case 0x05: {
                native_check(level && top == base && blocks[level - 1].kind == 4);
                NativeBlock *branch = &blocks[level - 1];
                native_patch(jit, branch->exits, native_pc(jit) + 1, 0x14000000);
                branch->kind = 5;
                branch->exits = 0;
                native_link(jit, &branch->exits);
                break;
            }
            case 0x0b:
                if (resume.pos) {
                    native_check(top == argument_end + 1 && code.pos == code.end);
                    unsigned result = values[top - 1];
                    if (result < base || result == arguments) values[arguments] = result;
                    else if (arguments < REGISTER_SLOTS && result < REGISTER_SLOTS &&
                             native_retarget(jit, 7 + result, 7 + arguments)) values[arguments] = arguments;
                    else {
                        native_write(jit, arguments, native_read(jit, result, 5));
                        values[arguments] = arguments;
                    }
                    top = arguments + 1;
                    code = resume;
                    resume = (NativeReader){0};
                    break;
                }
                if (!level) {
                    native_check(code.pos == code.end);
                    if (top == base + 1) {
                        native_return(jit, native_take(jit, values, base, base, 5), saved);
                    } else {
                        native_check(top == base);
                        native_branch(jit, jit->unreachable);
                    }
                    return;
                }
                native_check(top == base);
                native_patch(jit, blocks[--level].exits, native_pc(jit), 0x14000000);
                break;
            case 0x0c: case 0x0d: {
                unsigned distance = native_uint(&code);
                native_check(distance < level && top == base + (op == 0x0d));
                NativeBlock *target = &blocks[level - distance - 1];
                if (op == 0x0c && !distance && target->kind == 3 && target->body &&
                    code.pos < code.end && *code.pos == 0x0b) {
                    const uint8_t *p = target->cond;
                    int imm = p[2] == 0x41;
                    unsigned left = native_read(jit, p[1], 4), right = imm ? p[3] : native_read(jit, p[3], 5);
                    int offset = (int)target->body - (int)native_pc(jit) - 1;
                    if (offset >= -(1 << 18)) {
                        native_binary(jit, p[4], left, right, 31, imm);
                        native_emit(jit, 0x54000000 | (((unsigned)offset & 0x7ffff) << 5) | native_condition(p[4]));
                        break;
                    }
                }
                if (op == 0x0d) {
                    unsigned condition = native_read(jit, values[--top], 5);
                    native_emit(jit, 0x34000040 | condition);
                }
                if (target->kind == 3) native_branch(jit, target->start);
                else {
                    native_check(target->kind == 2);
                    native_link(jit, &target->exits);
                }
                break;
            }
            case 0x0f: {
                native_check(top == base + 1);
                top--;
                if (acc_pass == 2) {
                    native_binary(jit, accumulate.op, 7 + acc, native_read(jit, values[top], 5), 5, 0);
                    native_emit(jit, 0xf8400001 | ((acc + 1) * 4) << 12);
                    native_return(jit, 5, saved);
                    break;
                }
                native_return(jit, native_take(jit, values, top, base, 5), saved);
                break;
            }
            case 0x10: {
                unsigned index = native_uint(&code);
                native_check(index < total && table[index].params <= top - base);
                if (!table[index].inspected) native_find_leaf(&table[index], table[index].body);
                if (table[index].leaf.pos && top <= 4096 - LEAF_LIMIT) {
                    resume = code;
                    arguments = top - table[index].params;
                    argument_end = top;
                    code = table[index].leaf;
                    break;
                }
                if (acc_pass == 2 && code.pos == accumulate.after && !resume.pos) {
                    unsigned count = table[index].params, arg0 = top - count;
                    native_check(arg0 == base + 1);
                    for (unsigned slot = arg0; slot < top; slot++)
                        if (values[slot] != slot) {
                            native_write(jit, slot, native_read(jit, values[slot], 4));
                            values[slot] = slot;
                        }
                    /* Arguments are temporaries above every parameter, so any order works; the
                       last one was just computed and can land in its parameter directly. */
                    unsigned moved = count && top - 1 < REGISTER_SLOTS &&
                                     native_retarget(jit, 7 + top - 1, 7 + count - 1);
                    for (unsigned slot = 0; slot + moved < count; slot++)
                        native_write(jit, slot, native_read(jit, arg0 + slot, 4));
                    native_binary(jit, accumulate.op, 7 + acc, native_read(jit, values[base], 4), 7 + acc, 0);
                    for (unsigned slot = params; slot < original_base; slot++) native_write(jit, slot, 31);
                    native_emit(jit, 0xd1004021);
                    top = base;
                    code.pos = body_start;
                    rerun = 1;
                    break;
                }
                int tail = acc_pass != 2 && !resume.pos && index != self && code.pos < code.end &&
                           (*code.pos == 0x0f || (!level && *code.pos == 0x0b));
                if (tail) {
                    unsigned count = table[index].params, arg0 = top - count;
                    for (unsigned slot = arg0; slot < top; slot++) {
                        if (values[slot] == slot && slot >= REGISTER_SLOTS) continue;
                        native_store(jit, native_read(jit, values[slot], 4), slot);
                        values[slot] = slot;
                    }
                    for (unsigned slot = 0; slot < count; slot++) {
                        if (slot < REGISTER_SLOTS) native_load(jit, 7 + slot, arg0 + slot);
                        else if (arg0) {
                            native_load(jit, 4, arg0 + slot);
                            native_store(jit, 4, slot);
                        }
                    }
                    if (saved) native_emit(jit, 0xf840843e);
                    if (!table[index].calls && !table[index].tails) jit->queue[jit->queued++] = index;
                    native_link(jit, &table[index].tails);
                    code.pos++;
                    top = arg0;
                    /* Nested return tails must keep lowering sibling paths. */
                    if (!level) return;
                    break;
                }
                top -= table[index].params;
                native_check(top < 4096 && (saved || !level));
                native_save(jit, &saved, clean);
                /* Save only register slots read after the call (or anywhere in an enclosing loop);
                   parameters that are never reassigned already sit in their frame slot. */
                unsigned live = 0;
                {
                    const uint8_t *from = code.pos;
                    for (unsigned at = 0; at < level; at++)
                        if (blocks[at].kind == 3) { from = blocks[at].at; break; }
                    unsigned writes;
                    if (acc_pass == 2) from = body_start;
                    if (!native_scan(from, code.end, &live, &writes)) live = UINT32_MAX;
                    if (acc_pass == 2) live |= 1u << acc;
                    live &= (1u << (base < REGISTER_SLOTS ? base : REGISTER_SLOTS)) - 1;
                    for (unsigned slot = base; slot < top; slot++)
                        if (values[slot] < REGISTER_SLOTS) live |= 1u << values[slot];
                }
                for (unsigned slot = 0; slot < top && slot < REGISTER_SLOTS; slot++)
                    if ((live >> slot & 1) && !(clean >> slot & 1)) native_store(jit, 7 + slot, slot);
                unsigned count = table[index].params, in_registers = count < REGISTER_SLOTS ? count : REGISTER_SLOTS;
                for (unsigned slot = top + in_registers; slot < top + count; slot++) {
                    if (slot >= REGISTER_SLOTS && values[slot] == slot) continue;
                    native_store(jit, native_read(jit, values[slot], 4), slot);
                }
                /* Arguments 0..10 go in w7..w17. Move in order unless a later source is an
                   earlier destination; then bounce through the callee frame. */
                int bounce = 0;
                for (unsigned arg = 0; arg < in_registers; arg++)
                    for (unsigned later = arg + 1; later < in_registers; later++)
                        if (values[top + later] == arg) bounce = 1;
                for (unsigned arg = 0; arg < in_registers; arg++) {
                    unsigned source = values[top + arg];
                    if (bounce) native_store(jit, native_read(jit, source, 4), top + arg);
                    else if (source >= REGISTER_SLOTS) native_load(jit, 7 + arg, source);
                    else if (source != arg) native_emit(jit, 0x2a0003e0 | ((7 + source) << 16) | (7 + arg));
                }
                if (bounce)
                    for (unsigned arg = 0; arg < in_registers; arg++) native_load(jit, 7 + arg, top + arg);
                native_frame(jit, top, 0);
                if (!table[index].calls && !table[index].tails) jit->queue[jit->queued++] = index;
                native_link(jit, &table[index].calls);
                native_frame(jit, top, 1);
                for (unsigned slot = 0; slot < top && slot < REGISTER_SLOTS; slot++)
                    if (live >> slot & 1) native_load(jit, 7 + slot, slot);
                values[top] = top;
                native_write(jit, top++, 5);
                break;
            }
            case 0x20: case 0x21: {
                unsigned slot = native_uint(&code);
                if (resume.pos) {
                    native_check(op == 0x20 && slot < argument_end - arguments && top < 4096);
                    values[top++] = values[arguments + slot];
                    break;
                }
                native_check(slot < base);
                if (op == 0x20) {
                    native_check(top < 4096);
                    values[top++] = slot;
                } else {
                    native_check(top == base + 1);
                    unsigned value = native_read(jit, values[--top], 5);
                    if (select_arm == 1) {
                        native_emit(jit, 0x2a0003e3 | (value << 16));
                        native_check(native_byte(&code) == 0x05);
                        select_arm = 2;
                    } else if (select_arm == 2) {
                        unsigned dest = slot < REGISTER_SLOTS ? 7 + slot : 5;
                        native_emit(jit, 0x1a801060 | (value << 16) | dest);
                        native_write(jit, slot, dest);
                        native_check(native_byte(&code) == 0x0b);
                        select_arm = 0;
                    } else if (!(slot < REGISTER_SLOTS && value == 7 + top && top >= base && values[top] == top &&
                                 native_retarget(jit, value, 7 + slot))) native_write(jit, slot, value);
                }
                break;
            }
            case 0x41: {
                native_check(top < 4096);
                unsigned dest = top < REGISTER_SLOTS ? 7 + top : 5;
                native_emit(jit, 0x52800000 | dest | ((literal & 65535) << 5));
                if (literal >> 16) native_emit(jit, 0x72a00000 | dest | ((literal >> 16) << 5));
                values[top] = top;
                native_write(jit, top++, dest);
                break;
            }
            case 0x45: {
                native_check(top > base);
                unsigned value = native_read(jit, values[top - 1], 5);
                native_emit(jit, 0x7100001f | (value << 5));
                native_emit(jit, 0x1a9f17e5);
                values[top - 1] = top - 1;
                native_write(jit, top - 1, 5);
                break;
            }
            case 0x1b: {
                native_check(top >= base + 3);
                unsigned cond_slot = values[--top];
                unsigned if_false = native_read(jit, values[--top], 5);
                unsigned if_true = native_read(jit, values[--top], 3);
                unsigned slot = top;
                if (code.pos < code.end && *code.pos == 0x21) {
                    code.pos++;
                    slot = native_uint(&code);
                    native_check(slot < base);
                } else {
                    values[top] = top;
                    slot = top++;
                }
                unsigned dest = slot < REGISTER_SLOTS ? 7 + slot : 5;
                if (cond_slot != NATIVE_FLAGS_ZERO) {
                    unsigned cond = native_read(jit, cond_slot, 4);
                    native_emit(jit, 0x7100001f | (cond << 5));
                }
                native_emit(jit, 0x1a800000 | (if_false << 16) | (1u << 12) | (if_true << 5) | dest);
                native_write(jit, slot, dest);
                break;
            }
            default: {
                native_check(top >= base + 2 - immediate);
                unsigned right = immediate ? literal : native_read(jit, values[--top], 5);
                unsigned left = native_read(jit, values[top - 1], 4);
                if (op >= 0x46 && op <= 0x4e && top == base + 1 && level >= 2 &&
                    blocks[level - 2].kind == 2 && code.end - code.pos >= 3 &&
                    !memcmp(code.pos, "\x45\x0d\x01", 3)) {
                    native_binary(jit, op, left, right, 31, immediate);
                    if (native_short(code)) native_link_short(jit, &blocks[level - 2].exits, 0x80000000 | (native_condition(op) ^ 1) << 26);
                    else {
                        native_emit(jit, 0x54000040 | native_condition(op));
                        native_link(jit, &blocks[level - 2].exits);
                    }
                    code.pos += 3;
                    top--;
                    if (blocks[level - 1].kind == 3 && blocks[level - 1].cond && code.pos == blocks[level - 1].cond + 8)
                        blocks[level - 1].body = native_pc(jit);
                    break;
                }
                if (op >= 0x46 && op <= 0x4e && top == base + 1 && level < 512 && code.end - code.pos >= 2 &&
                    code.pos[0] == 0x04 && code.pos[1] == 0x40 &&
                    !native_selectable((NativeReader){code.pos + 2, code.end})) {
                    native_binary(jit, op, left, right, 31, immediate);
                    code.pos += 2;
                    top--;
                    if (!saved && native_block_calls(code.pos, code.end)) native_save(jit, &saved, clean);
                    blocks[level] = (NativeBlock){4, native_pc(jit), 0, 0, code.pos, NULL};
                    if (native_short(code)) native_link_short(jit, &blocks[level].exits, 0x80000000 | (native_condition(op) ^ 1) << 26);
                    else {
                        native_emit(jit, 0x54000040 | native_condition(op));
                        native_link(jit, &blocks[level].exits);
                    }
                    level++;
                    break;
                }
                /* and #imm feeding select → tst (flags), matching rustc bit tests.
                   Do not fold shift into and/or/xor: that serializes mix's lsr∥add (~24%+). */
                if (immediate && op == 0x71 && code.pos < code.end && *code.pos == 0x1b) {
                    unsigned logical;
                    native_check(native_logical_imm(right, &logical));
                    native_emit(jit, 0x72000000 | (logical << 10) | (left << 5) | 31);
                    values[top - 1] = NATIVE_FLAGS_ZERO;
                    break;
                }
                unsigned slot = top - 1;
                if (!select_arm && top == base + 1 && code.pos < code.end && *code.pos == 0x21) {
                    code.pos++;
                    slot = native_uint(&code);
                    native_check(slot < base);
                    top--;
                } else values[slot] = slot;
                unsigned dest = slot < REGISTER_SLOTS ? 7 + slot : 5;
                native_binary(jit, op, left, right, dest, immediate);
                native_write(jit, slot, dest);
            }
        }
    }
}

static unsigned native_trap(NativeJit *jit, unsigned reason) {
    unsigned target = native_pc(jit);
    native_emit(jit, 0xd2c00000 | (reason << 5));
    native_emit(jit, 0xd65f0040);
    return target;
}

static void native_run(Buffer module, const char *entry, int argc, char **argv, int benchmark) {
    uint64_t jit_start = nanos();
    native_check(module.len >= 8 && !memcmp(module.data, "\0asm\1\0\0\0", 8));
    NativeReader reader = {module.data + 8, module.data + module.len};
    NativeReader types_in = native_section(&reader, 1);
    unsigned signatures_in[1025], type_total = native_uint(&types_in);
    native_check(type_total <= 1025);
    for (unsigned index = 0; index < type_total; index++) {
        native_check(native_byte(&types_in) == 0x60);
        unsigned params = native_uint(&types_in);
        native_check(params <= 1024);
        signatures_in[index] = params;
        while (params--) native_check(native_byte(&types_in) == 0x7f);
        native_check(native_uint(&types_in) == 1 && native_byte(&types_in) == 0x7f);
    }
    native_check(types_in.pos == types_in.end);
    NativeReader funcs = native_section(&reader, 3);
    unsigned total = native_uint(&funcs);
    native_check(total && total <= (size_t)(funcs.end - funcs.pos));
    NativeFunction *table = resize(NULL, total * sizeof(*table));
    for (unsigned index = 0; index < total; index++) {
        unsigned type = native_uint(&funcs);
        native_check(type < type_total);
        table[index] = (NativeFunction){.params = signatures_in[type]};
    }
    native_check(funcs.pos == funcs.end);
    NativeReader names = native_section(&reader, 7);
    unsigned published = native_uint(&names), selected = total;
    size_t length = strlen(entry);
    while (published--) {
        NativeReader name = native_slice(&names);
        native_check(native_byte(&names) == 0);
        unsigned index = native_uint(&names);
        native_check(index < total);
        if ((size_t)(name.end - name.pos) == length && !memcmp(name.pos, entry, length)) selected = index;
    }
    native_check(names.pos == names.end);
    if (selected == total) native_error("unknown export");
    if ((unsigned)argc != table[selected].params) native_error("wrong argument count");
    unsigned stack_slots = 1u << 20;
    uint32_t *stack = resize(NULL, stack_slots * sizeof(*stack));
    for (int index = 0; index < argc; index++) {
        char *text = argv[index], *end;
        errno = 0;
        long value = strtol(text, &end, 10);
        if (!digit(text[*text == '-' || *text == '+']) || *end || errno || value < INT32_MIN || value > UINT32_MAX)
            native_error("expected decimal i32 argument");
        stack[index] = (uint32_t)value;
    }
    NativeReader bodies_in = native_section(&reader, 10);
    native_check(reader.pos == reader.end && native_uint(&bodies_in) == total);
    for (unsigned index = 0; index < total; index++) table[index].body = native_slice(&bodies_in);
    native_check(bodies_in.pos == bodies_in.end);
    NativeJit jit = {0};
    jit.queue = resize(NULL, total * sizeof(*jit.queue));
    jit.queue[jit.queued++] = selected;
    native_emit(&jit, 0xaa1e03e2);
    for (unsigned slot = 0; slot < table[selected].params && slot < REGISTER_SLOTS; slot++)
        native_load(&jit, 7 + slot, slot);
    native_link(&jit, &table[selected].calls);
    native_emit(&jit, 0x2a0503e0);
    native_emit(&jit, 0xd65f0040);
    jit.unreachable = native_trap(&jit, 1);
    jit.zero = native_trap(&jit, 2);
    jit.overflow = native_trap(&jit, 3);
    jit.exhausted = native_trap(&jit, 4);
    for (unsigned pos = 0; pos < jit.queued; pos++) {
        unsigned index = jit.queue[pos];
        table[index].start = native_pc(&jit);
        native_body(&jit, table[index].body, table, total, table[index].params, index);
    }
    for (unsigned pos = 0; pos < jit.queued; pos++) {
        unsigned index = jit.queue[pos];
        native_patch(&jit, table[index].calls, table[index].start, 0x94000000);
        native_patch(&jit, table[index].tails, table[index].start, 0x14000000);
    }
    free(jit.queue);
    free(table);
    void *memory = mmap(NULL, jit.code.len, PROT_READ | PROT_WRITE | PROT_EXEC,
                        MAP_PRIVATE | MAP_ANON | MAP_JIT, -1, 0);
    if (memory == MAP_FAILED) { perror("mmap MAP_JIT"); exit(1); }
    pthread_jit_write_protect_np(0);
    memcpy(memory, jit.code.data, jit.code.len);
    pthread_jit_write_protect_np(1);
    sys_icache_invalidate(memory, jit.code.len);
    free(jit.code.data);
    uint64_t jit_ns = nanos() - jit_start;
    uint64_t (*run)(uint32_t *, uint32_t *) = memory;
    uint32_t arguments[1024];
    size_t argument_bytes = (size_t)argc * sizeof(*stack);
    if (benchmark) memcpy(arguments, stack, argument_bytes);
    uint64_t result = run(stack, stack + stack_slots);
    if (benchmark && !(result >> 32)) {
        uint64_t samples[31];
        unsigned batch = 1;
        for (unsigned index = 0; index < 31;) {
            memcpy(stack, arguments, argument_bytes);
            uint64_t start = nanos();
            for (unsigned repeat = 0; repeat < batch; repeat++) {
                if (repeat) memcpy(stack, arguments, argument_bytes);
                if (run(stack, stack + stack_slots) != result) native_error("inconsistent execution result");
            }
            uint64_t elapsed = nanos() - start;
            if (elapsed < 100000 && batch < 65536) {
                batch *= 2;
                index = 0;
            } else samples[index++] = elapsed;
        }
        qsort(samples, 31, sizeof(*samples), compare_times);
        printf("{\"result\":%d,\"code_bytes\":%zu,\"jit_functions\":%u,\"jit_ns\":%llu,\"batch\":%u,\"median_ns\":%.3f,\"p95_ns\":%.3f}\n",
               (int32_t)result, jit.code.len, jit.queued, (unsigned long long)jit_ns,
               batch, (double)samples[15] / batch, (double)samples[29] / batch);
    }
    munmap(memory, jit.code.len);
    free(stack);
    switch (result >> 32) {
        case 0: if (!benchmark) printf("%d\n", (int32_t)result); break;
        case 2: native_error("trap: division by zero");
        case 3: native_error("trap: integer overflow");
        case 4: native_error("trap: stack exhausted");
        default: native_error("trap: unreachable");
    }
}
#else
static void native_run(Buffer module, const char *entry, int argc, char **argv, int benchmark) {
    (void)module; (void)entry; (void)argc; (void)argv; (void)benchmark;
    fprintf(stderr, "bolt: native execution requires macOS ARM64\n");
    exit(1);
}
#endif
