#if defined(__APPLE__) && defined(__aarch64__)
#include <errno.h>
#include <libkern/OSCacheControl.h>
#include <pthread.h>
#include <signal.h>
#include <sys/mman.h>
#include <sys/ucontext.h>

#ifndef MAP_JIT
#define MAP_JIT 0x0800
#define MAP_ANON 0x1000
extern void pthread_jit_write_protect_np(int enabled);
#endif

typedef struct { const uint8_t *pos, *end; } NativeReader;
typedef struct { unsigned params, start, calls, tails, inspected, nested; NativeReader body, leaf; } NativeFunction;
/* nn_in: jit->nonneg when the block opened; nn_writes: locals written inside it; bounded: for a
   loop, its induction local proven in [0, 2^20) everywhere inside; inner: bounded bits of the
   loop that is a block's only content, true at the block's end. */
typedef struct { unsigned kind, start, exits, body; const uint8_t *at, *cond; unsigned nn_in, nn_writes, bounded, inner; } NativeBlock;
typedef struct {
    Buffer code;
    unsigned unreachable, zero, overflow, exhausted, bounds, exit;
    unsigned *queue, queued, memory;
    Buffer constants;  /* append-only pool for values tagged NATIVE_CONST, reset per function */
    uint32_t rotate;
    const uint8_t *fold_at;  /* the i32.add whose immediate absorbs fold_add (see native_scaled) */
    uint32_t fold_add;
    /* Write-through cache of constant-address words held in spare temporary registers. An
       entry is live while no label has been placed since `pc` and nothing has written its
       register since. */
    struct { unsigned pc, address, reg, use; } cache[16];
    unsigned extra[32], extras;  /* registers lent to the cache around the current loop */
    unsigned spare21;  /* w21 is free when byte accesses compare against an immediate */
    unsigned spare30;  /* x30 is free once the return address is saved (calls are barriers) */
    unsigned forward6; /* the operation being lowered never uses x6 as scratch (not signed div/rem) */
    unsigned dying;    /* registers of operand-stack temporaries the current operation consumes */
    unsigned nonneg;   /* locals 0..31 known to hold a value in [0, 2^20) here */
    unsigned scaled;   /* operand slots 0..31 holding an index that memory ops scale by 4 */
    unsigned guard;    /* memory sits in a 4 GiB + 64 KiB reservation: out-of-bounds accesses fault */
    unsigned label_pc;
    unsigned written[32];  /* pc of the last instruction whose Rd field named each register */
    unsigned dirty;        /* cache entries whose word has not been stored yet (write-back) */
    /* Frame slots whose value is still in a register: set by a store or load of the slot at
       `pc`, valid while that register is unwritten and no label or patched branch target follows. */
    struct { unsigned pc, slot, reg, write; } frame[4];
    unsigned frame_next, target_pc;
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
    /* Stores read Rt and branches keep offsets/conditions in bits 0-4; neither writes. */
    if (!((word & 0x3a000000) == 0x38000000 && !(word >> 22 & 3)) && (word & 0x1c000000) != 0x14000000) {
        for (unsigned dirty = jit->dirty; dirty; dirty &= dirty - 1)
            if (jit->cache[__builtin_ctz(dirty)].reg == (word & 31)) native_error("internal error: unsaved cached word overwritten");
        jit->written[word & 31] = native_pc(jit);
        if (!(word & 31)) for (unsigned i = 0; i < 4; i++) jit->frame[i].slot = ~0u;  /* frame base moved */
    }
    /* Calls clobber registers and return with the frame reloaded. */
    if ((word & 0xfc000000) == 0x94000000 || (word & 0xfffffc1f) == 0xd63f0000)
        for (unsigned i = 0; i < 4; i++) jit->frame[i].slot = ~0u;
    append(&jit->code, &word, sizeof(word));
}

static void native_unsaved(NativeJit *jit) {
    if (jit->dirty) native_error("internal error: branch with unsaved cached words");
}

static int native_trap_target(NativeJit *jit, unsigned target) {
    return target == jit->unreachable || target == jit->zero || target == jit->overflow ||
           target == jit->exhausted || target == jit->bounds;
}

static void native_branch(NativeJit *jit, unsigned target) {
    if (!native_trap_target(jit, target)) native_unsaved(jit);
    native_emit(jit, 0x14000000 | ((target - native_pc(jit)) & 0x03ffffff));
}

/* b.cond to an earlier trap stub, or an inverted skip over a far branch. */
static void native_branch_if(NativeJit *jit, unsigned condition, unsigned target) {
    if (native_pc(jit) - target < 1u << 18)
        native_emit(jit, 0x54000000 | condition | (((target - native_pc(jit)) & 0x7ffff) << 5));
    else {
        native_emit(jit, 0x54000040 | (condition ^ 1));
        native_branch(jit, target);
    }
}

static void native_link(NativeJit *jit, unsigned *chain) {
    native_unsaved(jit);
    unsigned previous = *chain;
    *chain = native_pc(jit);
    native_emit(jit, previous);
}

/* Forward-branch chains thread through the placeholder words (pc < 2^25). Bit 31 tags a
   b.cond (condition in bits 26-29), bit 30 a cbz (register in bits 25-29); callers only emit
   those 19-bit forms when the rest of the function cannot push the target out of range. */
static void native_link_short(NativeJit *jit, unsigned *chain, unsigned tag) {
    native_unsaved(jit);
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
    if (target == native_pc(jit)) jit->target_pc = target;
}

enum { NATIVE_SHORT_BYTES = 2048 };

static int native_short(NativeReader code) { return code.end - code.pos < NATIVE_SHORT_BYTES; }

static void native_remember(NativeJit *jit, unsigned reg, unsigned slot) {
    unsigned pc = native_pc(jit) - 1, at = jit->frame_next++ & 3;
    for (unsigned i = 0; i < 4; i++) if (jit->frame[i].slot == slot) at = i;
    jit->frame[at].pc = pc;
    jit->frame[at].slot = slot;
    jit->frame[at].reg = reg;
    jit->frame[at].write = jit->written[reg];
}

/* A reload of a slot just stored (or loaded) becomes a register move, keeping store-to-load
   forwarding off the critical path; the store itself stays. */
static void native_load(NativeJit *jit, unsigned reg, unsigned slot) {
    unsigned pc = native_pc(jit);
    for (unsigned i = 0; i < 4; i++) {
        unsigned from = jit->frame[i].reg;
        if (jit->frame[i].slot != slot || jit->frame[i].pc >= pc || jit->frame[i].pc < jit->label_pc ||
            jit->frame[i].pc < jit->target_pc || jit->label_pc == pc || jit->target_pc == pc ||
            jit->written[from] != jit->frame[i].write)
            continue;
        if (from != reg) native_emit(jit, 0x2a0003e0 | (from << 16) | reg);
        return;
    }
    native_emit(jit, 0xb9400000 | (slot << 10) | reg);
    native_remember(jit, reg, slot);
}

static void native_store(NativeJit *jit, unsigned reg, unsigned slot) {
    native_emit(jit, 0xb9000000 | (slot << 10) | reg);
    native_remember(jit, reg, slot);
}

/* Frame slots 0-10 live in w7-w17 and 11-17 in w22-w28 (x18 is reserved on Darwin,
   x19-x21 hold the memory base and limits). */
enum { REGISTER_SLOTS = 18 };
#define NATIVE_REG(slot) ((slot) < 11 ? 7 + (slot) : 11 + (slot))

/* An operand-stack value is a frame slot, NATIVE_FLAGS_ZERO, or NATIVE_CONST | slot: a
   constant kept in the jit->constants pool, materialized only when a register is needed.
   Pool entries never change, so tags stay valid when copied into inlined leaves. */
enum { NATIVE_CONST = 0x80000000u };
static int native_is_const(unsigned value) { return (value & NATIVE_CONST) && value != 0xffffffffu; }

static unsigned native_constant(NativeJit *jit, unsigned value) {
    return ((const uint32_t *)jit->constants.data)[value & ~NATIVE_CONST];
}

static unsigned native_new_const(NativeJit *jit, uint32_t literal) {
    unsigned index = jit->constants.len / 4;
    if (index >= NATIVE_CONST - 1) native_error("too many constants");
    append(&jit->constants, &literal, 4);
    return NATIVE_CONST | index;
}

static void native_const(NativeJit *jit, unsigned reg, unsigned literal) {
    native_emit(jit, 0x52800000 | reg | ((literal & 65535) << 5));
    if (literal >> 16) native_emit(jit, 0x72a00000 | reg | ((literal >> 16) << 5));
}

static unsigned native_read(NativeJit *jit, unsigned slot, unsigned scratch) {
    if (slot < REGISTER_SLOTS) return NATIVE_REG(slot);
    if (native_is_const(slot)) {
        native_const(jit, scratch, native_constant(jit, slot));
        return scratch;
    }
    native_load(jit, scratch, slot);
    return scratch;
}

static void native_write(NativeJit *jit, unsigned slot, unsigned reg) {
    if (slot >= REGISTER_SLOTS) native_store(jit, reg, slot);
    else if (reg != NATIVE_REG(slot)) native_emit(jit, 0x2a0003e0 | (reg << 16) | NATIVE_REG(slot));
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

/* Signed LEB at *p before end, without trapping on truncation; 0 if malformed. */
static int native_peek_leb(const uint8_t **p, const uint8_t *end, uint32_t *out) {
    uint32_t value = 0;
    for (unsigned shift = 0; shift < 35 && *p < end; shift += 7) {
        unsigned part = *(*p)++;
        value |= (uint32_t)(part & 127) << shift;
        if (part < 128) {
            if ((part & 64) && shift < 25) value |= UINT32_MAX << (shift + 7);
            *out = value;
            return 1;
        }
    }
    return 0;
}

/* `x +- c` followed by `i32.const 2^s; i32.mul` (or `i32.const s; i32.shl`) and `i32.const d;
   i32.add`: in wrapping i32 arithmetic (x +- c)*2^s + d == (x << s) + (d +- c*2^s), so emit the
   shift now and let the add carry the scaled constant. Returns the shift, or 0. */
static unsigned native_scaled(NativeJit *jit, NativeReader *code, unsigned op, uint32_t c, unsigned *stacked) {
    const uint8_t *p = code->pos, *end = code->end;
    uint32_t k, d;
    if (p >= end || *p++ != 0x41 || !native_peek_leb(&p, end, &k) || p >= end) return 0;
    unsigned scale_op = *p++, shift;
    if (scale_op == 0x74 && k >= 1 && k < 32) shift = k;
    else if (scale_op == 0x6c && k >= 2 && !(k & (k - 1))) shift = (unsigned)__builtin_ctz(k);
    else return 0;
    const uint8_t *add_const = p;
    if (stacked && p < end && *p == 0x6a) {
        /* `i32.const d` was pushed first: rewrite it to d +- c*2^s in place */
        uint32_t total = native_constant(jit, *stacked) + (op == 0x6a ? c : 0u - c) * (1u << shift);
        if (!native_immediate(0x6a, total)) return 0;
        *stacked = native_new_const(jit, total);
        code->pos = add_const;
        return shift;
    }
    if (p >= end || *p++ != 0x41 || !native_peek_leb(&p, end, &d) || p >= end || *p != 0x6a) return 0;
    uint32_t total = d + (op == 0x6a ? c : 0u - c) * (1u << shift);
    if (!native_immediate(0x6a, total) && !native_immediate(0x6b, 0u - total)) return 0;
    code->pos = add_const;
    jit->fold_at = p;
    jit->fold_add = total - d;
    return shift;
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
    if ((word & 31) != from) return 0;
    /* ldr w / ldrb w from linear memory (base x19), register or unsigned offset: the address is
       read before the write. Frame reloads (base x0) are left alone, since native_remember
       tracks their destination. */
    int load = ((word & 0xffe00c00) == 0xb8600800 || (word & 0xffe00c00) == 0x38600800 ||
                (word & 0xffc00000) == 0xb9400000 || (word & 0xffc00000) == 0x39400000) && (word >> 5 & 31) == 19;
    if (!load && word >> 31) return 0;
    if (load || (word & 0x1f000000) == 0x11000000 || (word & 0x1f800000) == 0x12000000 ||
        (word & 0x1f800000) == 0x13000000 || (word & 0x1f000000) == 0x0a000000 ||
        (word & 0x1f200000) == 0x0b000000 || (word & 0x7fe00000) == 0x1ac00000 ||
        (word & 0x7f000000) == 0x1b000000 || (word & 0x7fe00000) == 0x1a800000 ||
        (word & 0x7fe00000) == 0x13800000 ||
        (word & 0x7f800000) == 0x52800000) {
        word = (word & ~31u) | to;
        memcpy(jit->code.data + jit->code.len - 4, &word, 4);
        jit->written[to] = native_pc(jit) - 1;
        return 1;
    }
    return 0;
}

/* Read a value being consumed; an operand-stack temporary is redirected into `reg` when
   its defining instruction was the last one emitted (no label can fall in between). */
static unsigned native_take(NativeJit *jit, const unsigned *values, unsigned slot, unsigned base, unsigned reg) {
    if (values[slot] == slot && slot >= base && slot < REGISTER_SLOTS && native_retarget(jit, NATIVE_REG(slot), reg))
        return reg;
    return native_read(jit, values[slot], 5);
}

/* Constant-fold a non-trapping i32 binary op. */
static int native_fold(unsigned op, uint32_t a, uint32_t b, unsigned *out) {
    int32_t sa = (int32_t)a, sb = (int32_t)b;
    switch (op) {
        case 0x46: *out = a == b; return 1;
        case 0x47: *out = a != b; return 1;
        case 0x48: *out = sa < sb; return 1;
        case 0x49: *out = a < b; return 1;
        case 0x4a: *out = sa > sb; return 1;
        case 0x4b: *out = a > b; return 1;
        case 0x4c: *out = sa <= sb; return 1;
        case 0x4d: *out = a <= b; return 1;
        case 0x4e: *out = sa >= sb; return 1;
        case 0x4f: *out = a >= b; return 1;
        case 0x6a: *out = a + b; return 1;
        case 0x6b: *out = a - b; return 1;
        case 0x6c: *out = a * b; return 1;
        case 0x71: *out = a & b; return 1;
        case 0x72: *out = a | b; return 1;
        case 0x73: *out = a ^ b; return 1;
        case 0x74: *out = a << (b & 31); return 1;
        case 0x75: *out = (uint32_t)(sa >> (b & 31)); return 1;
        case 0x76: *out = a >> (b & 31); return 1;
        case 0x77: *out = (a << (b & 31)) | (a >> ((32 - (b & 31)) & 31)); return 1;
        case 0x78: *out = (a >> (b & 31)) | (a << ((32 - (b & 31)) & 31)); return 1;
    }
    return 0;
}

/* Decode `lsl/lsr rd, rn, #k` (k in 1..31): returns rn | rd << 5 | k << 10 | left << 15, else -1. */
static int native_shift_word(uint32_t word) {
    unsigned rd = word & 31, rn = word >> 5 & 31, immr = word >> 16 & 63, imms = word >> 10 & 63;
    if ((word & 0xffe0fc00) == 0x53007c00 && immr) return (int)(rn | rd << 5 | immr << 10);
    if ((word & 0xffc00000) == 0x53000000 && imms < 31 && immr == ((imms + 1) & 31))
        return (int)(rn | rd << 5 | (31 - imms) << 10 | 1u << 15);
    return -1;
}

/* If the last two words are `lsr a, x, #k` and `lsl b, x, #(32-k)` (either order) producing
   the two operands of an orr, drop them and leave `ror _, x, #k` in jit->rotate. */
/* Variable rotates, `(x << r) | (x >>> (32 - r))` and `(x >>> r) | (x << (32 - r))`: the last
   four words are `lsl|lsr a, x, r; mov w4, #32; sub t, w4, r; lsr|lsl b, x, t`. Wasm masks shift
   counts to 5 bits and so does rorv, so these are `ror x, -r` and `ror x, r`. */
static int native_rotate_variable(NativeJit *jit, unsigned left, unsigned right) {
    unsigned pc = native_pc(jit);
    if (pc < 4 || jit->label_pc > pc - 4 || jit->target_pc > pc - 4) return 0;
    uint32_t w[4];
    memcpy(w, jit->code.data + jit->code.len - 16, 16);
    unsigned kind0 = w[0] & 0xffe0fc00, kind3 = w[3] & 0xffe0fc00;
    int left_first = kind0 == 0x1ac02000 && kind3 == 0x1ac02400, right_first = kind0 == 0x1ac02400 && kind3 == 0x1ac02000;
    if (!left_first && !right_first) return 0;
    unsigned a = w[0] & 31, x = w[0] >> 5 & 31, r = w[0] >> 16 & 31;
    unsigned t = w[2] & 31, b = w[3] & 31;
    if (w[1] != 0x52800404 || w[2] != (0x4b000080u | r << 16 | t) || (w[3] >> 5 & 31) != x || (w[3] >> 16 & 31) != t)
        return 0;
    if (a == x || a == r || a == t || t == x || t == r || t == 4 || x == 4 || r == 4 || a == b ||
        !((a == left && b == right) || (a == right && b == left)))
        return 0;
    jit->code.len -= 16;
    if (left_first) {
        native_emit(jit, 0x4b0003e4 | r << 16);  /* neg w4, r */
        r = 4;
    }
    jit->rotate = 0x1ac02c00 | r << 16 | x << 5;
    return 1;
}

static int native_rotate(NativeJit *jit, unsigned left, unsigned right) {
    if (jit->code.len < 8) return 0;
    uint32_t words[2];
    memcpy(words, jit->code.data + jit->code.len - 8, 8);
    int first = native_shift_word(words[0]), second = native_shift_word(words[1]);
    if (first < 0 || second < 0) return 0;
    unsigned x = first & 31, a = first >> 5 & 31, b = second >> 5 & 31;
    if (x != (unsigned)(second & 31) || a == x || a == b || !((a == left && b == right) || (a == right && b == left)))
        return 0;
    unsigned k1 = first >> 10 & 31, k2 = second >> 10 & 31, l1 = first >> 15 & 1, l2 = second >> 15 & 1;
    if (l1 == l2 || k1 + k2 != 32) return 0;
    unsigned amount = l1 ? k2 : k1;
    jit->code.len -= 8;
    jit->rotate = 0x13800000 | x << 16 | amount << 10 | x << 5;
    return 1;
}

/* Store a dirty cached word (only words at aligned addresses below 16 KiB become dirty). */
static void native_flush_entry(NativeJit *jit, int entry) {
    if (!(jit->dirty >> entry & 1)) return;
    jit->dirty &= ~(1u << entry);
    native_emit(jit, 0xb9000000u | (jit->cache[entry].address >> 2) << 10 | 19u << 5 | jit->cache[entry].reg);
}

/* Save cached words held in reg before it is used as scratch (x6: division and selects). */
static void native_claim(NativeJit *jit, unsigned reg) {
    for (unsigned dirty = jit->dirty; dirty; dirty &= dirty - 1)
        if (jit->cache[__builtin_ctz(dirty)].reg == reg) native_flush_entry(jit, (int)__builtin_ctz(dirty));
}

static void native_flush(NativeJit *jit) {
    while (jit->dirty) native_flush_entry(jit, __builtin_ctz(jit->dirty));
}

/* A label (or anything that may read or replace memory): save dirty words, forget all. */
static void native_barrier(NativeJit *jit) {
    native_flush(jit);
    jit->label_pc = native_pc(jit);
    for (unsigned i = 0; i < 4; i++) jit->frame[i].slot = ~0u;
}

/* Bitmask of cache entries still live: no label since the entry and no later write to its register. */
static unsigned native_cache_live(NativeJit *jit) {
    unsigned live = 0;
    for (int entry = 0; entry < 16; entry++)
        if (jit->cache[entry].pc >= jit->label_pc && jit->written[jit->cache[entry].reg] == jit->cache[entry].pc)
            live |= 1u << entry;
    return live;
}

/* Load the word at constant address `at` into `reg` (w4 is scratch for far addresses). */
static void native_load_word(NativeJit *jit, unsigned reg, unsigned at) {
    if (!(at & 3) && at < 16384) native_emit(jit, 0xb9400000u | (at >> 2) << 10 | 19u << 5 | reg);
    else {
        native_const(jit, 4, at);
        native_emit(jit, 0xb8604800u | 4u << 16 | 19u << 5 | reg);
    }
}

/* An operand temporary filled by `mov reg, wC` from a cached word (wC above the stack) is
   read from wC directly and the mov dropped. `skip` words emitted after the mov must not
   touch either register. */
static unsigned native_forward(NativeJit *jit, unsigned reg, unsigned top, unsigned base, unsigned skip) {
    unsigned pc = native_pc(jit);
    if (pc < skip + 1 || pc - skip - 1 < jit->label_pc) return reg;
    uint32_t word, after = 0;
    memcpy(&word, jit->code.data + (pc - skip - 1) * 4, 4);
    if ((word & 0xffe0ffe0) != 0x2a0003e0 || (word & 31) != reg) return reg;
    /* only a copy into an operand-stack temporary: a copy into a local defines the local */
    unsigned own = reg < 18 ? reg - 7 : reg - 11;
    if (reg < 7 || (reg >= 18 && reg <= 21) || reg > 28 || own < base) return reg;
    unsigned from = word >> 16 & 31, slot = from < 18 ? from - 7 : from - 11;
    /* x6 only when the operation is not signed division or remainder, which use it as scratch */
    int dedicated = from == 29 || from == 3 || from == 2 || (from == 6 && jit->forward6) || (from == 21 && jit->spare21) || (from == 20 && jit->guard) ||
                    (from == 30 && jit->spare30);
    for (unsigned i = 0; i < jit->extras; i++) dedicated |= from == jit->extra[i];
    if (!dedicated && (from < 7 || (from >= 18 && from <= 21) || from > 28 || slot < top + 1 || slot < base)) return reg;
    if (skip) {
        memcpy(&after, jit->code.data + (pc - 1) * 4, 4);
        unsigned d = after & 31, n = after >> 5 & 31, m = after >> 16 & 31;
        if (d == reg || d == from || n == reg || m == reg) return reg;
        memcpy(jit->code.data + (pc - 2) * 4, &after, 4);
    }
    jit->code.len -= 4;
    return from;
}

/* `mvn t, x` just emitted and consumed by and/orr/eor: fold into bic/orn/eon (Rn op ~Rm). The
   temporary t dies with the operation; no label may fall between the two. */
static int native_fold_not(NativeJit *jit, unsigned op, unsigned left, unsigned right, unsigned dest) {
    unsigned pc = native_pc(jit);
    if (!pc || jit->label_pc > pc - 1 || jit->target_pc > pc - 1) return 0;
    uint32_t word;
    memcpy(&word, jit->code.data + jit->code.len - 4, 4);
    if ((word & 0xffe0ffe0) != 0x2a2003e0) return 0;
    unsigned t = word & 31, x = word >> 16 & 31, other;
    if (t >= 32 || !(jit->dying >> t & 1)) return 0;
    if (left == t && right != t) other = right;
    else if (right == t && left != t) other = left;
    else return 0;
    if (t == 31 || x == 31) return 0;
    jit->code.len -= 4;
    uint32_t base = op == 0x71 ? 0x0a200000 : op == 0x72 ? 0x2a200000 : 0x4a200000;
    native_emit(jit, base | x << 16 | other << 5 | dest);
    return 1;
}

/* add/sub/and/orr/eor of a temporary the operation consumes, just made by `lsl` by 1-4, take
   the shift as a shifted-register operand. Only small left shifts: lsr, asr, ror and larger
   shifts as operands cost latency on Apple cores (SHA-256's sigma chains measured 4-6% slower). */
static int native_fold_shift(NativeJit *jit, unsigned op, unsigned left, unsigned right, unsigned dest) {
    unsigned pc = native_pc(jit);
    if (!pc || jit->label_pc > pc - 1 || jit->target_pc > pc - 1) return 0;
    uint32_t word;
    memcpy(&word, jit->code.data + jit->code.len - 4, 4);
    /* lsl #k is ubfm w, w, #(32 - k) & 31, #31 - k */
    unsigned imms = word >> 10 & 63, amount = 31 - imms;
    if ((word & 0xffc00000) != 0x53000000 || imms < 27 || imms > 30 || (word >> 16 & 63) != 32 - amount) return 0;
    unsigned t = word & 31, x = word >> 5 & 31, other;
    if (t == 31 || x == 31 || !(jit->dying >> t & 1)) return 0;
    if (right == t && left != t) other = left;
    else if (left == t && right != t && op != 0x6b) other = right;
    else return 0;
    uint32_t base = op == 0x6a ? 0x0b000000 : op == 0x6b ? 0x4b000000 : op == 0x71 ? 0x0a000000 : op == 0x72 ? 0x2a000000 : 0x4a000000;
    jit->code.len -= 4;
    native_emit(jit, base | x << 16 | amount << 10 | other << 5 | dest);
    return 1;
}

/* Decode an instruction the JIT emits: 2 if it writes *d from src[0..*srcs) with latency *lat,
   1 if it writes no register (stores, branches, compares), 0 if unknown. *plain: an ALU op or a
   register-offset memory load, which no bookkeeping besides `written` refers to. */
static int native_decode(uint32_t w, unsigned *d, unsigned *src, unsigned *srcs, unsigned *lat, int *plain) {
    unsigned n = w >> 5 & 31, m = w >> 16 & 31;
    *d = w & 31, *srcs = 0, *lat = 1, *plain = 1;
    if ((w & 0x1f000000) == 0x0b000000 || (w & 0x1f000000) == 0x0a000000) {     /* add/sub/logical, shifted */
        src[(*srcs)++] = n, src[(*srcs)++] = m;
        if (w >> 10 & 63) *lat = 2;
        return (w & 0x20000000) && *d == 31 ? 1 : 2;                            /* cmp, cmn, tst */
    }
    if ((w & 0x1f000000) == 0x11000000) {
        src[(*srcs)++] = n;
        return (w & 0x20000000) && *d == 31 ? 1 : 2;
    }
    if ((w & 0x1f800000) == 0x12000000 || (w & 0x1f800000) == 0x13000000) {    /* logical imm, bitfield */
        src[(*srcs)++] = n;
        return (w & 0x60000000) == 0x60000000 && *d == 31 && (w & 0x1f800000) == 0x12000000 ? 1 : 2;
    }
    if ((w & 0x1f800000) == 0x12800000) {                                       /* movz, movn, movk */
        *lat = 0;
        if ((w >> 29 & 3) == 3) src[(*srcs)++] = *d;
        return 2;
    }
    if ((w & 0x1f800000) == 0x13800000 || (w & 0x7fe00000) == 0x1a800000) {    /* extr, csel */
        src[(*srcs)++] = n, src[(*srcs)++] = m;
        return 2;
    }
    if ((w & 0x7fe00000) == 0x1ac00000) {                                       /* shifts by register, div */
        src[(*srcs)++] = n, src[(*srcs)++] = m;
        if ((w >> 10 & 63) < 4) *lat = 10;
        return 2;
    }
    if ((w & 0x7f000000) == 0x1b000000) {                                       /* madd, msub */
        src[(*srcs)++] = n, src[(*srcs)++] = m, src[(*srcs)++] = w >> 10 & 31;
        *lat = 3;
        return 2;
    }
    if ((w & 0xffe00c00) == 0xb8600800 || (w & 0xffe00c00) == 0x38600800) {    /* ldr, ldrb register offset */
        src[(*srcs)++] = n, src[(*srcs)++] = m;
        return 2;
    }
    *plain = 0;
    if ((w & 0xffc00000) == 0xb9400000 || (w & 0xffc00000) == 0x39400000) {    /* ldr, ldrb unsigned offset */
        src[(*srcs)++] = n;
        return 2;
    }
    if ((w & 0xffe00c00) == 0xb8200800 || (w & 0xffe00c00) == 0x38200800 ||
        (w & 0xffc00000) == 0xb9000000 || (w & 0xffc00000) == 0x39000000 ||
        (w & 0xff000010) == 0x54000000 || (w & 0x7e000000) == 0x34000000 || (w & 0xfc000000) == 0x14000000)
        return 1;                                                               /* stores, branches */
    return 0;
}

/* Estimated cycles from the start of the current straight-line run until `reg` holds its value
   as of instruction `pc` (exclusive). Loads count as early, since their addresses rarely sit
   on a loop-carried chain; an instruction it cannot decode counts as late. */
static unsigned native_depth(NativeJit *jit, unsigned reg, unsigned pc, int budget) {
    unsigned floor = jit->label_pc > jit->target_pc ? jit->label_pc : jit->target_pc;
    if (reg == 31) return 0;
    if (budget <= 0) return 4;
    for (unsigned at = pc; at > floor && pc - at < 48; ) {
        at--;
        uint32_t w;
        memcpy(&w, jit->code.data + at * 4, 4);
        unsigned d, src[3], srcs, lat;
        int plain, kind = native_decode(w, &d, src, &srcs, &lat, &plain);
        if (!kind) return 4;
        if (kind == 1 || d != reg) continue;
        int load = (w & 0x3f000000) == 0x38000000 || (w & 0x3f000000) == 0x39000000;
        if (load) return 1;
        unsigned deepest = 0;
        for (unsigned i = 0; i < srcs; i++) {
            unsigned k = native_depth(jit, src[i], at, budget - 1);
            if (k > deepest) deepest = k;
        }
        return deepest + lat;
    }
    return 0;
}

/* op(op(x, y), z) for associative, commutative add/eor/and/orr, with the inner result t a
   temporary consumed here: combine z with the earlier of x and y first, so the value that
   arrives last waits for one operation instead of two. Plain instructions emitted between the
   inner op and here (computing z) slide up one slot when they leave t, x and y alone. */
static int native_reassociate(NativeJit *jit, unsigned op, unsigned left, unsigned right, unsigned dest) {
    unsigned pc = native_pc(jit), t;
    if (left == right) return 0;
    uint32_t word, base = op == 0x6a ? 0x0b000000 : op == 0x71 ? 0x0a000000 : op == 0x72 ? 0x2a000000 : 0x4a000000;
    if (left < 32 && (jit->dying >> left & 1)) t = left;
    else if (right < 32 && (jit->dying >> right & 1)) t = right;
    else return 0;
    unsigned z = t == left ? right : left, inner = jit->written[t];
    if (inner >= pc || pc - inner > 8 || inner < jit->label_pc || inner < jit->target_pc || z == t || z == 31) return 0;
    memcpy(&word, jit->code.data + inner * 4, 4);
    if ((word & 0xffe0fc00) != base || (word & 31) != t) return 0;
    unsigned x = word >> 5 & 31, y = word >> 16 & 31;
    if (x == 31 || y == 31 || (x == t && y == t)) return 0;  /* without the inner op, t holds x or y again */
    for (unsigned at = inner + 1; at < pc; at++) {
        uint32_t w;
        memcpy(&w, jit->code.data + at * 4, 4);
        unsigned d, src[3], srcs, lat;
        int plain, kind = native_decode(w, &d, src, &srcs, &lat, &plain);
        if (kind != 2 || !plain || d == t || d == x || d == y || d == 31) return 0;
        for (unsigned i = 0; i < srcs; i++) if (src[i] == t) return 0;
    }
    unsigned dx = native_depth(jit, x, inner, 6), dy = native_depth(jit, y, inner, 6), dz = native_depth(jit, z, pc, 6);
    unsigned late = dx > dy ? x : y, early = dx > dy ? y : x, dl = dx > dy ? dx : dy;
    /* the first result goes to t unless t is the late operand; then to z if it is consumed too */
    unsigned first = late != t ? t : z < 32 && (jit->dying >> z & 1) ? z : 31;
    if (dz >= dl || z == late || first == 31) return 0;
    /* slide the instructions after `inner` up; fix the pcs `written` recorded for them */
    memmove(jit->code.data + inner * 4, jit->code.data + (inner + 1) * 4, (pc - inner - 1) * 4);
    jit->code.len -= 4;
    for (unsigned r = 0; r < 32; r++)
        if (jit->written[r] > inner && jit->written[r] < pc) jit->written[r]--;
    for (int e = 0; e < 16; e++) {
        if (jit->cache[e].pc > inner && jit->cache[e].pc < pc) jit->cache[e].pc--;
        if (jit->cache[e].use > inner && jit->cache[e].use < pc) jit->cache[e].use--;
    }
    for (int f = 0; f < 4; f++) {
        if (jit->frame[f].pc > inner && jit->frame[f].pc < pc) jit->frame[f].pc--;
        if (jit->frame[f].write > inner && jit->frame[f].write < pc) jit->frame[f].write--;
    }
    native_emit(jit, base | z << 16 | early << 5 | first);
    native_emit(jit, base | late << 16 | first << 5 | dest);
    return 1;
}

static void native_binary(NativeJit *jit, unsigned op, unsigned left, unsigned right, unsigned dest, int immediate) {
    unsigned operands = (right << 16) | (left << 5) | dest;
    if (!immediate && (op == 0x71 || op == 0x72 || op == 0x73) && native_fold_not(jit, op, left, right, dest)) return;
    if (!immediate && (op == 0x6a || op == 0x6b || (op >= 0x71 && op <= 0x73)) && native_fold_shift(jit, op, left, right, dest)) return;
    if (!immediate && (op == 0x6a || (op >= 0x71 && op <= 0x73)) && native_reassociate(jit, op, left, right, dest)) return;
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
            native_claim(jit, 6);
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

enum { LEAF_LIMIT = 192, NATIVE_LEAF_PARAMS = 16, NATIVE_INLINE_DEPTH = 2 };

/* A leaf inlines at its call sites: no locals or control flow, only parameters, constants,
   arithmetic, memory access and calls to leaves that call nothing (`nested`), ending with
   one value. Statements (stores) may come before the final expression. */
static void native_find_leaf(NativeFunction *table, unsigned total, unsigned index) {
    NativeFunction *function = &table[index];
    function->inspected = 1;
    NativeReader code = function->body;
    if (code.end - code.pos > LEAF_LIMIT || function->params > NATIVE_LEAF_PARAMS || native_uint(&code)) return;
    NativeReader expression = code;
    unsigned depth = 0, nested = 0;
    while (code.pos < code.end) {
        unsigned op = native_byte(&code);
        if (op == 0x0b) {
            if (code.pos == code.end && depth == 1) {
                function->leaf = expression;
                function->nested = nested;
            }
            return;
        }
        if (op == 0x20) {
            if (native_uint(&code) >= function->params) return;
            depth++;
        } else if (op == 0x41) {
            native_leb(&code, 1);
            depth++;
        } else if (op == 0x45 || op == 0x28 || op == 0x2d) {
            if (!depth) return;
            if (op != 0x45 && (native_uint(&code) > 2 || native_uint(&code))) return;
        } else if (op == 0x36 || op == 0x3a) {
            if (depth < 2 || native_uint(&code) > 2 || native_uint(&code)) return;
            depth -= 2;
        } else if (op == 0x10) {
            unsigned callee = native_uint(&code);
            if (callee >= total || callee == index) return;
            if (!table[callee].inspected) native_find_leaf(table, total, callee);
            if (!table[callee].leaf.pos || table[callee].nested || depth < table[callee].params) return;
            depth = depth + 1 - table[callee].params;
            nested = 1;
        } else if ((op >= 0x46 && op <= 0x4e) || (op >= 0x6a && op <= 0x78)) {
            if (depth < 2) return;
            depth--;
        } else return;
    }
}

/* Conservative local-access summary for register slots; 0 means "unknown, assume everything". */
static int native_memory_op(unsigned op) { return op == 0x28 || op == 0x2d || op == 0x36 || op == 0x3a; }

/* Skip one LEB128; NULL if it runs off the end or exceeds 32 bits. */
static const uint8_t *native_skip(const uint8_t *pos, const uint8_t *end) {
    for (unsigned shift = 0; pos < end && shift <= 28; shift += 7)
        if (!(*pos++ & 128)) return pos;
    return NULL;
}

/* Locals read (and written) in [pos, end). With depth >= 0 (the block nesting at pos), a
   write outside every block dominates the rest of the function, so later reads of that
   local do not count. */
static int native_scan(const uint8_t *pos, const uint8_t *end, unsigned *reads, unsigned *writes, int depth) {
    unsigned killed = 0;
    *reads = *writes = 0;
    while (pos < end) {
        unsigned op = *pos++;
        if (native_memory_op(op)) {
            if (!(pos = native_skip(pos, end)) || !(pos = native_skip(pos, end))) return 0;
        } else if (op == 0x02 || op == 0x03 || op == 0x04) {
            if (pos == end) return 0;
            pos++;
            if (depth >= 0) depth++;
        } else if (op == 0x0b) {
            if (depth > 0) depth--;
        } else if (op == 0x0c || op == 0x0d || op == 0x10 || op == 0x41 || (op >= 0x20 && op <= 0x22)) {
            unsigned value = 0, shift = 0, part;
            do {
                if (pos == end || shift > 28) return 0;
                part = *pos++;
                value |= (part & 127) << shift;
                shift += 7;
            } while (part & 128);
            if (op >= 0x20 && op <= 0x22 && value < REGISTER_SLOTS) {
                if (op == 0x20) *reads |= (1u << value) & ~killed;
                else {
                    *writes |= 1u << value;
                    if (!depth) killed |= 1u << value;
                }
            }
        } else if (!(op <= 0x01 || op == 0x05 || op == 0x0f || op == 0x1a || op == 0x1b ||
                     (op >= 0x45 && op <= 0x78))) return 0;
    }
    return 1;
}

/* For a loop body starting at `pos` (after `loop`): the position after its `end`, or NULL.
   `*safe` is set when every call inlines as a leaf and no branch leaves for anything but
   the block directly around the loop, so locals can live in memory for the loop's length. */
static const uint8_t *native_loop_end(const uint8_t *pos, const uint8_t *end, NativeFunction *table,
                                      unsigned total, int *safe) {
    unsigned depth = 0;
    *safe = 1;
    while (pos < end) {
        unsigned op = *pos++;
        if (native_memory_op(op)) {
            if (!(pos = native_skip(pos, end)) || !(pos = native_skip(pos, end))) return NULL;
        } else if (op == 0x02 || op == 0x03 || op == 0x04) {
            if (pos++ == end) return NULL;
            depth++;
        } else if (op == 0x0b) {
            if (!depth) return pos;
            depth--;
        } else if (op == 0x0c || op == 0x0d || op == 0x10 || op == 0x41 || (op >= 0x20 && op <= 0x22)) {
            unsigned value = 0, shift = 0, part;
            do {
                if (pos == end || shift > 28) return NULL;
                part = *pos++;
                value |= (part & 127) << shift;
                shift += 7;
            } while (part & 128);
            if ((op == 0x0c || op == 0x0d) && value > depth + 1) *safe = 0;
            if (op == 0x10) {
                if (value >= total) return NULL;
                if (!table[value].inspected) native_find_leaf(table, total, value);
                if (!table[value].leaf.pos) *safe = 0;
            }
        } else if (!(op <= 0x01 || op == 0x05 || op == 0x0f || op == 0x1a || op == 0x1b ||
                     (op >= 0x45 && op <= 0x78))) return NULL;
    }
    return NULL;
}

/* Does the block starting at pos (just past its blocktype) contain a call? 1 if unsure. */
/* Increments of local i in a loop body (pos just inside the loop): every write to i must be
   `local.get i; i32.const 1..63; i32.add; local.set i` outside nested loops. -1 otherwise. */
static int native_increments(const uint8_t *pos, const uint8_t *end, unsigned i) {
    unsigned depth = 0, loops = 0, loop_at[64];
    int count = 0;
    while (pos < end) {
        if (pos + 7 <= end && pos[0] == 0x20 && pos[1] == i && pos[2] == 0x41 && pos[3] >= 1 && pos[3] < 64 &&
            pos[4] == 0x6a && pos[5] == 0x21 && pos[6] == i) {
            if (loops) return -1;
            count++;
            pos += 7;
            continue;
        }
        unsigned op = *pos++;
        if (op == 0x21 || op == 0x22) {
            if (pos >= end || *pos == i || (*pos & 0x80)) return -1;
            pos++;
        } else if (op == 0x02 || op == 0x03 || op == 0x04) {
            if (pos++ >= end || depth >= 64) return -1;
            if (op == 0x03) loops++;
            loop_at[depth++] = op == 0x03;
        } else if (op == 0x0b) {
            if (!depth) return count;
            loops -= loop_at[--depth];
        } else if (native_memory_op(op)) {
            if (!(pos = native_skip(pos, end)) || !(pos = native_skip(pos, end))) return -1;
        } else if (op == 0x0c || op == 0x0d || op == 0x10 || op == 0x41 || op == 0x20) {
            if (!(pos = native_skip(pos, end))) return -1;
        } else if (!(op == 0x00 || op == 0x01 || op == 0x05 || op == 0x0f || op == 0x1a || op == 0x1b ||
                     (op >= 0x45 && op <= 0x78))) return -1;
    }
    return -1;
}

/* From just after an address expression: is the value now on top consumed by i32.store (after
   its value operand), with nothing else reading it? */
static int native_store_follows(const uint8_t *pos, const uint8_t *end, NativeFunction *table, unsigned total) {
    int depth = 1;
    while (pos < end) {
        unsigned op = *pos++;
        int pop = 0, push = 0;
        if (op == 0x20 || op == 0x41) {
            if (!(pos = native_skip(pos, end))) return 0;
            push = 1;
        } else if (op == 0x28 || op == 0x2d) {
            if (!(pos = native_skip(pos, end)) || !(pos = native_skip(pos, end))) return 0;
            pop = push = 1;
        } else if (op == 0x36 || op == 0x3a) {
            if (!(pos = native_skip(pos, end)) || !(pos = native_skip(pos, end))) return 0;
            return op == 0x36 && depth == 2;
        } else if (op == 0x10) {
            unsigned callee = 0, shift = 0;
            do {
                if (pos >= end || shift > 28) return 0;
                callee |= (*pos & 127u) << shift;
                shift += 7;
            } while (*pos++ & 128);
            if (callee >= total) return 0;
            pop = (int)table[callee].params;
            push = 1;
        } else if (op == 0x45) pop = push = 1;
        else if ((op >= 0x46 && op <= 0x4e) || (op >= 0x6a && op <= 0x78)) { pop = 2; push = 1; }
        else if (op == 0x1b) { pop = 3; push = 1; }
        else return 0;
        if (depth - pop < 1) return 0;  /* something else would read the address */
        depth += push - pop;
    }
    return 0;
}

static int native_block_calls(const uint8_t *pos, const uint8_t *end) {
    unsigned depth = 1;
    while (pos < end) {
        unsigned op = *pos++;
        if (op == 0x10) return 1;
        if (native_memory_op(op)) {
            if (!(pos = native_skip(pos, end)) || !(pos = native_skip(pos, end))) return 1;
        } else if (op == 0x02 || op == 0x03 || op == 0x04) {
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
        if (clean >> slot & 1) native_store(jit, NATIVE_REG(slot), slot);
    *saved = 1;
}

static void native_return(NativeJit *jit, unsigned result, int saved) {
    if (result != 5) native_emit(jit, 0x2a0003e5 | (result << 16));
    if (saved) native_emit(jit, 0xf840843e);
    native_emit(jit, 0xd65f03c0);
}

/* while (local cmp local|const 0..4095): rotate the guard to the loop bottom. The operand after
   the local ends at native_cond_op(p); a constant is one or two LEB bytes. */
static unsigned native_cond_op(const uint8_t *p) {
    return p[2] == 0x41 && (p[3] & 0x80) ? 5 : 4;
}

static unsigned native_cond_imm(const uint8_t *p) {
    return native_cond_op(p) == 5 ? (p[3] & 0x7fu) | (unsigned)p[4] << 7 : p[3];
}

static const uint8_t *native_rotatable(NativeReader code) {
    const uint8_t *p = code.pos;
    if (code.end - p < 9 || p[0] != 0x20 || p[1] >= 0x80) return NULL;
    if (!((p[2] == 0x20 && p[3] < 0x80) || (p[2] == 0x41 && p[3] < 0x40) ||
          (p[2] == 0x41 && (p[3] & 0x80) && p[4] < 0x20))) return NULL;
    unsigned at = native_cond_op(p), op = p[at];
    if (op != 0x46 && op != 0x47 && op != 0x48 && op != 0x4a && op != 0x4c && op != 0x4e) return NULL;
    return memcmp(p + at + 1, "\x45\x0d\x01", 3) ? NULL : p;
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

/* Every local.set, fused or not, records the write in the open blocks; only a small constant
   keeps the local known nonnegative. */
static void native_written(NativeJit *jit, NativeBlock *blocks, unsigned level, unsigned slot, int nonneg) {
    if (slot >= 32) return;
    /* A write after an inner bounded loop closed voids what that loop proved. */
    for (unsigned at = 0; at < level; at++) {
        blocks[at].nn_writes |= 1u << slot;
        blocks[at].inner &= ~(1u << slot);
    }
    if (nonneg) jit->nonneg |= 1u << slot;
    else jit->nonneg &= ~(1u << slot);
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
    jit->constants.len = 0;
    /* Inlined leaves (at most two deep): arguments start at `arguments`; the body's stack
       starts at `base`, just above the last argument that is a temporary needing its register. */
    struct { NativeReader resume; unsigned arguments, base, params, args[NATIVE_LEAF_PARAMS]; } inlines[NATIVE_INLINE_DEPTH];
    unsigned inlined = 0;
    unsigned level = 0, top = base;
    unsigned select_arm = 0;
    unsigned clean = 0;
    int saved = 0;
    /* Loop-carried cache. Pass 1 lowers a loop normally and records the words still cached
       at its back edge. If there are any, the code is rewound and pass 2 loads them before
       the loop, treats them as cached at its labels, and reloads any that died before each
       back edge. Stores write through, so a reload from memory is always correct. */
    struct { unsigned address, reg; } pins[16], before[16];
    unsigned pin_count = 0, pin_pass = 0, pin_level = 0, pin_entering = 0, before_count = 0;
    unsigned spill_mask = 0, spill_level = 0;
    unsigned pin_free = 0, pin_round = 0;  /* temporaries the first pass never wrote */
    jit->extras = 0;
    jit->nonneg = jit->scaled = 0;
    struct {
        const uint8_t *pos;
        size_t len;
        unsigned top, queued;
        int saved;
        unsigned nonneg;
        unsigned *links;
        NativeBlock *blocks;
    } pin_snap = {0};
    {
        unsigned reads, writes;
        if (!acc_pass && native_scan(code.pos, code.end, &reads, &writes, -1))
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
    native_barrier(jit);
    for (;;) {
        if (acc_pass && code.pos == accumulate.start && !inlined) {
            native_check(!level && top == base);
            if (rerun) {
                native_branch(jit, loop_pc);
                return;
            }
            if (acc_pass == 1) {
                native_save(jit, &saved, 0);
                native_emit(jit, 0xf8000001 | ((acc + 1) * 4) << 12);
                if (accumulate.op == 0x71) native_emit(jit, 0x12800000 | NATIVE_REG(acc));
                else if (accumulate.op == 0x6c) native_emit(jit, 0x52800020 | NATIVE_REG(acc));
                else native_write(jit, acc, 31);
                loop_pc = native_pc(jit);
                native_barrier(jit);
                acc_pass = 2;
            }
        }
        jit->spare30 = saved;
        if (top < 32 && (jit->scaled >> top)) native_error("internal error: scaled index read as a value");
        unsigned op = native_byte(&code);
        int immediate = 0;
        unsigned literal = 0;
        if (op == 0x41) {
            literal = native_leb(&code, 1);
            if (top > base && code.pos == jit->fold_at) {
                /* the add a native_scaled shift deferred its constant to */
                code.pos++;
                jit->fold_at = NULL;
                literal += jit->fold_add;
                op = 0x6a;
                if (!native_immediate(op, literal)) {
                    literal = 0u - literal;
                    op = 0x6b;
                }
                immediate = 1;
            } else if (top > base && code.pos < code.end && native_immediate(*code.pos, literal)) {
                op = native_byte(&code);
                immediate = 1;
                if ((op == 0x6a || op == 0x6b) && !native_is_const(values[top - 1])) {
                    unsigned shift = native_scaled(jit, &code, op, literal,
                        top >= base + 2 && native_is_const(values[top - 2]) ? &values[top - 2] : NULL);
                    if (shift) {
                        op = 0x74;
                        literal = shift;
                    }
                }
            }
        }
        /* A dirty word in a temporary register is stored before the stack can reach it. */
        for (unsigned dirty = jit->dirty; dirty; dirty &= dirty - 1) {
            unsigned entry = __builtin_ctz(dirty), reg = jit->cache[entry].reg, mine = reg == 29 || reg == 3 || reg == 2 || reg == 21 || reg == 20 || reg == 6 || reg == 30;
            for (unsigned i = 0; i < jit->extras; i++) mine |= reg == jit->extra[i];
            if (!mine && (reg < 18 ? reg - 7 : reg - 11) <= top) native_flush_entry(jit, (int)entry);
        }
        if (pin_pass && (op == 0x0c || op == 0x0d)) {
            unsigned live = native_cache_live(jit);
            before_count = 0;
            for (int entry = 0; entry < 16; entry++)
                if (live >> entry & 1) {
                    before[before_count].address = jit->cache[entry].address;
                    before[before_count++].reg = jit->cache[entry].reg;
                }
        }
        if ((op >= 0x02 && op <= 0x05) || (op >= 0x0c && op <= 0x0f) || (op == 0x0b && !inlined)) native_barrier(jit);
        switch (op) {
            case 0x00: native_branch(jit, jit->unreachable); break;
            case 0x28: case 0x2d: case 0x36: case 0x3a: {
                /* x19 = memory base, w20 = bytes - 3, w21 = bytes; addresses are unsigned. */
                native_check(jit->memory && native_uint(&code) <= 2 && native_uint(&code) == 0);
                int store = op >= 0x36, wide = op == 0x28 || op == 0x36;
                native_check(top >= base + 1 + store);
                unsigned value = store ? native_read(jit, values[--top], 5) : 0;
                unsigned dest = top - 1 < REGISTER_SLOTS ? NATIVE_REG(top - 1) : 5, access;
                if (native_is_const(values[top - 1])) {
                    /* Memory never grows under the JIT, so a constant address is checked here. */
                    uint64_t at = native_constant(jit, values[--top]);
                    if (at + (wide ? 4 : 1) > (uint64_t)jit->memory * 65536) {
                        native_branch(jit, jit->bounds);
                        if (store) break;
                        values[top] = top;
                        top++;
                        break;
                    }
                    unsigned live = native_cache_live(jit), width = wide ? 4 : 1;
                    /* Overlapping dirty words reach memory first, except one a word store replaces. */
                    for (int entry = 0; entry < 16; entry++)
                        if ((live >> entry & 1) && jit->cache[entry].address < at + width && jit->cache[entry].address + 4 > at &&
                            !(wide && jit->cache[entry].address == at))
                            native_flush_entry(jit, entry);
                    if (!store && wide)
                        for (int entry = 0; entry < 16; entry++)
                            if ((live >> entry & 1) && jit->cache[entry].address == at) {
                                jit->cache[entry].use = native_pc(jit);
                                if (jit->cache[entry].reg != dest)
                                    native_emit(jit, 0x2a0003e0 | jit->cache[entry].reg << 16 | dest);
                                values[top] = top;
                                native_write(jit, top++, dest);
                                goto memory_done;
                            }
                    if (store || wide) {
                        if (store)
                            for (int entry = 0; entry < 16; entry++)
                                if (jit->cache[entry].address < at + width && jit->cache[entry].address + 4 > at) live &= ~(1u << entry);
                        /* Keep the stored word in a spare register above the operand stack. */
                        /* x29, x3 and x2 (and w21 when free) belong to the cache alone; temporary
                           registers above the operand stack come next. A free register wins,
                           else the oldest entry holding a usable register is evicted. */
                        int victim = -1;
                        unsigned reg = 0, candidates[64], count = 0;
                        if (wide) {
                            candidates[count++] = 29;
                            candidates[count++] = 3;
                            candidates[count++] = 2;
                            if (jit->spare21) candidates[count++] = 21;
                            if (jit->guard) candidates[count++] = 20;  /* no bounds compares read w20 */
                            candidates[count++] = 6;   /* scratch only for division and selects */
                            if (saved) candidates[count++] = 30;
                            for (unsigned i = 0; i < jit->extras; i++) candidates[count++] = jit->extra[i];
                            for (unsigned slot = REGISTER_SLOTS - 1; slot >= top + 2 && slot >= base; slot--)
                                candidates[count++] = NATIVE_REG(slot);
                        }
                        unsigned taken = 0;  /* bit i: candidates[i] holds a live entry */
                        for (unsigned i = 0; i < count; i++)
                            for (int entry = 0; entry < 16; entry++)
                                if ((live >> entry & 1) && jit->cache[entry].reg == candidates[i]) taken |= 1u << i;
                        for (unsigned i = 0; i < count && !reg; i++)
                            if (!(taken >> i & 1)) reg = candidates[i];
                        if (reg) {
                            for (int entry = 0; entry < 16 && victim < 0; entry++)
                                if (!(live >> entry & 1)) victim = entry;
                        }
                        if (count && victim < 0) {
                            for (int entry = 0; entry < 16; entry++) {
                                if (!(live >> entry & 1)) continue;
                                int usable = 0;
                                for (unsigned i = 0; i < count; i++) usable |= jit->cache[entry].reg == candidates[i];
                                if (usable && (victim < 0 || jit->cache[entry].use < jit->cache[victim].use)) victim = entry;
                            }
                            if (victim >= 0) {
                                native_flush_entry(jit, victim);
                                reg = jit->cache[victim].reg;
                                live &= ~(1u << victim);
                            }
                        }
                        for (unsigned lost = jit->dirty & ~live; lost; lost &= lost - 1)
                            if (!store || !wide || jit->cache[__builtin_ctz(lost)].address != at)
                                native_error("internal error: unsaved cached word dropped");
                        jit->dirty &= live;  /* only a word this store replaces is dropped unsaved */
                        for (int entry = 0; entry < 16; entry++)
                            if (!(live >> entry & 1)) jit->cache[entry].pc = 0;
                        if (victim >= 0 && !store) {
                            /* Load into the cache register; the copy to dest is forwarded. */
                            if (!(at & 3) && at < 16384) native_emit(jit, 0xb9400000u | (unsigned)(at >> 2) << 10 | 19u << 5 | reg);
                            else {
                                native_const(jit, 4, (unsigned)at);
                                native_emit(jit, 0xb8604800u | 4u << 16 | 19u << 5 | reg);
                            }
                            jit->cache[victim].pc = native_pc(jit) - 1;
                            jit->cache[victim].address = (unsigned)at;
                            jit->cache[victim].reg = reg;
                            jit->cache[victim].use = native_pc(jit);
                            native_emit(jit, 0x2a0003e0 | reg << 16 | dest);
                            values[top] = top;
                            native_write(jit, top++, dest);
                            goto memory_done;
                        }
                        if (victim >= 0) {
                            if (!(top + 1 < REGISTER_SLOTS && values[top + 1] == top + 1 && value == NATIVE_REG(top + 1) &&
                                  native_retarget(jit, value, reg)))
                                native_emit(jit, 0x2a0003e0 | value << 16 | reg);
                            jit->cache[victim].pc = native_pc(jit) - 1;
                            jit->cache[victim].address = (unsigned)at;
                            jit->cache[victim].reg = reg;
                            jit->cache[victim].use = native_pc(jit);
                            value = reg;
                            if (!(at & 3) && at < 16384) {
                                jit->dirty |= 1u << victim;  /* stored at the next barrier or eviction */
                                break;
                            }
                        }
                    }
                    if (wide ? !(at & 3) && at < 16384 : at < 4096)
                        access = (wide ? 0xb9400000u | (unsigned)(at >> 2) << 10 : 0x39400000u | (unsigned)at << 10) | 19u << 5;
                    else {
                        native_const(jit, 4, (unsigned)at);
                        access = (wide ? 0xb8604800u : 0x38604800u) | 4u << 16 | 19u << 5;
                    }
                } else {
                    if (store) native_barrier(jit);  /* may alias any cached word */
                    else native_flush(jit);
                    unsigned address = native_read(jit, values[--top], 4);
                    unsigned scaled = top < 32 && (jit->scaled >> top & 1) ? 1u << 12 : 0;
                    if (top < 32) jit->scaled &= ~(1u << top);
                    native_check(!scaled || (wide && jit->guard));
                    if (jit->guard) {
                        /* Every 32-bit address plus the access width lands inside the reservation;
                           past `bytes` it faults and native_fault resumes at the bounds trap. */
                    } else if (!wide && jit->spare21) native_emit(jit, 0x7140001f | (jit->memory * 16) << 10 | address << 5);
                    else native_emit(jit, 0x6b00001f | (wide ? 20u : 21u) << 16 | address << 5);
                    if (!jit->guard) native_branch_if(jit, 2, jit->bounds);
                    access = (wide ? 0xb8604800u : 0x38604800u) | address << 16 | 19u << 5 | scaled;
                }
                if (store) {
                    native_emit(jit, (access & ~0x00400000u) | value);
                    break;
                }
                native_emit(jit, access | dest);
                values[top] = top;
                native_write(jit, top++, dest);
            memory_done:
                break;
            }
            case 0x02: case 0x03: case 0x04:
                native_check(level < 512 && native_byte(&code) == 0x40);
                if (op == 0x03 && level && blocks[level - 1].kind == 0x02 && top == base &&
                    native_reduction(jit, &code, base, &blocks[level - 1].exits)) {
                    jit->nonneg = 0;
                    for (unsigned at = 0; at < level; at++) blocks[at].nn_writes = ~0u, blocks[at].inner = 0;
                    break;
                }
                int pin_start = 0;
                if (op == 0x03 && !pin_pass && !acc_pass && !inlined && !select_arm && jit->memory && top == base) {
                    pin_snap.pos = code.pos - 2;
                    pin_snap.len = jit->code.len;
                    pin_snap.top = top;
                    pin_snap.queued = jit->queued;
                    pin_snap.saved = saved;
                    pin_snap.nonneg = jit->nonneg;
                    pin_snap.links = malloc(sizeof(unsigned) * 2 * (total ? total : 1));
                    pin_snap.blocks = malloc(sizeof(NativeBlock) * (level ? level : 1));
                    if (!pin_snap.links || !pin_snap.blocks) native_error("out of memory");
                    for (unsigned at = 0; at < total; at++) {
                        pin_snap.links[2 * at] = table[at].calls;
                        pin_snap.links[2 * at + 1] = table[at].tails;
                    }
                    memcpy(pin_snap.blocks, blocks, sizeof(NativeBlock) * level);
                    pin_pass = 1;
                    pin_level = level;
                    pin_count = 0;
                    pin_start = 1;
                    pin_free = pin_round = 0;
                } else if (op == 0x03 && pin_entering) {
                    pin_entering = 0;
                    pin_start = pin_pass == 1 ? 1 : 2;
                }
                if (!saved && native_block_calls(code.pos, code.end)) native_save(jit, &saved, clean);
                if (pin_start) {
                    /* Locals the loop never touches give their registers to the cache: store
                       them before the loop, reload them where the enclosing block ends (the
                       loop's only exit). */
                    int safe;
                    const uint8_t *loop_end = native_loop_end(code.pos, code.end, table, total, &safe);
                    unsigned reads, writes;
                    spill_mask = 0;
                    int canonical = loop_end && safe && level && blocks[level - 1].kind == 2 && blocks[level - 1].at == code.pos - 2 &&
                        loop_end < code.end && *loop_end == 0x0b && native_scan(code.pos, loop_end, &reads, &writes, -1);
                    if (canonical)
                        for (unsigned slot = 0; slot < base && slot < REGISTER_SLOTS; slot++)
                            if (!((reads | writes) >> slot & 1)) spill_mask |= 1u << slot;
                    if (!canonical) pin_free = 0;
                    jit->extras = 0;
                    for (unsigned slot = 0; slot < REGISTER_SLOTS; slot++)
                        if (spill_mask >> slot & 1) {
                            native_store(jit, NATIVE_REG(slot), slot);
                            jit->extra[jit->extras++] = NATIVE_REG(slot);
                        }
                    for (unsigned slot = base; slot < REGISTER_SLOTS; slot++)
                        if (pin_free >> slot & 1) jit->extra[jit->extras++] = NATIVE_REG(slot);
                    spill_level = level - 1;
                    if (pin_start == 2) {
                        unsigned first = native_pc(jit);
                        for (int entry = 0; entry < 16; entry++) jit->cache[entry].pc = 0;
                        for (unsigned pin = 0; pin < pin_count; pin++) {
                            native_load_word(jit, pins[pin].reg, pins[pin].address);
                            jit->cache[pin].pc = jit->cache[pin].use = native_pc(jit) - 1;
                            jit->cache[pin].address = pins[pin].address;
                            jit->cache[pin].reg = pins[pin].reg;
                        }
                        jit->label_pc = first;
                    }
                }
                blocks[level] = (NativeBlock){op, native_pc(jit), 0, 0, code.pos, NULL, 0, 0, 0, 0};
                blocks[level].nn_in = jit->nonneg;
                if (op == 0x03 && level && blocks[level - 1].kind == 0x02) blocks[level].cond = native_rotatable(code);
                if (op == 0x03) {
                    /* Back edges join at the loop start: forget locals the loop writes, after
                       proving `while (i < C)` keeps an increasing i in [0, 2^20). */
                    int safe;
                    unsigned reads, writes;
                    const uint8_t *loop_end = native_loop_end(code.pos, code.end, table, total, &safe);
                    const uint8_t *p = blocks[level].cond;
                    if (loop_end && native_scan(code.pos, loop_end, &reads, &writes, -1)) {
                        if (p && !acc_pass && !inlined && p[2] == 0x41 && p[1] < 32 && (jit->nonneg >> p[1] & 1) &&
                            (p[native_cond_op(p)] == 0x48 || p[native_cond_op(p)] == 0x4c) &&
                            blocks[level - 1].at == code.pos - 2 && loop_end < code.end && *loop_end == 0x0b) {
                            int count = native_increments(code.pos, loop_end, p[1]);
                            if (count >= 0 && native_cond_imm(p) + 1 + 64u * (unsigned)count < (1u << 20))
                                blocks[level].bounded = 1u << p[1];
                        }
                        jit->nonneg &= ~writes;
                    } else jit->nonneg = 0;
                }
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
                jit->nonneg = branch->nn_in & ~branch->nn_writes;  /* the else arm starts from the if */
                branch->kind = 5;
                branch->exits = 0;
                native_link(jit, &branch->exits);
                break;
            }
            case 0x0b:
                if (inlined) {
                    unsigned arguments = inlines[inlined - 1].arguments;
                    native_check(top == inlines[inlined - 1].base + 1 && code.pos == code.end);
                    unsigned result = values[top - 1];
                    if (native_is_const(result)) values[arguments] = result;
                    else if (result < base || result == arguments) values[arguments] = result;
                    else if (arguments < REGISTER_SLOTS && result < REGISTER_SLOTS &&
                             native_retarget(jit, NATIVE_REG(result), NATIVE_REG(arguments))) values[arguments] = arguments;
                    else {
                        native_write(jit, arguments, native_read(jit, result, 5));
                        values[arguments] = arguments;
                    }
                    top = arguments + 1;
                    code = inlines[--inlined].resume;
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
                if (pin_pass && level - 1 == pin_level) {
                    if (pin_pass == 1 && pin_count) {
                        /* Operand-stack registers the loop never wrote hold nothing in it: run
                           the first pass again with them lent to the cache, then pin. */
                        unsigned start = (unsigned)(pin_snap.len / 4), rerun = 0;
                        if (!pin_round) {
                            for (unsigned slot = base; slot < REGISTER_SLOTS; slot++)
                                if (jit->written[NATIVE_REG(slot)] < start) pin_free |= 1u << slot;
                            pin_round = 1;
                            rerun = pin_free != 0;
                        }
                        jit->code.len = pin_snap.len;
                        jit->queued = pin_snap.queued;
                        saved = pin_snap.saved;
                        jit->nonneg = pin_snap.nonneg;
                        top = pin_snap.top;
                        level = pin_level;
                        for (unsigned at = 0; at < total; at++) {
                            table[at].calls = pin_snap.links[2 * at];
                            table[at].tails = pin_snap.links[2 * at + 1];
                        }
                        memcpy(blocks, pin_snap.blocks, sizeof(NativeBlock) * level);
                        code.pos = pin_snap.pos;
                        pin_pass = rerun ? 1 : 2;
                        if (rerun) pin_count = 0;
                        pin_entering = 1;
                        spill_mask = 0;
                        jit->extras = 0;
                        native_barrier(jit);
                        break;
                    }
                    pin_pass = 0;
                    free(pin_snap.links);
                    free(pin_snap.blocks);
                }
                native_patch(jit, blocks[--level].exits, native_pc(jit), 0x14000000);
                {
                    NativeBlock *closed = &blocks[level];
                    jit->nonneg = (jit->nonneg & closed->nn_in & ~closed->nn_writes) | closed->inner | closed->bounded;
                    if (closed->kind == 3 && closed->bounded && level) blocks[level - 1].inner |= closed->bounded;
                }
                if ((spill_mask || jit->extras) && level == spill_level) {
                    for (unsigned slot = 0; slot < REGISTER_SLOTS; slot++)
                        if (spill_mask >> slot & 1) native_load(jit, NATIVE_REG(slot), slot);
                    spill_mask = 0;
                    jit->extras = 0;
                }
                break;
            case 0x0c: case 0x0d: {
                unsigned distance = native_uint(&code);
                native_check(distance < level && top == base + (op == 0x0d));
                NativeBlock *target = &blocks[level - distance - 1];
                if (pin_pass == 1 && level - distance - 1 == pin_level) {
                    memcpy(pins, before, sizeof(before));
                    pin_count = before_count;
                } else if (pin_pass == 2 && level - distance - 1 == pin_level) {
                    for (unsigned pin = 0; pin < pin_count; pin++) {
                        int kept = 0;
                        for (unsigned at = 0; at < before_count; at++)
                            kept |= before[at].address == pins[pin].address && before[at].reg == pins[pin].reg;
                        if (!kept) native_load_word(jit, pins[pin].reg, pins[pin].address);
                    }
                }
                if (op == 0x0c && !distance && target->kind == 3 && target->body &&
                    code.pos < code.end && *code.pos == 0x0b) {
                    const uint8_t *p = target->cond;
                    int imm = p[2] == 0x41;
                    unsigned op_at = native_cond_op(p);
                    unsigned left = native_read(jit, p[1], 4), right = imm ? native_cond_imm(p) : native_read(jit, p[3], 5);
                    int offset = (int)target->body - (int)native_pc(jit) - 1;
                    if (offset >= -(1 << 18)) {
                        native_binary(jit, p[op_at], left, right, 31, imm);
                        native_unsaved(jit);
                        native_emit(jit, 0x54000000 | (((unsigned)offset & 0x7ffff) << 5) | native_condition(p[op_at]));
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
                    native_binary(jit, accumulate.op, NATIVE_REG(acc), native_read(jit, values[top], 5), 5, 0);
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
                if (!table[index].inspected) native_find_leaf(table, total, index);
                if (table[index].leaf.pos && inlined < NATIVE_INLINE_DEPTH && top <= 4096 - LEAF_LIMIT) {
                    unsigned arguments = top - table[index].params, leaf_base = arguments;
                    for (unsigned slot = arguments; slot < top; slot++) {
                        inlines[inlined].args[slot - arguments] = values[slot];
                        if (values[slot] == slot) leaf_base = slot + 1;
                    }
                    inlines[inlined].resume = code;
                    inlines[inlined].arguments = arguments;
                    inlines[inlined].base = leaf_base;
                    inlines[inlined].params = table[index].params;
                    inlined++;
                    top = leaf_base;
                    code = table[index].leaf;
                    break;
                }
                native_check(!inlined);  /* leaves only call leaves that call nothing */
                native_barrier(jit);     /* the callee reuses every temporary register */
                if (acc_pass == 2 && code.pos == accumulate.after && !inlined) {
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
                                     native_retarget(jit, NATIVE_REG(top - 1), NATIVE_REG(count - 1));
                    for (unsigned slot = 0; slot + moved < count; slot++)
                        native_write(jit, slot, native_read(jit, arg0 + slot, 4));
                    native_binary(jit, accumulate.op, NATIVE_REG(acc), native_read(jit, values[base], 4), NATIVE_REG(acc), 0);
                    for (unsigned slot = params; slot < original_base; slot++) native_write(jit, slot, 31);
                    native_emit(jit, 0xd1004021);
                    top = base;
                    code.pos = body_start;
                    rerun = 1;
                    break;
                }
                int tail = acc_pass != 2 && !inlined && index != self && code.pos < code.end &&
                           (*code.pos == 0x0f || (!level && *code.pos == 0x0b));
                if (tail) {
                    unsigned count = table[index].params, arg0 = top - count;
                    for (unsigned slot = arg0; slot < top; slot++) {
                        if (values[slot] == slot && slot >= REGISTER_SLOTS) continue;
                        native_store(jit, native_read(jit, values[slot], 4), slot);
                        values[slot] = slot;
                    }
                    for (unsigned slot = 0; slot < count; slot++) {
                        if (slot < REGISTER_SLOTS) native_load(jit, NATIVE_REG(slot), arg0 + slot);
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
                    int depth = (int)level;
                    for (unsigned at = 0; at < level; at++)
                        if (blocks[at].kind == 3) { from = blocks[at].at; depth = (int)at + 1; break; }
                    unsigned writes;
                    /* The accumulator loop runs the leading statements after the last one. */
                    if (acc_pass == 2) { from = body_start; depth = -1; }
                    if (inlined) depth = -1;
                    if (!native_scan(from, code.end, &live, &writes, depth)) live = UINT32_MAX;
                    if (acc_pass == 2) live |= 1u << acc;
                    live &= (1u << (base < REGISTER_SLOTS ? base : REGISTER_SLOTS)) - 1;
                    for (unsigned slot = base; slot < top; slot++)
                        if (values[slot] < REGISTER_SLOTS) live |= 1u << values[slot];
                }
                for (unsigned slot = 0; slot < top && slot < REGISTER_SLOTS; slot++)
                    if ((live >> slot & 1) && !(clean >> slot & 1)) native_store(jit, NATIVE_REG(slot), slot);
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
                    else if (native_is_const(source)) native_const(jit, NATIVE_REG(arg), native_constant(jit, source));
                    else if (source >= REGISTER_SLOTS) native_load(jit, NATIVE_REG(arg), source);
                    else if (source != arg) native_emit(jit, 0x2a0003e0 | (NATIVE_REG(source) << 16) | NATIVE_REG(arg));
                }
                if (bounce)
                    for (unsigned arg = 0; arg < in_registers; arg++) native_load(jit, NATIVE_REG(arg), top + arg);
                native_frame(jit, top, 0);
                if (!table[index].calls && !table[index].tails) jit->queue[jit->queued++] = index;
                native_link(jit, &table[index].calls);
                native_frame(jit, top, 1);
                for (unsigned slot = 0; slot < top && slot < REGISTER_SLOTS; slot++)
                    if (live >> slot & 1) native_load(jit, NATIVE_REG(slot), slot);
                values[top] = top;
                native_write(jit, top++, 5);
                break;
            }
            case 0x20: case 0x21: {
                unsigned slot = native_uint(&code);
                if (inlined) {
                    native_check(op == 0x20 && slot < inlines[inlined - 1].params && top < 4096);
                    values[top++] = inlines[inlined - 1].args[slot];
                    break;
                }
                native_check(slot < base);
                if (op == 0x20) {
                    native_check(top < 4096);
                    unsigned bounded = 0;
                    for (unsigned at = 0; at < level; at++)
                        if (blocks[at].kind == 3) bounded |= blocks[at].bounded;
                    if (jit->guard && !select_arm && slot < 32 && slot < REGISTER_SLOTS && (bounded >> slot & 1)) {
                        /* c + (i +- k) * 4 with i in [0, 2^20) never wraps, so the address is
                           (i + (c +- 4k)/4) scaled by the load or store: one add, no shift. */
                        const uint8_t *q = code.pos, *end = code.end;
                        uint32_t adj = 0, d;
                        int64_t sum = -1;
                        unsigned slot_at = top;
                        if (q + 1 < end && q[0] == 0x41) {
                            const uint8_t *r = q + 1;
                            if (native_peek_leb(&r, end, &adj) && r < end && (*r == 0x6a || *r == 0x6b)) {
                                adj = *r == 0x6a ? adj : 0u - adj;
                                q = r + 1;
                            } else adj = 0;
                        }
                        if (q + 2 < end && q[0] == 0x41 && ((q[1] == 4 && q[2] == 0x6c) || (q[1] == 2 && q[2] == 0x74))) {
                            q += 3;
                            int64_t scaled_adj = (int64_t)(int32_t)adj * 4;
                            if (q < end && *q == 0x6a && top > base && native_is_const(values[top - 1])) {
                                sum = (int64_t)(int32_t)native_constant(jit, values[top - 1]) + scaled_adj;
                                slot_at = top - 1;
                                q++;
                            } else if (q < end && *q == 0x41) {
                                const uint8_t *r = q + 1;
                                if (native_peek_leb(&r, end, &d) && r < end && *r == 0x6a) {
                                    sum = (int64_t)(int32_t)d + scaled_adj;
                                    q = r + 1;
                                }
                            }
                        }
                        int consumer = 0;
                        if (sum >= 0 && sum < 16384 && !(sum & 3) && slot_at < REGISTER_SLOTS && slot_at < 32 && q < end) {
                            if (*q == 0x28) {
                                const uint8_t *r = q + 1;
                                uint32_t align, offset;
                                /* Loads of an earlier iteration's word (adj != 0) sit on a store-forwarding
                                   chain, where the scaled form measured slower (SHA-1 schedule, 8%). */
                                consumer = !adj && native_peek_leb(&r, end, &align) && native_peek_leb(&r, end, &offset) && align <= 2 && !offset;
                            } else consumer = native_store_follows(q, end, table, total);
                        }
                        if (consumer) {
                            unsigned dest = NATIVE_REG(slot_at), src = NATIVE_REG(slot);
                            if (sum) native_emit(jit, 0x11000000u | (unsigned)(sum >> 2) << 10 | src << 5 | dest);
                            else native_emit(jit, 0x2a0003e0u | src << 16 | dest);
                            values[slot_at] = slot_at;
                            top = slot_at + 1;
                            jit->scaled |= 1u << slot_at;
                            code.pos = q;
                            break;
                        }
                    }
                    values[top++] = slot;
                } else {
                    native_check(top == base + 1);
                    uint32_t k = native_is_const(values[top - 1]) ? native_constant(jit, values[top - 1]) : 1u << 31;
                    native_written(jit, blocks, level, slot, k < (1u << 20) && !select_arm);
                    if (!select_arm && slot < REGISTER_SLOTS && native_is_const(values[top - 1])) {
                        top--;
                        /* the same one-instruction constant written last in this straight-line run is
                           still there (`r = f()` with an inlined f returning 0, in a loop) */
                        unsigned reg = NATIVE_REG(slot), prev = jit->written[reg], len = jit->code.len;
                        native_const(jit, reg, native_constant(jit, values[top]));
                        uint32_t was, now;
                        if (jit->code.len == len + 4 && prev < len / 4 && prev >= jit->label_pc && prev >= jit->target_pc) {
                            memcpy(&was, jit->code.data + prev * 4, 4);
                            memcpy(&now, jit->code.data + len, 4);
                            if (was == now) jit->code.len = len, jit->written[reg] = prev;
                        }
                        break;
                    }
                    unsigned value = native_read(jit, values[--top], 5);
                    if (select_arm == 1) {
                        native_emit(jit, 0x2a0003e6 | (value << 16));
                        native_check(native_byte(&code) == 0x05);
                        select_arm = 2;
                    } else if (select_arm == 2) {
                        unsigned dest = slot < REGISTER_SLOTS ? NATIVE_REG(slot) : 5;
                        native_emit(jit, 0x1a8010c0 | (value << 16) | dest);
                        native_write(jit, slot, dest);
                        native_check(native_byte(&code) == 0x0b);
                        select_arm = 0;
                    } else if (!(slot < REGISTER_SLOTS && value == NATIVE_REG(top) && top >= base && values[top] == top &&
                                 native_retarget(jit, value, NATIVE_REG(slot)))) native_write(jit, slot, value);
                }
                break;
            }
            case 0x41: {
                native_check(top < 4096);
                values[top++] = native_new_const(jit, literal);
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
                native_claim(jit, 6);
                unsigned if_true = native_read(jit, values[--top], 6);
                unsigned slot = top;
                if (code.pos < code.end && *code.pos == 0x21) {
                    code.pos++;
                    slot = native_uint(&code);
                    native_check(slot < base);
                    native_written(jit, blocks, level, slot, 0);
                } else {
                    values[top] = top;
                    slot = top++;
                }
                unsigned dest = slot < REGISTER_SLOTS ? NATIVE_REG(slot) : 5;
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
#define CONSTANT(value) native_constant(jit, value)
                if (!immediate && (op == 0x6a || op == 0x6c || op == 0x71 || op == 0x72 || op == 0x73) &&
                    native_is_const(values[top - 2]) && !native_is_const(values[top - 1]) &&
                    native_immediate(op, CONSTANT(values[top - 2]))) {
                    unsigned swap = values[top - 2];  /* commutative: constant on the right */
                    values[top - 2] = values[top - 1];
                    values[top - 1] = swap;
                }
                if (!immediate && native_is_const(values[top - 1]) && native_immediate(op, CONSTANT(values[top - 1]))) {
                    literal = CONSTANT(values[--top]);
                    immediate = 1;
                }
                if (native_is_const(values[top - 1 - !immediate]) && (immediate || native_is_const(values[top - 1]))) {
                    unsigned b = immediate ? literal : CONSTANT(values[top - 1]), a = CONSTANT(values[top - 1 - !immediate]), folded;
                    if (native_fold(op, a, b, &folded)) {
                        top -= !immediate;
#undef CONSTANT
                        values[top - 1] = native_new_const(jit, folded);
                        break;
                    }
                }
                if (op == 0x73 && (immediate ? literal : native_is_const(values[top - 1]) ?
                                   native_constant(jit, values[top - 1]) : 0) == 0xffffffffu) {
                    top -= !immediate;  /* x ^ -1 is mvn */
                    unsigned value = native_read(jit, values[top - 1], 4), slot = top - 1;
                    values[slot] = slot;
                    unsigned dest = slot < REGISTER_SLOTS ? NATIVE_REG(slot) : 5;
                    native_emit(jit, 0x2a2003e0 | value << 16 | dest);
                    native_write(jit, slot, dest);
                    break;
                }
                unsigned right = immediate ? literal : native_read(jit, values[--top], 5);
                unsigned left = native_read(jit, values[top - 1], 4);
                unsigned dying = 0;
                if (!immediate && values[top] == top && top >= base && top < REGISTER_SLOTS) dying |= 1u << NATIVE_REG(top);
                if (values[top - 1] == top - 1 && top - 1 >= base && top - 1 < REGISTER_SLOTS) dying |= 1u << NATIVE_REG(top - 1);
                jit->forward6 = op != 0x6d && op != 0x6f;
                if (!immediate) {
                    unsigned forwarded = native_forward(jit, right, top, base, 0), was = left;
                    left = native_forward(jit, left, top, base, 0);
                    if (left == was) left = native_forward(jit, left, top, base, 1);
                    right = forwarded;
                } else left = native_forward(jit, left, top, base, 0);
                jit->forward6 = 0;
                if (op == 0x72 && !immediate && values[top] == top && values[top - 1] == top - 1 &&
                    (native_rotate(jit, left, right) || native_rotate_variable(jit, left, right))) {
                    unsigned slot = top - 1;
                    if (!select_arm && top == base + 1 && code.pos < code.end && *code.pos == 0x21) {
                        code.pos++;
                        slot = native_uint(&code);
                        native_check(slot < base);
                        native_written(jit, blocks, level, slot, 0);
                        top--;
                    } else values[slot] = slot;
                    unsigned dest = slot < REGISTER_SLOTS ? NATIVE_REG(slot) : 5;
                    native_emit(jit, jit->rotate | dest);
                    native_write(jit, slot, dest);
                    break;
                }
                if (op >= 0x46 && op <= 0x4e && top == base + 1 && level >= 2 &&
                    blocks[level - 2].kind == 2 && code.end - code.pos >= 3 &&
                    !memcmp(code.pos, "\x45\x0d\x01", 3)) {
                    native_flush(jit);
                    native_binary(jit, op, left, right, 31, immediate);
                    if (native_short(code)) native_link_short(jit, &blocks[level - 2].exits, 0x80000000 | (native_condition(op) ^ 1) << 26);
                    else {
                        native_emit(jit, 0x54000040 | native_condition(op));
                        native_link(jit, &blocks[level - 2].exits);
                    }
                    code.pos += 3;
                    top--;
                    if (blocks[level - 1].kind == 3 && blocks[level - 1].cond && code.pos == blocks[level - 1].cond + native_cond_op(blocks[level - 1].cond) + 4) {
                        blocks[level - 1].body = native_pc(jit);
                        if (pin_pass == 2 && level - 1 == pin_level) {
                            /* Only the preloaded words are valid on every path into the body. */
                            unsigned live = native_cache_live(jit);
                            for (int entry = 0; entry < 16; entry++) {
                                int pinned = 0;
                                for (unsigned pin = 0; pin < pin_count; pin++)
                                    pinned |= pins[pin].address == jit->cache[entry].address && pins[pin].reg == jit->cache[entry].reg;
                                if (!(live >> entry & 1) || !pinned) {
                                    native_flush_entry(jit, entry);
                                    jit->cache[entry].pc = 0;
                                }
                            }
                        } else native_barrier(jit);
                    }
                    break;
                }
                if (op >= 0x46 && op <= 0x4e && top == base + 1 && level < 512 && code.end - code.pos >= 2 &&
                    code.pos[0] == 0x04 && code.pos[1] == 0x40 &&
                    !native_selectable((NativeReader){code.pos + 2, code.end})) {
                    native_flush(jit);
                    native_binary(jit, op, left, right, 31, immediate);
                    code.pos += 2;
                    top--;
                    if (!saved && native_block_calls(code.pos, code.end)) native_save(jit, &saved, clean);
                    blocks[level] = (NativeBlock){4, native_pc(jit), 0, 0, code.pos, NULL, 0, 0, 0, 0};
                    blocks[level].nn_in = jit->nonneg;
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
                    native_written(jit, blocks, level, slot, 0);
                    top--;
                } else values[slot] = slot;
                unsigned dest = slot < REGISTER_SLOTS ? NATIVE_REG(slot) : 5;
                jit->dying = dying;
                native_binary(jit, op, left, right, dest, immediate);
                jit->dying = 0;
                native_write(jit, slot, dest);
            }
        }
    }
}

static unsigned native_trap(NativeJit *jit, unsigned reason) {
    unsigned target = native_pc(jit);
    native_emit(jit, 0xd2c00000 | (reason << 5));
    native_branch(jit, jit->exit);
    return target;
}

/* Guard-page memory: a fault inside JIT code on the reservation resumes at the bounds trap,
   which only needs sp (the trampoline frame, holding the C return address), untouched by generated code. */
enum { NATIVE_RESERVE_SHIFT = 32 };
static uintptr_t native_code_lo, native_code_hi, native_heap_lo, native_heap_hi, native_bounds_at;

static void native_fault(int signal, siginfo_t *info, void *context) {
    ucontext_t *uc = context;
    uintptr_t pc = (uintptr_t)uc->uc_mcontext->__ss.__pc, at = (uintptr_t)info->si_addr;
    if (pc >= native_code_lo && pc < native_code_hi && at >= native_heap_lo && at < native_heap_hi) {
        uc->uc_mcontext->__ss.__pc = native_bounds_at;
        return;
    }
    struct sigaction fallback = {0};
    fallback.sa_handler = SIG_DFL;
    sigaction(signal, &fallback, NULL);  /* re-executes the faulting access and dies normally */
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
    unsigned memory_pages = 0;
    if (reader.pos < reader.end && *reader.pos == 5) {
        NativeReader memories = native_section(&reader, 5);
        native_check(native_uint(&memories) == 1);
        unsigned limits = native_byte(&memories);
        native_check(limits <= 1);
        memory_pages = native_uint(&memories);
        if (limits) native_check(native_uint(&memories) >= memory_pages);
        native_check(memories.pos == memories.end && memory_pages >= 1 && memory_pages <= 16384);
    }
    NativeReader names = native_section(&reader, 7);
    unsigned published = native_uint(&names), selected = total;
    size_t length = strlen(entry);
    while (published--) {
        NativeReader name = native_slice(&names);
        unsigned kind = native_byte(&names), index = native_uint(&names);
        if (kind == 2) {
            native_check(memory_pages && !index);
            continue;
        }
        native_check(!kind && index < total);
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
    for (unsigned i = 0; i < 4; i++) jit.frame[i].slot = ~0u;
    uint32_t bytes = memory_pages * 65536u;
    size_t reserve = ((size_t)1 << NATIVE_RESERVE_SHIFT) + 65536;
    uint8_t *heap = NULL;
    if (bytes) {
        heap = getenv("BOLT_NO_GUARD") ? MAP_FAILED : mmap(NULL, reserve, PROT_NONE, MAP_PRIVATE | MAP_ANON, -1, 0);
        if (heap != MAP_FAILED && mprotect(heap, bytes, PROT_READ | PROT_WRITE) == 0) jit.guard = 1;
        else {
            if (heap != MAP_FAILED) munmap(heap, reserve);
            reserve = bytes;
            heap = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
            if (heap == MAP_FAILED) { perror("mmap memory"); exit(1); }
        }
    }
    jit.queue = resize(NULL, total * sizeof(*jit.queue));
    jit.queue[jit.queued++] = selected;
    jit.memory = memory_pages;
    jit.spare21 = jit.guard || (memory_pages && memory_pages * 16 <= 4095);
    /* run(frames, return stack, memory, bytes): x19-x28 are callee-saved, so keep them on sp. */
    native_emit(&jit, 0xa9ba53f3);
    native_emit(&jit, 0xa9015bf5);
    native_emit(&jit, 0xa90263f7);
    native_emit(&jit, 0xa9036bf9);
    native_emit(&jit, 0xa90473fb);
    native_emit(&jit, 0xf9002bfd);  /* x29 is a cache register */
    native_emit(&jit, 0xaa0203f3);
    native_emit(&jit, 0x51000c74);
    native_emit(&jit, 0x2a0303f5);
    native_emit(&jit, 0xf9002ffe);  /* the C return address sits on sp, leaving x2 to the cache */
    for (unsigned slot = 0; slot < table[selected].params && slot < REGISTER_SLOTS; slot++)
        native_load(&jit, NATIVE_REG(slot), slot);
    native_link(&jit, &table[selected].calls);
    native_emit(&jit, 0x2a0503e0);
    jit.exit = native_pc(&jit);
    native_emit(&jit, 0xf9402ffe);
    native_emit(&jit, 0xf9402bfd);
    native_emit(&jit, 0xa94473fb);
    native_emit(&jit, 0xa9436bf9);
    native_emit(&jit, 0xa94263f7);
    native_emit(&jit, 0xa9415bf5);
    native_emit(&jit, 0xa8c653f3);
    native_emit(&jit, 0xd65f03c0);
    jit.unreachable = native_trap(&jit, 1);
    jit.zero = native_trap(&jit, 2);
    jit.overflow = native_trap(&jit, 3);
    jit.exhausted = native_trap(&jit, 4);
    jit.bounds = native_trap(&jit, 5);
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
    free(jit.constants.data);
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
    uint64_t (*run)(uint32_t *, uint32_t *, uint8_t *, uint32_t) = memory;
    if (jit.guard) {
        native_code_lo = (uintptr_t)memory;
        native_code_hi = native_code_lo + jit.code.len;
        native_heap_lo = (uintptr_t)heap;
        native_heap_hi = native_heap_lo + reserve;
        native_bounds_at = native_code_lo + (uintptr_t)jit.bounds * 4;
        struct sigaction action = {0};
        action.sa_sigaction = native_fault;
        action.sa_flags = SA_SIGINFO;
        sigemptyset(&action.sa_mask);
        sigaction(SIGBUS, &action, NULL);
        sigaction(SIGSEGV, &action, NULL);
    }
    uint32_t arguments[1024];
    size_t argument_bytes = (size_t)argc * sizeof(*stack);
    if (benchmark) memcpy(arguments, stack, argument_bytes);
    uint64_t result = run(stack, stack + stack_slots, heap, bytes);
    if (benchmark && !(result >> 32)) {
        uint64_t samples[31];
        unsigned batch = 1;
        for (unsigned index = 0; index < 31;) {
            memcpy(stack, arguments, argument_bytes);
            uint64_t start = nanos();
            for (unsigned repeat = 0; repeat < batch; repeat++) {
                if (repeat) memcpy(stack, arguments, argument_bytes);
                if (run(stack, stack + stack_slots, heap, bytes) != result) native_error("inconsistent execution result");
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
    if (heap) munmap(heap, reserve);
    free(stack);
    switch (result >> 32) {
        case 0: if (!benchmark) printf("%d\n", (int32_t)result); break;
        case 2: native_error("trap: division by zero");
        case 3: native_error("trap: integer overflow");
        case 4: native_error("trap: stack exhausted");
        case 5: native_error("trap: memory access out of bounds");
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
