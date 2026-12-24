#define _POSIX_C_SOURCE 200809L
#define _XOPEN_SOURCE 700  /* realpath (bolt --lsp) on glibc */
#define _DARWIN_C_SOURCE
#include <stdint.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <setjmp.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <limits.h>
#include <errno.h>
/* glibc hides IOV_MAX under _POSIX_C_SOURCE; Linux's limit is 1024, POSIX guarantees 16. */
#ifndef IOV_MAX
#ifdef __linux__
#define IOV_MAX 1024
#else
#define IOV_MAX 16
#endif
#endif

typedef struct { uint8_t *data; size_t len, cap; } Buffer;
typedef struct { const char *start; size_t len; } Name;
typedef struct { Name name; unsigned arity, index; } Function;
typedef struct { uint32_t hash, ordinal; } Symbol;
typedef struct { Name name; unsigned index; int writable; uint32_t hash; } Local;

typedef struct { uint32_t name, length, location, args, target, hash; } Call;
typedef struct {
    uint32_t start, length, name, name_len, params, published;
    uint32_t offset, bytes, first_call, calls;
} Cached;
typedef struct { Buffer text, code, records, calls; } Snapshot;
typedef struct { Name name; uint32_t hash; uint16_t params, published; } Declaration;

typedef struct {
    const char *source, *cursor, *path;
    Buffer types, signatures, exports, bodies, body;
    Function *functions;
    Symbol *symbols;
    size_t capacity, count;
    Local locals[1024];
    uint16_t local_heads[1024], local_previous[1024];
    unsigned visible, slots, depth, arities[1025], type_count;
    unsigned next_slot, max_slot;  /* Wasm local indices: block-scoped slots are reused */
    Buffer module, input_bytes;
    jmp_buf recovery;
    int watching, deferred, memory;
    Snapshot previous;
    Buffer records, calls;
    size_t reused;
    uint32_t ident_hash;
    const char *diag_message;
    size_t diag_line, diag_column, diag_offset;
    int diag_errno;
    int capturing;  /* --lsp: record the diagnostic and longjmp instead of printing */
} Compiler;

static uint64_t nanos(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint64_t)now.tv_sec * 1000000000 + now.tv_nsec;
}

static _Noreturn void fail(Compiler *ctx, const char *message) {
    size_t line = 1, column = 1;
    for (const char *scan = ctx->source; scan < ctx->cursor; scan++) {
        if (*scan == '\n') { line++; column = 1; } else column++;
    }
    ctx->diag_offset = (size_t)(ctx->cursor - ctx->source);
    /* Deferred project workers buffer; project_build prints in manifest order. */
    if (ctx->deferred || ctx->capturing) {
        ctx->diag_message = message;
        ctx->diag_line = line;
        ctx->diag_column = column;
        longjmp(ctx->recovery, 1);
    }
    fprintf(stderr, "%s:%zu:%zu: %s\n", ctx->path, line, column, message);
    if (ctx->watching) longjmp(ctx->recovery, 1);
    exit(1);
}

/* Name-related errors point at the name, so the position does not depend on what follows it. */
static _Noreturn void fail_at(Compiler *ctx, Name name, const char *message) {
    ctx->cursor = name.start;
    fail(ctx, message);
}

static void *resize(void *ptr, size_t size) {
    void *result = realloc(ptr, size);
    if (!result) { perror("realloc"); exit(1); }
    return result;
}

static void reserve(Buffer *buf, size_t size) {
    if (size > buf->cap) {
        buf->cap = 2 * size + 256;
        buf->data = resize(buf->data, buf->cap);
    }
}

static void append(Buffer *buf, const void *data, size_t size) {
    if (!size) return;
    reserve(buf, buf->len + size);
    memcpy(buf->data + buf->len, data, size);
    buf->len += size;
}

static inline void byte(Buffer *buf, uint8_t value) {
    if (buf->len < buf->cap) buf->data[buf->len++] = value;
    else append(buf, &value, 1);
}

static inline void leb(Buffer *buf, uint32_t value) {
    if (value < 128) { byte(buf, (uint8_t)value); return; }
    while (value >= 128) { byte(buf, value | 128); value >>= 7; }
    byte(buf, value);
}

static inline void constant(Compiler *ctx, int32_t value) {
    byte(&ctx->body, 0x41);
    if ((uint32_t)value + 64u <= 127u) { byte(&ctx->body, value & 127); return; }
    while (value < -64 || value > 63) { byte(&ctx->body, value | 128); value >>= 7; }
    byte(&ctx->body, value & 127);
}

static void section_header(Buffer *dest, unsigned id, unsigned entries, size_t size) {
    unsigned width = 1;
    for (unsigned rest = entries >> 7; rest; rest >>= 7) width++;
    byte(dest, id);
    leb(dest, width + size);
    leb(dest, entries);
}

static void section(Buffer *dest, unsigned id, unsigned entries, Buffer buf) {
    section_header(dest, id, entries, buf.len);
    append(dest, buf.data, buf.len);
}

static void __attribute__((cold)) skip_trivia(Compiler *ctx) {
    for (;;) {
        while (*ctx->cursor == ' ' || *ctx->cursor == '\t' || *ctx->cursor == '\n' || *ctx->cursor == '\r') ctx->cursor++;
        if (ctx->cursor[0] == '/' && ctx->cursor[1] == '/') {
            while (*ctx->cursor && *ctx->cursor != '\n') ctx->cursor++;
        } else if (ctx->cursor[0] == '/' && ctx->cursor[1] == '*') {
            const char *end = strstr(ctx->cursor + 2, "*/");
            if (!end) fail(ctx, "unterminated comment");
            ctx->cursor = end + 2;
        } else return;
    }
}

static inline void space(Compiler *ctx) {
    const char *cursor = ctx->cursor;
    unsigned char ch = (unsigned char)*cursor;
    if (__builtin_expect(ch == ' ', 1)) {
        ch = (unsigned char)*++cursor;
        if (__builtin_expect(ch > ' ' && ch != '/', 1)) { ctx->cursor = cursor; return; }
    } else if (__builtin_expect(ch > ' ' && ch != '/', 1)) {
        return;
    }
    while (ch == ' ' || ch == '\n' || ch == '\t' || ch == '\r') ch = (unsigned char)*++cursor;
    ctx->cursor = cursor;
    if (__builtin_expect(ch != '/', 1)) return;
    skip_trivia(ctx);
}

static int letter(unsigned char ch) {
    return (unsigned)((ch | 32) - 'a') < 26 || ch == '_';
}

static int digit(char ch) { return ch >= '0' && ch <= '9'; }

enum { TOKEN_PADDING = 8 };

static inline __attribute__((always_inline)) int take_n(Compiler *ctx, const char *text, size_t size) {
    if (*ctx->cursor != *text) return 0;
    if (size == 1) {
        ctx->cursor++;
        space(ctx);
        return 1;
    }
    if (size <= TOKEN_PADDING ? memcmp(ctx->cursor, text, size) : strncmp(ctx->cursor, text, size)) return 0;
    if (letter(*text) && (letter(ctx->cursor[size]) || digit(ctx->cursor[size]))) return 0;
    ctx->cursor += size;
    space(ctx);
    return 1;
}

#define take(ctx, text) take_n((ctx), (text), sizeof(text) - 1)
#define need(text) do { if (!take(ctx, text)) fail(ctx, "expected '" text "'"); } while (0)

static Name identifier(Compiler *ctx) {
    const char *start = ctx->cursor;
    unsigned char ch = (unsigned char)*ctx->cursor;
    if (!letter(ch)) fail(ctx, "expected identifier");
    uint32_t hash = 2166136261u;
    do {
        hash = (hash ^ ch) * 16777619u;
        ch = (unsigned char)*++ctx->cursor;
    } while (letter(ch) || digit(ch));
    ctx->ident_hash = hash;
    Name name = {start, (size_t)(ctx->cursor - start)};
    space(ctx);
    return name;
}

static inline int same(Name left, Name right) {
    size_t len = left.len;
    if (len != right.len) return 0;
    if (!len) return 1;
    if (left.start[0] != right.start[0]) return 0;
    return !memcmp(left.start, right.start, len);
}

static void emit_export(Buffer *dest, Name name, unsigned index) {
    size_t need = dest->len + name.len + 11;
    if (need > dest->cap) reserve(dest, need);
    uint8_t *out = dest->data + dest->len;
    if (__builtin_expect(name.len < 128, 1)) *out++ = (uint8_t)name.len;
    else {
        uint32_t len = (uint32_t)name.len;
        while (len >= 128) {
            *out++ = (uint8_t)(len | 128);
            len >>= 7;
        }
        *out++ = (uint8_t)len;
    }
    memcpy(out, name.start, name.len);
    out += name.len;
    *out++ = 0;
    uint32_t target = index;
    while (target >= 128) {
        *out++ = (uint8_t)(target | 128);
        target >>= 7;
    }
    *out++ = (uint8_t)target;
    dest->len = (size_t)(out - dest->data);
}

static int memory_name(Name name) {
    return same(name, (Name){"load8", 5}) || same(name, (Name){"load32", 6}) ||
           same(name, (Name){"store8", 6}) || same(name, (Name){"store32", 7});
}

static uint32_t name_hash(Name name) {
    uint32_t hash = 2166136261u;
    const unsigned char *bytes = (const unsigned char *)name.start;
    size_t len = name.len;
    while (len >= 4) {
        hash = (hash ^ bytes[0]) * 16777619u;
        hash = (hash ^ bytes[1]) * 16777619u;
        hash = (hash ^ bytes[2]) * 16777619u;
        hash = (hash ^ bytes[3]) * 16777619u;
        bytes += 4;
        len -= 4;
    }
    while (len--) hash = (hash ^ *bytes++) * 16777619u;
    return hash;
}

static Symbol *symbol_slot(Compiler *ctx, Name name, uint32_t hash) {
    size_t slot = hash & (ctx->capacity - 1);
    while (ctx->symbols[slot].ordinal) {
        Symbol entry = ctx->symbols[slot];
        if (entry.hash == hash && same(ctx->functions[entry.ordinal - 1].name, name)) break;
        slot = (slot + 1) & (ctx->capacity - 1);
    }
    return ctx->symbols + slot;
}

static Function *lookup_hash(Compiler *ctx, Name name, uint32_t hash) {
    unsigned ordinal = symbol_slot(ctx, name, hash)->ordinal;
    return ordinal ? ctx->functions + (ordinal - 1) : NULL;
}

static void grow(Compiler *ctx, size_t required) {
    Symbol *old = ctx->symbols;
    size_t old_capacity = ctx->capacity;
    ctx->capacity = old_capacity ? old_capacity * 2 : 64;
    while (ctx->capacity < required * 2) ctx->capacity *= 2;
    ctx->functions = resize(ctx->functions, ctx->capacity / 2 * sizeof(Function));
    ctx->symbols = calloc(ctx->capacity, sizeof(Symbol));
    if (!ctx->symbols) { perror("calloc"); exit(1); }
    for (size_t pos = 0; pos < old_capacity && ctx->count; pos++) {
        Symbol entry = old[pos];
        if (entry.ordinal) *symbol_slot(ctx, ctx->functions[entry.ordinal - 1].name, entry.hash) = entry;
    }
    free(old);
}

enum { LINEAR_LOCALS = 6 };

static void index_local(Compiler *ctx, unsigned pos) {
    unsigned bucket = ctx->locals[pos].hash & 1023;
    ctx->local_previous[pos] = ctx->local_heads[bucket];
    ctx->local_heads[bucket] = pos + 1;
}

static Local *find_local_hashed(Compiler *ctx, Name name, uint32_t hash) {
    if (ctx->slots > LINEAR_LOCALS) {
        unsigned pos = ctx->local_heads[hash & 1023];
        while (pos) {
            Local *local = &ctx->locals[pos - 1];
            if (local->hash == hash && same(local->name, name)) return local;
            pos = ctx->local_previous[pos - 1];
        }
        return NULL;
    }
    for (unsigned pos = ctx->visible; pos; pos--) if (same(ctx->locals[pos - 1].name, name)) return ctx->locals + pos - 1;
    return NULL;
}

static Local *find_local(Compiler *ctx, Name name, uint32_t hash) {
    if (ctx->slots > LINEAR_LOCALS) return find_local_hashed(ctx, name, hash);
    for (unsigned pos = ctx->visible; pos; pos--) if (same(ctx->locals[pos - 1].name, name)) return ctx->locals + pos - 1;
    return NULL;
}

static unsigned declare(Compiler *ctx, Name name, int writable, uint32_t hash) {
    if (ctx->memory && memory_name(name)) fail_at(ctx, name, "reserved memory intrinsic");
    if (ctx->slots == 1024) fail_at(ctx, name, "too many locals");
    if (ctx->slots > LINEAR_LOCALS ? find_local_hashed(ctx, name, hash) : find_local(ctx, name, hash)) fail_at(ctx, name, "duplicate local");
    unsigned index = ctx->next_slot++;
    if (ctx->next_slot > ctx->max_slot) ctx->max_slot = ctx->next_slot;
    ctx->locals[ctx->visible++] = (Local){name, index, writable, hash};
    if (ctx->slots == LINEAR_LOCALS) {
        memset(ctx->local_heads, 0, sizeof ctx->local_heads);
        for (unsigned pos = 0; pos < ctx->visible; pos++) index_local(ctx, pos);
    } else if (ctx->slots > LINEAR_LOCALS) index_local(ctx, ctx->visible - 1);
    ctx->slots++;
    return index;
}

static void enter(Compiler *ctx) { if (++ctx->depth > 256) fail(ctx, "nesting limit exceeded"); }
static void expression(Compiler *ctx, unsigned min);

static void memory_op(Compiler *ctx, unsigned opcode) {
    need("("); expression(ctx, 1);
    if (opcode == 0x36 || opcode == 0x3a) { need(","); expression(ctx, 1); }
    take(ctx, ",");  /* TS trailing comma */
    need(")");
    byte(&ctx->body, opcode);
    byte(&ctx->body, 0);
    byte(&ctx->body, 0);
}

static void primary(Compiler *ctx) {
    unsigned char ch = (unsigned char)*ctx->cursor;
    if ((unsigned)(ch - '0') < 10) {
        uint64_t value = 0;
        do {
            value = value * 10 + (*ctx->cursor++ - '0');
            if (value > UINT32_MAX) fail(ctx, "literal exceeds 32 bits");
        } while (digit(*ctx->cursor));
        space(ctx);
        constant(ctx, (int32_t)value);
        return;
    }
    if (letter(ch)) {
        if (ctx->memory) {
            if (take(ctx, "load8")) { memory_op(ctx, 0x2d); return; }
            if (take(ctx, "load32")) { memory_op(ctx, 0x28); return; }
        }
        Name name = identifier(ctx);
        uint32_t hash = ctx->ident_hash;
        Local *local = find_local(ctx, name, hash);
        if (take(ctx, "(")) {
            if (local) fail_at(ctx, name, "cannot call a local");
            unsigned args = 0;
            if (!take(ctx, ")")) {
                do { expression(ctx, 1); args++; } while (take(ctx, ",") && *ctx->cursor != ')');  /* TS trailing comma */
                need(")");
            }
            byte(&ctx->body, 0x10);
            Function *fn = NULL;
            if (!ctx->deferred) {
                unsigned ordinal = symbol_slot(ctx, name, hash)->ordinal;
                fn = ordinal ? ctx->functions + (ordinal - 1) : NULL;
            }
            int resolved = fn != NULL;
            if (ctx->watching || !resolved) {
                Call call = {name.start - ctx->source, name.len, ctx->body.len, args,
                    resolved ? fn->index : UINT32_MAX, hash};
                append(&ctx->calls, &call, sizeof call);
            }
            if (resolved) {
                if (fn->arity != args) fail_at(ctx, name, "wrong argument count");
                leb(&ctx->body, fn->index);
            } else append(&ctx->body, "\x80\x80\x80\x80\0", 5);
        } else {
            if (!local) fail_at(ctx, name, "unknown local");
            byte(&ctx->body, 0x20); leb(&ctx->body, local->index);
        }
        return;
    }
    if (ch == '(') {
        ctx->cursor++;
        space(ctx);
        expression(ctx, 1);
        need(")");
        return;
    }
    if (ch == '-') {
        if (ctx->cursor[1] == '-') fail(ctx, "decrement is unsupported");
        ctx->cursor++;
        space(ctx);
        constant(ctx, 0);
        expression(ctx, 10);
        byte(&ctx->body, 0x6b);
        return;
    }
    if (ch == '!') {
        ctx->cursor++;
        space(ctx);
        expression(ctx, 10);
        byte(&ctx->body, 0x45);
        return;
    }
    if (ch == '~') {
        ctx->cursor++;
        space(ctx);
        expression(ctx, 10);
        constant(ctx, -1);
        byte(&ctx->body, 0x73);
        return;
    }
    fail(ctx, "expected identifier");
}

typedef struct { unsigned precedence, opcode, width; } Operator;

static Operator binary(Compiler *ctx) {
    switch (*ctx->cursor) {
        case '|': return (Operator){1, 0x72, 1};
        case '^': return (Operator){2, 0x73, 1};
        case '&': return (Operator){3, 0x71, 1};
        case '=': if (ctx->cursor[1] == '=') return (Operator){4, 0x46, 2 + (ctx->cursor[2] == '=')}; break;
        case '!': if (ctx->cursor[1] == '=') return (Operator){4, 0x47, 2 + (ctx->cursor[2] == '=')}; break;
        case '<':
            if (ctx->cursor[1] == '<') return (Operator){6, 0x74, 2};
            if (ctx->cursor[1] == '=') return (Operator){5, 0x4c, 2};
            return (Operator){5, 0x48, 1};
        case '>':
            if (ctx->cursor[1] == '>') return ctx->cursor[2] == '>' ? (Operator){6, 0x76, 3} : (Operator){6, 0x75, 2};
            if (ctx->cursor[1] == '=') return (Operator){5, 0x4e, 2};
            return (Operator){5, 0x4a, 1};
        case '+': return (Operator){7, 0x6a, 1};
        case '-':
            if (ctx->cursor[1] == '-') fail(ctx, "decrement is unsupported");
            return (Operator){7, 0x6b, 1};
        case '*': return (Operator){8, 0x6c, 1};
        case '/': return (Operator){8, 0x6d, 1};
        case '%': return (Operator){8, 0x6f, 1};
    }
    return (Operator){0};
}

static int fold_rotate(Buffer *body, size_t start, size_t right) {
    size_t width = right - start;
    if ((width != 5 && width != 6) || body->len - right != width) return 0;
    uint8_t *first = body->data + start, *second = body->data + right;
    if (first[0] != 0x20 || (first[1] >= 128) != (width == 6) ||
        memcmp(first, second, width - 2) || first[width - 3] != 0x41) return 0;
    unsigned left_op = first[width - 1], right_op = second[width - 1];
    if (!((left_op == 0x74 && right_op == 0x76) || (left_op == 0x76 && right_op == 0x74))) return 0;
    if (first[width - 2] + second[width - 2] != 32) return 0;
    if (left_op == 0x74) first[width - 2] = second[width - 2];
    first[width - 1] = 0x78;
    body->len = right;
    return 1;
}

static uint32_t read_uleb(const uint8_t *data, size_t *pos) {
    uint32_t value = 0;
    unsigned shift = 0;
    for (;;) {
        uint8_t part = data[(*pos)++];
        value |= (uint32_t)(part & 127) << shift;
        if (!(part & 128)) return value;
        shift += 7;
    }
}

static void skip_sleb(const uint8_t *data, size_t *pos) {
    while (data[(*pos)++] & 128) {}
}

/* Pure same-local if/else → select. Rejects traps/calls/stores/control so both arms stay eager-safe. */
static int select_arm(const uint8_t *data, size_t start, size_t end, unsigned *slot, int match, size_t *expr_end) {
    size_t pos = start;
    unsigned depth = 0, steps = 0;
    while (pos < end) {
        if (++steps > 12) return 0;
        size_t at = pos;
        uint8_t op = data[pos++];
        if (op == 0x21) {
            unsigned target = read_uleb(data, &pos);
            if (depth != 1 || pos != end || (match && target != *slot)) return 0;
            *slot = target;
            *expr_end = at;
            return 1;
        }
        if (op == 0x20) { read_uleb(data, &pos); depth++; continue; }
        if (op == 0x41) { skip_sleb(data, &pos); depth++; continue; }
        if (op == 0x45) { if (!depth) return 0; continue; }
        if ((op >= 0x46 && op <= 0x4e) || (op >= 0x6a && op <= 0x6c) || (op >= 0x71 && op <= 0x76) || op == 0x78) {
            if (depth < 2) return 0;
            depth--;
            continue;
        }
        return 0;
    }
    return 0;
}

static int fold_select(Buffer *body, size_t cond_start, size_t then_start, size_t else_start) {
    if (body->len < else_start + 2) return 0;
    if (body->data[then_start - 2] != 0x04 || body->data[then_start - 1] != 0x40) return 0;
    if (body->data[else_start - 1] != 0x05 || body->data[body->len - 1] != 0x0b) return 0;
    size_t then_end = else_start - 1, else_end = body->len - 1, then_expr = 0, else_expr = 0;
    unsigned slot = 0;
    if (!select_arm(body->data, then_start, then_end, &slot, 0, &then_expr)) return 0;
    if (!select_arm(body->data, else_start, else_end, &slot, 1, &else_expr)) return 0;
    size_t cond_end = then_start - 2;
    if (cond_end - cond_start >= 3 && body->data[cond_end - 3] == 0x41 &&
        body->data[cond_end - 2] == 0 && body->data[cond_end - 1] == 0x47) cond_end -= 3;
    size_t then_len = then_expr - then_start, else_len = else_expr - else_start, cond_len = cond_end - cond_start;
    uint8_t slot_buf[5];
    Buffer encoded = {slot_buf, 0, sizeof slot_buf};
    leb(&encoded, slot);
    size_t needed = then_len + else_len + cond_len + 2 + encoded.len;
    uint8_t rewrite[256];
    if (needed > sizeof rewrite) return 0;
    size_t out = 0;
    memcpy(rewrite + out, body->data + then_start, then_len); out += then_len;
    memcpy(rewrite + out, body->data + else_start, else_len); out += else_len;
    memcpy(rewrite + out, body->data + cond_start, cond_len); out += cond_len;
    rewrite[out++] = 0x1b;
    rewrite[out++] = 0x21;
    memcpy(rewrite + out, slot_buf, encoded.len); out += encoded.len;
    memcpy(body->data + cond_start, rewrite, out);
    body->len = cond_start + out;
    return 1;
}

static void apply_binary(Compiler *ctx, size_t start, size_t right, Operator op) {
    if (op.opcode == 0x72 && fold_rotate(&ctx->body, start, right)) return;
    if (ctx->body.len - right == 2 && ctx->body.data[right] == 0x41) {
        unsigned value = ctx->body.data[right + 1];
        if ((!value && (op.opcode == 0x6a || op.opcode == 0x6b || (op.opcode >= 0x72 && op.opcode <= 0x76))) ||
            (value == 1 && (op.opcode == 0x6c || op.opcode == 0x6d)) || (value == 127 && op.opcode == 0x71)) {
            ctx->body.len = right;
            return;
        }
    }
    byte(&ctx->body, op.opcode);
}

/* Iterative Pratt climb for binary operators. Unary/grouping still recurse via
   primary. Each frame keeps the same depth accounting as the recursive form. */
static void expression(Compiler *ctx, unsigned min) {
    struct Frame {
        unsigned min;
        size_t start, right;
        Operator op;
    } stack[256];
    unsigned top = 0;

    for (;;) {
        enter(ctx);
        stack[top++] = (struct Frame){.min = min, .start = ctx->body.len};
        primary(ctx);
        for (;;) {
            struct Frame *frame = &stack[top - 1];
            unsigned char ch = (unsigned char)*ctx->cursor;
            Operator op = {0};
            /* Statement/arg terminators are common loop exits; skip binary(). */
            if (ch != ';' && ch != ')' && ch != ',' && ch != '}') op = binary(ctx);
            if (op.precedence < frame->min) {
                ctx->depth--;
                if (!--top) return;
                frame = &stack[top - 1];
                apply_binary(ctx, frame->start, frame->right, frame->op);
                continue;
            }
            ctx->cursor += op.width;
            space(ctx);
            frame->right = ctx->body.len;
            frame->op = op;
            min = op.precedence + 1;
            break;
        }
    }
}

static int block(Compiler *ctx, int loop_distance) {
    enter(ctx);
    need("{");
    unsigned saved = ctx->visible, saved_slot = ctx->next_slot;
    int returns = 0;
    while (*ctx->cursor != '}') {
        const char *statement = ctx->cursor;
        unsigned char lead = (unsigned char)*statement;
        if (returns) fail(ctx, "unreachable statement");
        if (lead == 'r' && take(ctx, "return")) {
            expression(ctx, 1); need(";");
            if (ctx->depth != 1) byte(&ctx->body, 0x0f);
            returns = 1;
        } else if (lead == 'i' && take(ctx, "if")) {
            size_t cond_start = ctx->body.len;
            need("("); expression(ctx, 1); need(")");
            byte(&ctx->body, 0x04); byte(&ctx->body, 0x40);
            size_t then_start = ctx->body.len;
            int nested = loop_distance < 0 ? -1 : loop_distance + 1;
            int then_returns = block(ctx, nested);
            if (take(ctx, "else")) {
                byte(&ctx->body, 0x05);
                size_t else_start = ctx->body.len;
                returns = block(ctx, nested) && then_returns;
                byte(&ctx->body, 0x0b);
                if (!returns) fold_select(&ctx->body, cond_start, then_start, else_start);
            } else byte(&ctx->body, 0x0b);
            if (returns && ctx->depth == 1) byte(&ctx->body, 0x00);
        } else if (lead == 'w' && take(ctx, "while")) {
            byte(&ctx->body, 0x02); byte(&ctx->body, 0x40);
            byte(&ctx->body, 0x03); byte(&ctx->body, 0x40);
            need("("); expression(ctx, 1); need(")");
            byte(&ctx->body, 0x45); byte(&ctx->body, 0x0d); byte(&ctx->body, 1);
            if (!block(ctx, 0)) { byte(&ctx->body, 0x0c); byte(&ctx->body, 0); }
            byte(&ctx->body, 0x0b); byte(&ctx->body, 0x0b);
        } else if (ctx->memory && lead == 's' && take(ctx, "store8")) {
            memory_op(ctx, 0x3a); need(";");
        } else if (ctx->memory && lead == 's' && take(ctx, "store32")) {
            memory_op(ctx, 0x36); need(";");
        } else if ((lead == 'b' && take(ctx, "break")) || (lead == 'c' && take(ctx, "continue"))) {
            if (loop_distance < 0) fail(ctx, "loop control outside loop");
            need(";");
            byte(&ctx->body, 0x0c); leb(&ctx->body, loop_distance + (*statement == 'b'));
            returns = 1;
        } else {
            int immutable = lead == 'c' && take(ctx, "const");
            int fresh = immutable || (lead == 'l' && take(ctx, "let"));
            Name name = identifier(ctx);
            uint32_t hash = ctx->ident_hash;
            if (fresh && take(ctx, ":")) need("i32");
            need("="); expression(ctx, 1); need(";");
            byte(&ctx->body, 0x21);
            if (fresh) leb(&ctx->body, declare(ctx, name, !immutable, hash));
            else {
                Local *local = find_local(ctx, name, hash);
                if (!local || !local->writable) fail_at(ctx, name, "expected mutable local");
                leb(&ctx->body, local->index);
            }
        }
    }
    ctx->cursor++;
    if (ctx->depth > 1) space(ctx);
    if (ctx->depth > 1 && ctx->slots > LINEAR_LOCALS) {
        while (ctx->visible > saved) {
            unsigned pos = --ctx->visible;
            ctx->local_heads[ctx->locals[pos].hash & 1023] = ctx->local_previous[pos];
        }
    }
    ctx->visible = saved;
    /* Every declaration initializes its slot, so a closed scope's slots can be reused. */
    if (ctx->depth > 1) ctx->next_slot = saved_slot;
    ctx->depth--;
    return returns;
}

static void register_function(Compiler *ctx, Name name, unsigned params, int published, uint32_t hash) {
    if (ctx->deferred) {
        if (ctx->memory && (memory_name(name) || (published && same(name, (Name){"memory", 6}))))
            fail_at(ctx, name, "reserved memory name");
        Declaration declaration = {name, hash, params, published};
        append(&ctx->records, &declaration, sizeof declaration);
        ctx->count++;
        return;
    }
    if (ctx->count * 2 >= ctx->capacity) grow(ctx, ctx->count + 1);
    Symbol *slot = symbol_slot(ctx, name, hash);
    if (slot->ordinal) fail_at(ctx, name, "duplicate function");
    Function *fn = ctx->functions + ctx->count;
    *fn = (Function){name, params, ctx->count++};
    *slot = (Symbol){hash, fn->index + 1};
    if (!ctx->arities[params]) {
        ctx->arities[params] = ++ctx->type_count;
        byte(&ctx->types, 0x60); leb(&ctx->types, params);
        for (unsigned pos = 0; pos < params; pos++) byte(&ctx->types, 0x7f);
        byte(&ctx->types, 1); byte(&ctx->types, 0x7f);
    }
    unsigned type = ctx->arities[params] - 1;
    if (type < 128 && ctx->signatures.len < ctx->signatures.cap) ctx->signatures.data[ctx->signatures.len++] = (uint8_t)type;
    else leb(&ctx->signatures, type);
    if (published) emit_export(&ctx->exports, name, fn->index);
}

static int reuse_function(Compiler *ctx) {
    if (ctx->count >= ctx->previous.records.len / sizeof(Cached)) return 0;
    Cached old = ((Cached *)ctx->previous.records.data)[ctx->count];
    size_t start = ctx->cursor - ctx->source;
    if (old.length > ctx->input_bytes.len - start || memcmp(ctx->cursor, ctx->previous.text.data + old.start, old.length)) return 0;
    Cached current = old;
    current.start = start;
    current.offset = ctx->bodies.len;
    current.first_call = ctx->calls.len / sizeof(Call);
    Name name = {ctx->cursor + old.name, old.name_len};
    for (unsigned index = 0; index < old.calls; index++) {
        Call call = ((Call *)ctx->previous.calls.data)[old.first_call + index];
        Name callee = {ctx->cursor + (call.name - old.start), call.length};
        if (same(callee, name)) continue;
        Function *fn = ctx->capacity ? lookup_hash(ctx, callee, call.hash) : NULL;
        if (fn) {
            if (fn->index != call.target || fn->arity != call.args) return 0;
        } else if (call.target != UINT32_MAX) return 0;
    }
    register_function(ctx, name, old.params, old.published, name_hash(name));
    append(&ctx->bodies, ctx->previous.code.data + old.offset, old.bytes);
    for (unsigned index = 0; index < old.calls; index++) {
        Call call = ((Call *)ctx->previous.calls.data)[old.first_call + index];
        call.name = call.name - old.start + current.start;
        call.location = call.location - old.offset + current.offset;
        append(&ctx->calls, &call, sizeof call);
    }
    append(&ctx->records, &current, sizeof current);
    ctx->cursor += old.length;
    ctx->reused++;
    return 1;
}

static void function(Compiler *ctx) {
    const char *start = ctx->cursor;
    int published = take(ctx, "export");
    need("function");
    Name name = identifier(ctx);
    uint32_t fn_hash = ctx->ident_hash;
    ctx->visible = ctx->slots = ctx->next_slot = ctx->max_slot = 0;
    ctx->body.len = 0;
    need("(");
    if (!take(ctx, ")")) {
        do {
            Name param = identifier(ctx);
            declare(ctx, param, 1, ctx->ident_hash);
            need(":"); need("i32");
        } while (take(ctx, ",") && *ctx->cursor != ')');  /* TS trailing comma */
        need(")");
    }
    need(":"); need("i32");
    unsigned params = ctx->max_slot;
    register_function(ctx, name, params, published, fn_hash);
    size_t first = ctx->calls.len / sizeof(Call), offset = ctx->bodies.len;
    if (!block(ctx, -1)) fail(ctx, "missing return on some path");
    byte(&ctx->body, 0x0b);
    unsigned extra = ctx->max_slot - params;
    leb(&ctx->bodies, ctx->body.len + (extra ? 3 + (extra >= 128) : 1));
    byte(&ctx->bodies, extra != 0);
    if (extra) { leb(&ctx->bodies, extra); byte(&ctx->bodies, 0x7f); }
    for (size_t index = first; index < ctx->calls.len / sizeof(Call); index++) {
        ((Call *)ctx->calls.data)[index].location += ctx->bodies.len;
    }
    append(&ctx->bodies, ctx->body.data, ctx->body.len);
    if (ctx->watching) {
        Cached record = {start - ctx->source, ctx->cursor - start, name.start - start, name.len, params, published,
            offset, ctx->bodies.len - offset, first, ctx->calls.len / sizeof(Call) - first};
        append(&ctx->records, &record, sizeof record);
    }
}

static void link_calls(Compiler *ctx, Buffer calls, uint8_t *code) {
    Function *last = NULL;
    for (size_t index = 0; index < calls.len / sizeof(Call); index++) {
        Call call = ((Call *)calls.data)[index];
        if (call.target != UINT32_MAX) continue;
        ctx->cursor = ctx->source + call.name;
        Name name = {ctx->cursor, call.length};
        Function *fn = last && same(last->name, name) ? last : lookup_hash(ctx, name, call.hash);
        last = fn;
        if (!fn) fail(ctx, "unknown function");
        if (fn->arity != call.args) fail(ctx, "wrong argument count");
        unsigned target = fn->index;
        uint8_t *dest = code + call.location;
        for (unsigned pos = 0; pos < 4; pos++, target >>= 7) dest[pos] = target | 128;
        dest[4] = target;
    }
}

static int compare_times(const void *left, const void *right);
#include "native.h"

/* hint >= 0: prior st_size (capacity guide only). hint < 0: discover via fstat on regular files.
 * Always reads through EOF so growth/shrink/replacement between stat and read stay correct. */
static int read_input(Compiler *ctx, off_t hint) {
    FILE *input = fopen(ctx->path, "rb");
    if (!input) {
        if (ctx->deferred) { ctx->diag_errno = errno; return 1; }
        perror(ctx->path);
        return 1;
    }
    if (hint < 0) {
        struct stat info;
        if (!fstat(fileno(input), &info) && S_ISREG(info.st_mode) && info.st_size >= 0)
            hint = info.st_size;
    }
    size_t total = 0;
    if (hint >= 0) {
        if ((size_t)hint > 268435456) {
            fprintf(stderr, "invalid file size (max 256 MiB)\n");
            fclose(input);
            return 1;
        }
        /* +1 probes growth without a second syscall on the stable exact-size path. */
        reserve(&ctx->input_bytes, (size_t)hint + 1 + TOKEN_PADDING);
        total = fread(ctx->input_bytes.data, 1, (size_t)hint + 1, input);
        if (ferror(input)) {
            fprintf(stderr, "read failed\n");
            fclose(input);
            return 1;
        }
        if (total <= (size_t)hint) {
            fclose(input);
            memset(ctx->input_bytes.data + total, 0, TOKEN_PADDING);
            ctx->input_bytes.len = total;
            return 0;
        }
    }
    for (;;) {
        if (total > 268435456) {
            fprintf(stderr, "invalid file size (max 256 MiB)\n");
            fclose(input);
            return 1;
        }
        size_t room = 0;
        if (ctx->input_bytes.cap > total + TOKEN_PADDING)
            room = ctx->input_bytes.cap - TOKEN_PADDING - total;
        if (!room) {
            if (total == 268435456) {
                char probe;
                size_t extra = fread(&probe, 1, 1, input);
                if (ferror(input)) {
                    fprintf(stderr, "read failed\n");
                    fclose(input);
                    return 1;
                }
                if (extra) {
                    fprintf(stderr, "invalid file size (max 256 MiB)\n");
                    fclose(input);
                    return 1;
                }
                break;
            }
            size_t grow = total + (total > 4096 ? total : 4096);
            if (grow < total || grow > 268435456) grow = 268435456;
            reserve(&ctx->input_bytes, grow + TOKEN_PADDING);
            room = ctx->input_bytes.cap - TOKEN_PADDING - total;
            if (!room) {
                fprintf(stderr, "invalid file size (max 256 MiB)\n");
                fclose(input);
                return 1;
            }
        }
        size_t got = fread(ctx->input_bytes.data + total, 1, room, input);
        total += got;
        if (got < room) {
            if (ferror(input)) {
                fprintf(stderr, "read failed\n");
                fclose(input);
                return 1;
            }
            break;
        }
    }
    fclose(input);
    memset(ctx->input_bytes.data + total, 0, TOKEN_PADDING);
    ctx->input_bytes.len = total;
    return 0;
}

static void reset(Compiler *ctx) {
    ctx->types.len = ctx->signatures.len = ctx->exports.len = ctx->bodies.len = ctx->module.len = 0;
    ctx->calls.len = ctx->records.len = ctx->reused = 0;
    ctx->count = ctx->depth = ctx->type_count = 0;
    memset(ctx->arities, 0, sizeof ctx->arities);
    if (ctx->capacity) memset(ctx->symbols, 0, ctx->capacity * sizeof(Symbol));
}

static void module_prefix(Compiler *ctx, unsigned published, size_t extra) {
    reserve(&ctx->module, 64 + ctx->types.len + ctx->signatures.len + ctx->exports.len + extra);
    append(&ctx->module, "\0asm\1\0\0\0", 8);
    section(&ctx->module, 1, ctx->type_count, ctx->types);
    section(&ctx->module, 3, ctx->count, ctx->signatures);
    if (ctx->memory) {
        section_header(&ctx->module, 5, 1, 2);
        byte(&ctx->module, 0); byte(&ctx->module, 1);
        append(&ctx->exports, "\x06memory\x02\x00", 9);
        published++;
    }
    section(&ctx->module, 7, published, ctx->exports);
}

/* Project index: keep export payloads in ctx->exports and only write the section
 * header into the module buffer so save_parts can writev them without a second copy. */
static void module_prefix_project(Compiler *ctx, unsigned published) {
    reserve(&ctx->module, 64 + ctx->types.len + ctx->signatures.len);
    append(&ctx->module, "\0asm\1\0\0\0", 8);
    section(&ctx->module, 1, ctx->type_count, ctx->types);
    section(&ctx->module, 3, ctx->count, ctx->signatures);
    if (ctx->memory) {
        section_header(&ctx->module, 5, 1, 2);
        byte(&ctx->module, 0); byte(&ctx->module, 1);
        append(&ctx->exports, "\x06memory\x02\x00", 9);
        published++;
    }
    section_header(&ctx->module, 7, published, ctx->exports.len);
}

static void compile(Compiler *ctx) {
    reset(ctx);
    /* Pre-size symbols for dense small-function inputs; reuse capacity across --bench/--watch. */
    if (!ctx->deferred && !ctx->capacity) {
        size_t guess = ctx->input_bytes.len / 56 + 16;
        grow(ctx, guess);
    }
    reserve(&ctx->bodies, ctx->input_bytes.len / 2 + 64);
    reserve(&ctx->body, 256);
    /* Dense export corpora issue about one call / declaration per ~50–70 source bytes. */
    reserve(&ctx->calls, (ctx->input_bytes.len / 48 + 8) * sizeof(Call));
    if (ctx->deferred) reserve(&ctx->records, (ctx->input_bytes.len / 48 + 8) * sizeof(Declaration));
    else if (ctx->watching) reserve(&ctx->records, (ctx->input_bytes.len / 48 + 8) * sizeof(Cached));
    ctx->source = ctx->cursor = (char *)ctx->input_bytes.data;
    space(ctx);
    if (take(ctx, "type")) { need("i32"); need("="); need("number"); need(";"); }
    unsigned published = 0;
    while (*ctx->cursor) {
        size_t before = ctx->exports.len;
        if (!ctx->watching || !reuse_function(ctx)) function(ctx);
        space(ctx);
        published += ctx->exports.len != before;
    }
    if (ctx->cursor != ctx->source + ctx->input_bytes.len) fail(ctx, "embedded NUL");
    if (!ctx->count) fail(ctx, "expected function");
    if (ctx->deferred) return;
    link_calls(ctx, ctx->calls, ctx->bodies.data);
    module_prefix(ctx, published, ctx->bodies.len);
    section_header(&ctx->module, 10, ctx->count, ctx->bodies.len);
    append(&ctx->module, ctx->bodies.data, ctx->bodies.len);
}

static int save_parts(Compiler *ctx, const char *output, struct iovec *parts, size_t remaining) {
    struct stat original, destination;
    if (!stat(ctx->path, &original) && !stat(output, &destination) &&
        original.st_dev == destination.st_dev && original.st_ino == destination.st_ino) {
        fprintf(stderr, "output must differ from input\n"); return 1;
    }
    size_t length = strlen(output);
    char *temp = resize(NULL, length + 8);
    memcpy(temp, output, length);
    memcpy(temp + length, ".XXXXXX", 8);
    int fd = mkstemp(temp);
    if (fd < 0) { perror(output); free(temp); return 1; }
    while (remaining) {
        /* Cap at IOV_MAX (not a fixed 16): one syscall covers typical project scatters. */
        int batch = remaining > (size_t)IOV_MAX ? IOV_MAX : (int)remaining;
        ssize_t written = writev(fd, parts, batch);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) {
            perror(output); close(fd); unlink(temp); free(temp); return 1;
        }
        size_t consumed = written;
        while (remaining && consumed >= parts->iov_len) {
            consumed -= parts->iov_len;
            parts++;
            remaining--;
        }
        if (consumed) {
            parts->iov_base = (uint8_t *)parts->iov_base + consumed;
            parts->iov_len -= consumed;
        }
    }
    int failed = close(fd) || rename(temp, output);
    if (failed) { perror(output); unlink(temp); }
    free(temp);
    return failed;
}

static int save(Compiler *ctx, const char *output) {
    struct iovec module = {ctx->module.data, ctx->module.len};
    return save_parts(ctx, output, &module, 1);
}

static int compare_times(const void *left, const void *right) {
    uint64_t first = *(const uint64_t *)left, second = *(const uint64_t *)right;
    return (first > second) - (first < second);
}

static int rebuild(Compiler *ctx, const char *output) {
    uint64_t start = nanos();
    if (read_input(ctx, -1)) return 1;
    if (setjmp(ctx->recovery)) return 1;
    uint64_t loaded = nanos();
    compile(ctx);
    uint64_t compiled = nanos();
    if (save(ctx, output)) return 1;
    Snapshot spare = ctx->previous;
    ctx->previous = (Snapshot){ctx->input_bytes, ctx->bodies, ctx->records, ctx->calls};
    ctx->input_bytes = spare.text;
    ctx->bodies = spare.code;
    ctx->records = spare.records;
    ctx->calls = spare.calls;
    printf("{\"ok\":true,\"functions\":%zu,\"reused\":%zu,\"compile_ns\":%llu,\"total_ns\":%llu}\n",
        ctx->count, ctx->reused, (unsigned long long)(compiled-loaded), (unsigned long long)(nanos()-start));
    return 0;
}

#include "project.h"
#include "fmt.h"
#include "lsp.h"

int main(int argc, char **argv) {
    Compiler compiler = {0};
    Compiler *ctx = &compiler;
    if (argc >= 2 && !strcmp(argv[1], "--fmt")) return fmt_main(argc - 2, argv + 2);
    if (argc == 2 && !strcmp(argv[1], "--lsp")) return lsp_main();
    if (argc >= 2 && (!strcmp(argv[1], "--project") || !strcmp(argv[1], "--watch-project"))) {
        return project_main(ctx, argc - 2, argv + 2, !strcmp(argv[1], "--watch-project"));
    }
    if (argc >= 4 && (!strcmp(argv[1], "--run") || !strcmp(argv[1], "--bench-run"))) {
        ctx->path = argv[2];
        size_t name_len = strlen(argv[2]);
        if (name_len > 5 && !strcmp(argv[2] + name_len - 5, ".wasm")) {
            /* A prebuilt module, e.g. from `bolt --project --memory`. */
            FILE *file = fopen(argv[2], "rb");
            if (!file) { perror(argv[2]); return 1; }
            char chunk[65536];
            size_t got;
            while ((got = fread(chunk, 1, sizeof(chunk), file))) append(&ctx->module, chunk, got);
            int failed = ferror(file);
            fclose(file);
            if (failed) { perror(argv[2]); return 1; }
        } else {
            if (read_input(ctx, -1)) return 1;
            compile(ctx);
        }
        native_run(ctx->module, argv[3], argc - 4, argv + 4, !strcmp(argv[1], "--bench-run"));
        return 0;
    }
    if (argc == 4 && !strcmp(argv[1], "--watch")) {
        ctx->path = argv[2];
        ctx->watching = 1;
        int ch;
        while ((ch = getchar()) != EOF) {
            if (ch != '\n') continue;
            if (rebuild(ctx, argv[3])) puts("{\"ok\":false}");
            fflush(stdout);
        }
        return ferror(stdin) ? 1 : 0;
    }
    int benchmark = argc == 3 && !strcmp(argv[1], "--bench");
    if (argc != 3 || !strcmp(argv[1], "--run") || !strcmp(argv[1], "--watch")) {
        fprintf(stderr, "usage: bolt [--watch] input.ts output.wasm | bolt --bench input.ts | bolt --run|--bench-run input.ts|module.wasm export [args...] | bolt --fmt [--check] file.ts... | bolt --lsp\n");
        return 2;
    }
    ctx->path = argv[benchmark ? 2 : 1];
    if (read_input(ctx, -1)) return 1;
    compile(ctx);
    if (!benchmark) return save(ctx, argv[2]);
    uint64_t samples[31];
    for (unsigned round = 0; round < 31; round++) {
        uint64_t start = nanos();
        compile(ctx);
        samples[round] = nanos() - start;
    }
    qsort(samples, 31, sizeof *samples, compare_times);
    printf("{\"functions\":%zu,\"input_bytes\":%zu,\"wasm_bytes\":%zu,\"median_ns\":%llu,\"p95_ns\":%llu}\n",
        ctx->count, ctx->input_bytes.len, ctx->module.len, (unsigned long long)samples[15], (unsigned long long)samples[29]);
    return 0;
}
