/* fmt.h — `bolt --fmt`: canonical, comment-preserving formatter for the Bolt dialect.
 *
 * Style: 4-space indent, one statement per line, `{` on the opening line, `} else {`,
 * single spaces around binary operators and after `,` / `:`, no space inside parens,
 * one blank line between top-level declarations, at most one preserved blank line
 * between statements, comments kept verbatim (trailing whitespace trimmed). No wrapping.
 *
 * Safety: formatting only changes whitespace between tokens. Before anything is written
 * the output is re-lexed and must produce exactly the same token and comment sequence as
 * the input; otherwise the file is left untouched and bolt exits non-zero. */

enum { FMT_WORD, FMT_NUM, FMT_OP, FMT_OPEN, FMT_CLOSE, FMT_LBRACE, FMT_RBRACE, FMT_COMMA, FMT_SEMI,
       FMT_COLON, FMT_LINE, FMT_BLOCK };

/* 12 bytes per token: offsets into the source, newline count before the token (capped at 2). */
typedef struct { uint32_t start, len; unsigned char kind, nl; } FmtToken;
typedef struct { FmtToken *items; size_t len, cap; const char *base; const char *error; const char *error_at; } FmtTokens;

static size_t fmt_op_width(const char *p, const char *end) {
    size_t room = (size_t)(end - p);
    char a = p[0], b = room > 1 ? p[1] : 0, c = room > 2 ? p[2] : 0;
    switch (a) {
        case '=': case '!': return b == '=' ? (c == '=' ? 3 : 2) : 1;
        case '<': return b == '=' || b == '<' ? 2 : 1;
        case '>': return b == '=' ? 2 : b == '>' ? (c == '>' ? 3 : 2) : 1;
        case '-': case '+': case '&': case '|': return b == a ? 2 : 1;
        default: return 1;
    }
}

/* Lex one token. Returns 1 for a token, 0 at end of input, -1 on a lexical error. */
static int fmt_next(const char **cursor, const char *end, const char *base, FmtToken *t, FmtTokens *err) {
    const char *p = *cursor;
    unsigned nl = 0;
    for (;;) {
        if (p == end) { *cursor = p; return 0; }
        char ch = *p;
        if (ch == '\n') nl++;
        else if (ch != ' ' && ch != '\t' && ch != '\r') break;
        p++;
    }
    const char *start = p;
    char ch = *p;
    unsigned char kind;
    if (ch == '\0') { err->error = "embedded NUL"; err->error_at = p; return -1; }
    if (ch == '/' && p + 1 < end && p[1] == '/') {
        p = memchr(p, '\n', (size_t)(end - p));
        if (!p) p = end;
        kind = FMT_LINE;
    } else if (ch == '/' && p + 1 < end && p[1] == '*') {
        const char *q = p + 2;
        while (q + 1 < end && !(q[0] == '*' && q[1] == '/')) q++;
        if (q + 1 >= end) { err->error = "unterminated comment"; err->error_at = p; return -1; }
        p = q + 2;
        kind = FMT_BLOCK;
    } else if (letter((unsigned char)ch)) {
        do p++; while (p < end && (letter((unsigned char)*p) || digit(*p)));
        kind = FMT_WORD;
    } else if (digit(ch)) {
        do p++; while (p < end && digit(*p));
        kind = FMT_NUM;
    } else {
        switch (ch) {
            case '(': kind = FMT_OPEN; p++; break;
            case ')': kind = FMT_CLOSE; p++; break;
            case '{': kind = FMT_LBRACE; p++; break;
            case '}': kind = FMT_RBRACE; p++; break;
            case ',': kind = FMT_COMMA; p++; break;
            case ';': kind = FMT_SEMI; p++; break;
            case ':': kind = FMT_COLON; p++; break;
            default: kind = FMT_OP; p += fmt_op_width(p, end); break;
        }
    }
    size_t len = (size_t)(p - start);
    if (kind == FMT_LINE) while (len && (start[len - 1] == ' ' || start[len - 1] == '\t' || start[len - 1] == '\r')) len--;
    *t = (FmtToken){(uint32_t)(start - base), (uint32_t)len, kind, (unsigned char)(nl > 2 ? 2 : nl)};
    *cursor = p;
    return 1;
}

static int fmt_lex(const char *src, size_t size, FmtTokens *out) {
    const char *p = src, *end = src + size;
    out->len = 0;
    out->base = src;
    out->error = NULL;
    if (out->cap < size / 3 + 64) {
        out->cap = size / 3 + 64;
        out->items = resize(out->items, out->cap * sizeof *out->items);
    }
    FmtToken t;
    int got;
    while ((got = fmt_next(&p, end, src, &t, out)) > 0) {
        if (out->len == out->cap) {
            out->cap *= 2;
            out->items = resize(out->items, out->cap * sizeof *out->items);
        }
        out->items[out->len++] = t;
    }
    return got == 0;
}

/* Stream-relex the output and compare against the input tokens without materializing them. */
static int fmt_same(const FmtTokens *a, const char *src, size_t size) {
    const char *p = src, *end = src + size;
    FmtTokens err = {0};
    FmtToken t;
    size_t i = 0;
    int got;
    while ((got = fmt_next(&p, end, src, &t, &err)) > 0) {
        if (i == a->len) return 0;
        const FmtToken *x = &a->items[i++];
        if (x->kind != t.kind || x->len != t.len || memcmp(a->base + x->start, src + t.start, t.len)) return 0;
    }
    return got == 0 && i == a->len;
}

static const char *fmt_base;  /* source of the token array being printed */

static int fmt_is(const FmtToken *t, const char *text) {
    size_t n = strlen(text);
    return t->len == n && !memcmp(fmt_base + t->start, text, n);
}

static int fmt_keyword(const FmtToken *t) {
    static const char *const words[] = {"if", "while", "return", "else", "const", "let", "export", "function",
        "type", "break", "continue", NULL};
    if (t->kind != FMT_WORD) return 0;
    for (const char *const *w = words; *w; w++) if (fmt_is(t, *w)) return 1;
    return 0;
}

/* An operator is unary when nothing value-like precedes it. */
static int fmt_unary(const FmtToken *t, const FmtToken *prev) {
    if (t->kind != FMT_OP || t->len != 1 || (fmt_base[t->start] != '-' && fmt_base[t->start] != '!' && fmt_base[t->start] != '~')) return 0;
    if (!prev) return 1;
    if (prev->kind == FMT_NUM || prev->kind == FMT_CLOSE) return 0;
    if (prev->kind == FMT_WORD && !fmt_keyword(prev)) return 0;
    return 1;
}

typedef struct { Buffer out; unsigned depth, pending; int space; } FmtPrinter;

static void fmt_text(FmtPrinter *pr, const char *text, size_t len) {
    if (pr->pending && pr->out.len) {
        for (unsigned n = 0; n < pr->pending; n++) byte(&pr->out, '\n');
        for (unsigned n = 0; n < pr->depth; n++) append(&pr->out, "    ", 4);
    } else if (pr->space && pr->out.len) byte(&pr->out, ' ');
    pr->pending = 0;
    pr->space = 0;
    append(&pr->out, text, len);
}

static void fmt_print(const FmtTokens *tokens, Buffer *result) {
    FmtPrinter pr = {.out = *result};
    pr.out.len = 0;
    fmt_base = tokens->base;
    reserve(&pr.out, (size_t)(tokens->len * 2) + 4096);
    const FmtToken *prev = NULL;      /* previous code token (comments excluded) */
    int prev_unary = 0, prev_was_comment = 0;
    for (size_t i = 0; i < tokens->len; i++) {
        const FmtToken *t = &tokens->items[i];
        const FmtToken *next = i + 1 < tokens->len ? &tokens->items[i + 1] : NULL;
        if (t->kind == FMT_LINE || t->kind == FMT_BLOCK) {
            if (t->nl == 0 && i > 0) {
                /* Trailing comment: stays on the current line; any owed newline survives. */
                unsigned owed = pr.pending;
                pr.pending = 0;
                pr.space = !(prev && prev->kind == FMT_OPEN && !prev_was_comment);
                fmt_text(&pr, fmt_base + t->start, t->len);
                pr.pending = owed;
            } else {
                if (i > 0) {
                    unsigned want = t->nl >= 2 && !(prev && prev->kind == FMT_LBRACE && !prev_was_comment) ? 2 : 1;
                    if (pr.pending < want) pr.pending = want;
                }
                fmt_text(&pr, fmt_base + t->start, t->len);
            }
            if (t->kind == FMT_LINE) { if (!pr.pending) pr.pending = 1; }
            else if (!pr.pending) {
                if (next && next->nl) pr.pending = 1; else pr.space = 1;
            }
            prev_was_comment = 1;
            continue;
        }
        int unary = fmt_unary(t, prev);
        if (t->kind == FMT_RBRACE) {
            if (pr.depth) pr.depth--;
            if (!(prev && prev->kind == FMT_LBRACE && !prev_was_comment)) pr.pending = 1;
        } else if (pr.pending) {
            if (t->nl >= 2 && pr.pending < 2 && !(prev && prev->kind == FMT_LBRACE && !prev_was_comment)) pr.pending = 2;
        } else if (prev && !pr.space) {
            int space = 1;
            if (t->kind == FMT_CLOSE || t->kind == FMT_COMMA || t->kind == FMT_SEMI || t->kind == FMT_COLON) space = 0;
            else if (prev->kind == FMT_OPEN) space = 0;
            else if (prev_unary) space = t->kind == FMT_OP;
            else if (t->kind == FMT_OPEN && prev->kind == FMT_WORD && !fmt_keyword(prev)) space = 0;
            pr.space = space;
        }
        fmt_text(&pr, fmt_base + t->start, t->len);
        switch (t->kind) {
            case FMT_LBRACE:
                pr.depth++;
                if (next && next->kind == FMT_RBRACE) pr.pending = 0; else pr.pending = 1;
                break;
            case FMT_RBRACE:
                if (next && fmt_is(next, "else")) pr.space = 1;
                else pr.pending = pr.depth ? 1 : 2;
                break;
            case FMT_SEMI:
                pr.pending = pr.depth ? 1 : 2;
                break;
            default: break;
        }
        prev = t;
        prev_unary = unary;
        prev_was_comment = 0;
    }
    if (pr.out.len) byte(&pr.out, '\n');
    *result = pr.out;
}

static void fmt_position(const char *src, const char *at, size_t *line, size_t *column) {
    *line = 1; *column = 1;
    for (const char *scan = src; scan < at; scan++) {
        if (*scan == '\n') { (*line)++; *column = 1; } else (*column)++;
    }
}

static int fmt_read(const char *path, Buffer *buf) {
    FILE *file = strcmp(path, "-") ? fopen(path, "rb") : stdin;
    if (!file) { fprintf(stderr, "%s: %s\n", path, strerror(errno)); return 0; }
    buf->len = 0;
    for (;;) {
        reserve(buf, buf->len + 65536);
        size_t got = fread(buf->data + buf->len, 1, buf->cap - buf->len, file);
        buf->len += got;
        if (buf->len > (size_t)256 << 20) { fprintf(stderr, "%s: input exceeds 256 MiB\n", path); break; }
        if (got == 0) break;
    }
    int ok = !ferror(file) && buf->len <= (size_t)256 << 20;
    if (!ok && ferror(file)) fprintf(stderr, "%s: read error\n", path);
    if (file != stdin) fclose(file);
    return ok;
}

static int fmt_write(const char *path, const Buffer *buf) {
    struct stat info;
    if (stat(path, &info)) { fprintf(stderr, "%s: %s\n", path, strerror(errno)); return 0; }
    size_t n = strlen(path);
    char *temp = resize(NULL, n + 16);
    memcpy(temp, path, n);
    memcpy(temp + n, ".fmt.XXXXXX", 12);
    int fd = mkstemp(temp);
    if (fd < 0) { fprintf(stderr, "%s: %s\n", path, strerror(errno)); free(temp); return 0; }
    int ok = fchmod(fd, info.st_mode & 07777) == 0;
    for (size_t done = 0; ok && done < buf->len;) {
        ssize_t wrote = write(fd, buf->data + done, buf->len - done);
        if (wrote < 0 && errno == EINTR) continue;
        if (wrote <= 0) ok = 0; else done += (size_t)wrote;
    }
    if (close(fd)) ok = 0;
    if (ok && rename(temp, path)) ok = 0;
    if (!ok) { fprintf(stderr, "%s: %s\n", path, strerror(errno)); unlink(temp); }
    free(temp);
    return ok;
}

/* Returns 0 = already formatted, 1 = reformatted (or would be, with --check), 2 = error. */
static int fmt_file(const char *path, int check, Buffer *src, Buffer *dst, FmtTokens *before) {
    if (!fmt_read(path, src)) return 2;
    if (!fmt_lex((const char *)src->data, src->len, before)) {
        size_t line, column;
        fmt_position((const char *)src->data, before->error_at, &line, &column);
        fprintf(stderr, "%s:%zu:%zu: %s\n", path, line, column, before->error);
        return 2;
    }
    fmt_print(before, dst);
    if (!fmt_same(before, (const char *)dst->data, dst->len)) {
        fprintf(stderr, "%s: internal formatter error (token stream changed); file left untouched\n", path);
        return 2;
    }
    int stdio = !strcmp(path, "-");
    int changed = dst->len != src->len || memcmp(dst->data, src->data, dst->len);
    if (stdio && !check) {
        return fwrite(dst->data, 1, dst->len, stdout) == dst->len && !fflush(stdout) ? 0 : 2;
    }
    if (!changed) return 0;
    if (check) { printf("%s\n", stdio ? "<stdin>" : path); return 1; }
    return fmt_write(path, dst) ? 1 : 2;
}

static int fmt_main(int argc, char **argv) {
    int check = argc > 0 && !strcmp(argv[0], "--check");
    if (check) { argc--; argv++; }
    if (argc < 1) {
        fprintf(stderr, "usage: bolt --fmt [--check] file.ts... | bolt --fmt [--check] -\n");
        return 2;
    }
    Buffer src = {0}, dst = {0};
    FmtTokens before = {0};
    int status = 0;
    for (int i = 0; i < argc; i++) {
        int result = fmt_file(argv[i], check, &src, &dst, &before);
        if (result == 2) status = 2;
        else if (result == 1 && check && status == 0) status = 1;
    }
    free(src.data); free(dst.data); free(before.items);
    return status;
}
