/* lsp.h — `bolt --lsp`: Language Server Protocol over stdio (JSON-RPC 2.0, Content-Length framing).
 *
 * Features: diagnostics on open/change (the compiler's own first error, so the editor and the CLI
 * always agree), whole-document formatting (the `--fmt` printer and its token check), document
 * symbols, go to definition and hover for functions, parameters and locals.
 *
 * Projects: if a `bolt.project` file in the document's directory or an ancestor lists the
 * document, every listed file is parsed (open buffers take precedence over disk) and linked
 * together, so cross-file calls resolve and link errors land in the file that caused them.
 * The file holds the same arguments as `bolt --project`: one source path per line, relative
 * to the file, plus an optional `--memory` line. `#` starts a comment line.
 *
 * Without a project, a file is checked exactly as `bolt file.ts out.wasm` would compile it
 * (no memory intrinsics; those need `--memory` in a bolt.project).
 *
 * Positions are UTF-16 code units, as LSP requires by default. */
#include <ctype.h>
#include <limits.h>
#include <strings.h>

typedef struct { char *path, *real, *uri; Buffer text; } LspDoc;
static LspDoc *lsp_docs;
static size_t lsp_doc_count;
static int lsp_shutdown;

/* ---------- JSON reading (tolerant, allocation-free except string decoding) ---------- */

static const char *js_ws(const char *p, const char *e) {
    while (p < e && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
    return p;
}

static const char *js_string_end(const char *p, const char *e) {  /* p at opening quote */
    for (p++; p < e; p++) {
        if (*p == '\\') { p++; continue; }
        if (*p == '"') return p + 1;
    }
    return NULL;
}

static const char *js_skip(const char *p, const char *e) {
    p = js_ws(p, e);
    if (p >= e) return NULL;
    if (*p == '"') return js_string_end(p, e);
    if (*p == '{' || *p == '[') {
        unsigned depth = 0;
        while (p < e) {
            if (*p == '"') { p = js_string_end(p, e); if (!p) return NULL; continue; }
            if (*p == '{' || *p == '[') depth++;
            else if (*p == '}' || *p == ']') { if (--depth == 0) return p + 1; }
            p++;
        }
        return NULL;
    }
    const char *start = p;
    while (p < e && !strchr(",}] \t\r\n", *p)) p++;
    return p > start ? p : NULL;
}

static const char *js_get(const char *p, const char *e, const char *key) {
    if (!p) return NULL;
    p = js_ws(p, e);
    if (p >= e || *p != '{') return NULL;
    size_t klen = strlen(key);
    for (p++;;) {
        p = js_ws(p, e);
        if (p >= e || *p != '"') return NULL;
        const char *kend = js_string_end(p, e);
        if (!kend) return NULL;
        int match = (size_t)(kend - p - 2) == klen && !memcmp(p + 1, key, klen);
        p = js_ws(kend, e);
        if (p >= e || *p != ':') return NULL;
        const char *value = js_ws(p + 1, e);
        if (match) return value;
        p = js_ws(js_skip(value, e), e);
        if (!p || p >= e || *p != ',') return NULL;
        p++;
    }
}

static const char *js_at(const char *p, const char *e, size_t index) {  /* array element */
    if (!p) return NULL;
    p = js_ws(p, e);
    if (p >= e || *p != '[') return NULL;
    p = js_ws(p + 1, e);
    if (p < e && *p == ']') return NULL;
    for (size_t i = 0;; i++) {
        if (i == index) return p;
        p = js_ws(js_skip(p, e), e);
        if (!p || p >= e || *p != ',') return NULL;
        p = js_ws(p + 1, e);
    }
}

static void js_utf8(Buffer *out, uint32_t cp) {
    uint8_t b[4];
    size_t n;
    if (cp < 0x80) { b[0] = cp; n = 1; }
    else if (cp < 0x800) { b[0] = 0xC0 | cp >> 6; b[1] = 0x80 | (cp & 63); n = 2; }
    else if (cp < 0x10000) { b[0] = 0xE0 | cp >> 12; b[1] = 0x80 | (cp >> 6 & 63); b[2] = 0x80 | (cp & 63); n = 3; }
    else { b[0] = 0xF0 | cp >> 18; b[1] = 0x80 | (cp >> 12 & 63); b[2] = 0x80 | (cp >> 6 & 63); b[3] = 0x80 | (cp & 63); n = 4; }
    append(out, b, n);
}

static int js_hex4(const char *p, const char *e, uint32_t *v) {
    if (e - p < 4) return 0;
    *v = 0;
    for (int i = 0; i < 4; i++) {
        char c = p[i];
        int d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
        if (d < 0) return 0;
        *v = *v << 4 | d;
    }
    return 1;
}

/* Decodes a JSON string into out (NUL-terminated, len excludes the NUL). */
static int js_str(const char *p, const char *e, Buffer *out) {
    out->len = 0;
    if (!p || p >= e || *p != '"') return 0;
    for (p++; p < e && *p != '"'; p++) {
        if (*p != '\\') { append(out, p, 1); continue; }
        if (++p >= e) return 0;
        switch (*p) {
            case 'n': append(out, "\n", 1); break;
            case 't': append(out, "\t", 1); break;
            case 'r': append(out, "\r", 1); break;
            case 'b': append(out, "\b", 1); break;
            case 'f': append(out, "\f", 1); break;
            case 'u': {
                uint32_t cp, lo;
                if (!js_hex4(p + 1, e, &cp)) return 0;
                p += 4;
                if (cp >= 0xD800 && cp < 0xDC00 && e - p > 6 && p[1] == '\\' && p[2] == 'u' &&
                    js_hex4(p + 3, e, &lo) && lo >= 0xDC00 && lo < 0xE000) {
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                    p += 6;
                } else if (cp >= 0xD800 && cp < 0xE000) cp = 0xFFFD;
                js_utf8(out, cp);
                break;
            }
            default: append(out, p, 1);
        }
    }
    if (p >= e) return 0;
    reserve(out, out->len + 1 + TOKEN_PADDING);
    memset(out->data + out->len, 0, 1 + TOKEN_PADDING);
    return 1;
}

static long js_int(const char *p, const char *e, long fallback) {
    if (!p || p >= e || !(*p == '-' || (*p >= '0' && *p <= '9'))) return fallback;
    return strtol(p, NULL, 10);  /* message buffer is NUL-terminated */
}

/* ---------- JSON writing ---------- */

static void jw(Buffer *b, const char *s) { append(b, s, strlen(s)); }

static void jw_num(Buffer *b, long v) {
    char tmp[32];
    append(b, tmp, (size_t)snprintf(tmp, sizeof tmp, "%ld", v));
}

static void jw_str(Buffer *b, const char *s, size_t n) {
    static const char hex[] = "0123456789abcdef";
    append(b, "\"", 1);
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') { char esc[2] = {'\\', (char)c}; append(b, esc, 2); }
        else if (c == '\n') append(b, "\\n", 2);
        else if (c == '\r') append(b, "\\r", 2);
        else if (c == '\t') append(b, "\\t", 2);
        else if (c < 0x20) { char esc[6] = {'\\', 'u', '0', '0', hex[c >> 4], hex[c & 15]}; append(b, esc, 6); }
        else append(b, s + i, 1);
    }
    append(b, "\"", 1);
}

static void lsp_send(Buffer *body) {
    printf("Content-Length: %zu\r\n\r\n", body->len);
    fwrite(body->data, 1, body->len, stdout);
    fflush(stdout);
}

static void lsp_reply_start(Buffer *b, const char *id, size_t id_len) {
    b->len = 0;
    jw(b, "{\"jsonrpc\":\"2.0\",\"id\":");
    append(b, id, id_len);
    jw(b, ",\"result\":");
}

static void lsp_error(const char *id, size_t id_len, int code, const char *message) {
    Buffer b = {0};
    jw(&b, "{\"jsonrpc\":\"2.0\",\"id\":");
    if (id) append(&b, id, id_len); else jw(&b, "null");
    jw(&b, ",\"error\":{\"code\":");
    jw_num(&b, code);
    jw(&b, ",\"message\":");
    jw_str(&b, message, strlen(message));
    jw(&b, "}}");
    lsp_send(&b);
    free(b.data);
}

/* ---------- paths, URIs, positions ---------- */

static char *lsp_dup(const char *s, size_t n) {
    char *d = resize(NULL, n + 1);
    memcpy(d, s, n);
    d[n] = 0;
    return d;
}

static char *lsp_uri_to_path(const char *uri) {
    if (strncmp(uri, "file://", 7)) return NULL;
    const char *p = uri + 7;
    if (!strncmp(p, "localhost/", 10)) p += 9;
    if (*p != '/') return NULL;
    Buffer out = {0};
    uint32_t v;
    for (; *p; p++) {
        char pair[4] = {'0', '0', 0, 0};
        if (*p == '%' && p[1] && p[2]) {
            pair[2] = p[1]; pair[3] = p[2];
            if (js_hex4(pair, pair + 4, &v)) { uint8_t c = (uint8_t)v; append(&out, &c, 1); p += 2; continue; }
        }
        append(&out, p, 1);
    }
    append(&out, "", 1);
    return (char *)out.data;
}

static char *lsp_path_to_uri(const char *path) {
    static const char hex[] = "0123456789ABCDEF";
    Buffer out = {0};
    jw(&out, "file://");
    for (const unsigned char *p = (const unsigned char *)path; *p; p++) {
        if (isalnum(*p) || strchr("-._~/", *p)) append(&out, p, 1);
        else { char esc[3] = {'%', hex[*p >> 4], hex[*p & 15]}; append(&out, esc, 3); }
    }
    append(&out, "", 1);
    return (char *)out.data;
}

static char *lsp_real(const char *path) {
    char buf[PATH_MAX];
    if (realpath(path, buf)) return lsp_dup(buf, strlen(buf));
    /* Unsaved or deleted file: resolve the directory so /tmp and /private/tmp still compare equal. */
    const char *slash = strrchr(path, '/');
    if (slash && slash != path) {
        char *dir = lsp_dup(path, (size_t)(slash - path));
        char *resolved = realpath(dir, buf) ? buf : NULL;
        free(dir);
        if (resolved) {
            size_t n = strlen(buf);
            char *full = resize(NULL, n + strlen(slash) + 1);
            memcpy(full, buf, n);
            strcpy(full + n, slash);
            return full;
        }
    }
    return lsp_dup(path, strlen(path));
}

static void lsp_position(const char *text, size_t offset, long *line, long *character) {
    long l = 0, c = 0;
    for (size_t i = 0; i < offset; i++) {
        unsigned char ch = (unsigned char)text[i];
        if (ch == '\n') { l++; c = 0; }
        else if ((ch & 0xC0) == 0x80) continue;
        else c += ch >= 0xF0 ? 2 : 1;
    }
    *line = l;
    *character = c;
}

static size_t lsp_offset(const char *text, size_t len, long line, long character) {
    size_t i = 0;
    for (long l = 0; l < line && i < len; i++) if (text[i] == '\n') l++;
    for (long c = 0; i < len && text[i] != '\n' && c < character; ) {
        unsigned char ch = (unsigned char)text[i++];
        c += ch >= 0xF0 ? 2 : 1;
        while (i < len && ((unsigned char)text[i] & 0xC0) == 0x80) i++;
    }
    return i;
}

static void jw_pos(Buffer *b, const char *text, size_t offset) {
    long line, character;
    lsp_position(text, offset, &line, &character);
    jw(b, "{\"line\":"); jw_num(b, line); jw(b, ",\"character\":"); jw_num(b, character); jw(b, "}");
}

static void jw_range(Buffer *b, const char *text, size_t start, size_t end) {
    jw(b, "{\"start\":"); jw_pos(b, text, start); jw(b, ",\"end\":"); jw_pos(b, text, end); jw(b, "}");
}

static int lsp_ident(unsigned char c) { return letter(c) || (c >= '0' && c <= '9'); }

/* ---------- documents ---------- */

static LspDoc *lsp_find(const char *real) {
    for (size_t i = 0; i < lsp_doc_count; i++) if (!strcmp(lsp_docs[i].real, real)) return &lsp_docs[i];
    return NULL;
}

static void lsp_set_text(Buffer *text, const Buffer *src) {
    text->len = 0;
    reserve(text, src->len + 1 + TOKEN_PADDING);
    if (src->len) memcpy(text->data, src->data, src->len);
    memset(text->data + src->len, 0, 1 + TOKEN_PADDING);
    text->len = src->len;
}

static int lsp_read_file(const char *path, Buffer *out) {
    FILE *file = fopen(path, "rb");
    if (!file) return 0;
    out->len = 0;
    char chunk[65536];
    size_t n;
    while ((n = fread(chunk, 1, sizeof chunk, file)) > 0) {
        if (out->len + n > 268435456) { fclose(file); return 0; }
        append(out, chunk, n);
    }
    int ok = !ferror(file);
    fclose(file);
    reserve(out, out->len + 1 + TOKEN_PADDING);
    memset(out->data + out->len, 0, 1 + TOKEN_PADDING);
    return ok;
}

/* ---------- checking ---------- */

typedef struct { const char *message; size_t offset; int has; } LspDiag;

static void lsp_free_compiler(Compiler *ctx) {
    Buffer *buffers[] = {&ctx->types, &ctx->signatures, &ctx->exports, &ctx->bodies, &ctx->body,
        &ctx->module, &ctx->input_bytes, &ctx->records, &ctx->calls};
    for (size_t i = 0; i < sizeof buffers / sizeof *buffers; i++) free(buffers[i]->data);
    free(ctx->functions);
    free(ctx->symbols);
    free(ctx);
}

static int lsp_compile_text(const Buffer *text, int memory, int deferred, Compiler **out, LspDiag *diag) {
    Compiler *ctx = calloc(1, sizeof *ctx);
    if (!ctx) { fprintf(stderr, "bolt --lsp: out of memory\n"); exit(1); }
    ctx->path = "<lsp>";
    ctx->capturing = 1;
    ctx->deferred = deferred;
    ctx->memory = memory;
    lsp_set_text(&ctx->input_bytes, text);
    diag->has = 0;
    if (setjmp(ctx->recovery)) {
        diag->has = 1;
        diag->message = ctx->diag_message;
        diag->offset = ctx->diag_offset;
    } else compile(ctx);
    *out = ctx;
    return !diag->has;
}

static void lsp_publish(const char *uri, const Buffer *text, const LspDiag *diag) {
    Buffer b = {0};
    jw(&b, "{\"jsonrpc\":\"2.0\",\"method\":\"textDocument/publishDiagnostics\",\"params\":{\"uri\":");
    jw_str(&b, uri, strlen(uri));
    jw(&b, ",\"diagnostics\":[");
    if (diag->has) {
        const char *src = text ? (const char *)text->data : "";
        size_t len = text ? text->len : 0, start = diag->offset > len ? len : diag->offset, end = start;
        while (end < len && lsp_ident((unsigned char)src[end])) end++;
        if (end == start && end < len && src[end] != '\n' && src[end] != '\r') {
            end++;
            while (end < len && ((unsigned char)src[end] & 0xC0) == 0x80) end++;
        }
        jw(&b, "{\"range\":");
        jw_range(&b, src, start, end);
        jw(&b, ",\"severity\":1,\"source\":\"bolt\",\"message\":");
        jw_str(&b, diag->message, strlen(diag->message));
        jw(&b, "}");
    }
    jw(&b, "]}}");
    lsp_send(&b);
    free(b.data);
}

/* paths: resolved, for comparing files. shown: as reached from the editor's own path, for URIs. */
typedef struct { char **paths, **shown; size_t count; int memory; } LspProject;

static void lsp_project_free(LspProject *project) {
    for (size_t i = 0; i < project->count; i++) { free(project->paths[i]); free(project->shown[i]); }
    free(project->paths);
    free(project->shown);
    memset(project, 0, sizeof *project);
}

/* Finds the nearest bolt.project above the document that lists it. Walks up from the path the
 * editor used (so URIs sent back match its view of symlinks) and compares resolved paths. */
static int lsp_project_for(const LspDoc *doc, LspProject *project) {
    memset(project, 0, sizeof *project);
    const char *real = doc->real;
    char *dir = lsp_dup(doc->path, strlen(doc->path));
    for (char *slash = strrchr(dir, '/'); slash; slash = strrchr(dir, '/')) {
        *slash = 0;
        size_t dlen = strlen(dir);
        char *file = resize(NULL, dlen + 16);
        memcpy(file, dir, dlen);
        strcpy(file + dlen, "/bolt.project");
        Buffer manifest = {0};
        int found = lsp_read_file(file, &manifest);
        free(file);
        if (found) {
            int listed = 0;
            char *line = (char *)manifest.data, *end = line + manifest.len;
            while (line < end) {
                char *next = memchr(line, '\n', (size_t)(end - line));
                if (!next) next = end;
                char *a = line, *b = next;
                while (a < b && isspace((unsigned char)*a)) a++;
                while (b > a && isspace((unsigned char)b[-1])) b--;
                if (b > a && *a != '#') {
                    if ((size_t)(b - a) == 8 && !memcmp(a, "--memory", 8)) project->memory = 1;
                    else {
                        char *rel = lsp_dup(a, (size_t)(b - a));
                        char *joined;
                        if (*rel == '/') joined = rel;
                        else {
                            joined = resize(NULL, dlen + strlen(rel) + 2);
                            memcpy(joined, dir, dlen);
                            joined[dlen] = '/';
                            strcpy(joined + dlen + 1, rel);
                            free(rel);
                        }
                        char *resolved = lsp_real(joined);
                        listed |= !strcmp(resolved, real);
                        project->paths = resize(project->paths, (project->count + 1) * sizeof *project->paths);
                        project->shown = resize(project->shown, (project->count + 1) * sizeof *project->shown);
                        project->shown[project->count] = joined;
                        project->paths[project->count++] = resolved;
                    }
                }
                line = next + 1;
            }
            free(manifest.data);
            if (listed) { free(dir); return 1; }
            lsp_project_free(project);
        }
    }
    free(dir);
    return 0;
}

static void lsp_check_project(const LspProject *lp) {
    size_t n = lp->count;
    Unit *units = calloc(n, sizeof *units);
    Buffer *texts = calloc(n, sizeof *texts);
    LspDiag *diags = calloc(n, sizeof *diags);
    char **uris = calloc(n, sizeof *uris);
    int parsed = 1;
    for (size_t i = 0; i < n; i++) {
        LspDoc *doc = lsp_find(lp->paths[i]);
        uris[i] = doc ? lsp_dup(doc->uri, strlen(doc->uri)) : lsp_path_to_uri(lp->shown[i]);
        units[i].path = lp->paths[i];
        if (doc) lsp_set_text(&texts[i], &doc->text);
        else if (!lsp_read_file(lp->paths[i], &texts[i])) {
            diags[i] = (LspDiag){"cannot read file listed in bolt.project", 0, 1};
            parsed = 0;
            continue;
        }
        Compiler *worker;
        if (!lsp_compile_text(&texts[i], lp->memory, 1, &worker, &diags[i])) parsed = 0;
        units[i].pending = (Snapshot){worker->input_bytes, worker->bodies, worker->records, worker->calls};
        worker->input_bytes = worker->bodies = worker->records = worker->calls = (Buffer){0};
        lsp_free_compiler(worker);
    }
    if (parsed && n) {
        Project project = {.units = units, .size = (unsigned)n, .memory = lp->memory};
        project.parts = calloc(n + 3, sizeof *project.parts);
        Compiler *ctx = calloc(1, sizeof *ctx);
        ctx->capturing = 1;
        ctx->memory = lp->memory;
        if (link_project(ctx, &project)) {
            for (size_t i = 0; i < n; i++) {
                if (ctx->path == units[i].path) { diags[i] = (LspDiag){ctx->diag_message, ctx->diag_offset, 1}; break; }
            }
        }
        free(project.parts);
        lsp_free_compiler(ctx);
    }
    for (size_t i = 0; i < n; i++) {
        lsp_publish(uris[i], &texts[i], &diags[i]);
        Snapshot *s = &units[i].pending;
        free(s->text.data); free(s->code.data); free(s->records.data); free(s->calls.data);
        free(texts[i].data);
        free(uris[i]);
    }
    free(units); free(texts); free(diags); free(uris);
}

static void lsp_check(LspDoc *doc) {
    LspProject project = {0};
    if (lsp_project_for(doc, &project)) {
        lsp_check_project(&project);
        lsp_project_free(&project);
        return;
    }
    Compiler *ctx;
    LspDiag diag = {0};
    lsp_compile_text(&doc->text, 0, 0, &ctx, &diag);
    lsp_publish(doc->uri, &doc->text, &diag);
    lsp_free_compiler(ctx);
}

/* ---------- source outline (functions, parameters, locals) ---------- */

typedef struct { uint32_t start, len; } LspSpan;
typedef struct {
    LspSpan name;
    size_t start, end;  /* declaration including `export`, through the closing brace */
    int exported;
    size_t first_param, params, first_local, locals;
} LspFunction;
typedef struct { LspFunction *fns; size_t count; LspSpan *names; size_t name_count; } LspOutline;

static void lsp_outline_free(LspOutline *o) { free(o->fns); free(o->names); memset(o, 0, sizeof *o); }

static void lsp_push_name(LspOutline *o, LspSpan s) {
    o->names = resize(o->names, (o->name_count + 1) * sizeof *o->names);
    o->names[o->name_count++] = s;
}

static int lsp_outline(const Buffer *text, LspOutline *o, FmtTokens *tokens) {
    memset(o, 0, sizeof *o);
    if (!fmt_lex((const char *)text->data, text->len, tokens)) return 0;
    const char *src = (const char *)text->data;
    size_t code_len = 0;
    FmtToken *t = tokens->items;
    for (size_t i = 0; i < tokens->len; i++)  /* drop comments in place */
        if (t[i].kind != FMT_LINE && t[i].kind != FMT_BLOCK) t[code_len++] = t[i];
    tokens->len = code_len;
#define TOK_IS(k, s) (t[k].len == strlen(s) && !memcmp(src + t[k].start, s, t[k].len))
    for (size_t i = 0; i + 1 < code_len; i++) {
        if (!(t[i].kind == FMT_WORD && TOK_IS(i, "function") && t[i + 1].kind == FMT_WORD)) continue;
        LspFunction fn = {.name = {t[i + 1].start, t[i + 1].len}};
        fn.exported = i > 0 && TOK_IS(i - 1, "export");
        fn.start = t[fn.exported ? i - 1 : i].start;
        fn.first_param = o->name_count;
        size_t k = i + 2;
        if (k < code_len && t[k].kind == FMT_OPEN) {
            for (k++; k < code_len && t[k].kind != FMT_CLOSE; k++)
                if (t[k].kind == FMT_WORD && k + 1 < code_len && t[k + 1].kind == FMT_COLON)
                    lsp_push_name(o, (LspSpan){t[k].start, t[k].len});
        }
        fn.params = o->name_count - fn.first_param;
        while (k < code_len && t[k].kind != FMT_LBRACE) k++;
        fn.first_local = o->name_count;
        unsigned depth = 0;
        fn.end = text->len;
        for (; k < code_len; k++) {
            if (t[k].kind == FMT_LBRACE) depth++;
            else if (t[k].kind == FMT_RBRACE && --depth == 0) { fn.end = t[k].start + 1; break; }
            else if ((TOK_IS(k, "let") || TOK_IS(k, "const")) && k + 1 < code_len && t[k + 1].kind == FMT_WORD)
                lsp_push_name(o, (LspSpan){t[k + 1].start, t[k + 1].len});
        }
        fn.locals = o->name_count - fn.first_local;
        o->fns = resize(o->fns, (o->count + 1) * sizeof *o->fns);
        o->fns[o->count++] = fn;
        i = k;
    }
#undef TOK_IS
    return 1;
}

static void jw_signature(Buffer *b, const char *src, const LspOutline *o, const LspFunction *fn) {
    if (fn->exported) jw(b, "export ");
    jw(b, "function ");
    append(b, src + fn->name.start, fn->name.len);
    jw(b, "(");
    for (size_t p = 0; p < fn->params; p++) {
        if (p) jw(b, ", ");
        LspSpan s = o->names[fn->first_param + p];
        append(b, src + s.start, s.len);
        jw(b, ": i32");
    }
    jw(b, "): i32");
}

/* ---------- requests ---------- */

static LspDoc *lsp_doc_param(const char *params, const char *e, Buffer *scratch) {
    if (!js_str(js_get(js_get(params, e, "textDocument"), e, "uri"), e, scratch)) return NULL;
    char *path = lsp_uri_to_path((const char *)scratch->data);
    if (!path) return NULL;
    char *real = lsp_real(path);
    LspDoc *doc = lsp_find(real);
    free(path); free(real);
    return doc;
}

typedef struct { const LspDoc *doc; size_t start, end; int kind; const LspFunction *fn; } LspHit;

/* Resolves the identifier at the request position: parameter or local of the enclosing
 * function first, then a function in this document, then in its bolt.project files. */
static int lsp_resolve(const char *params, const char *e, Buffer *scratch, LspHit *hit, Buffer *hover) {
    LspDoc *doc = lsp_doc_param(params, e, scratch);
    if (!doc) return 0;
    const char *pos = js_get(params, e, "position");
    const char *src = (const char *)doc->text.data;
    size_t at = lsp_offset(src, doc->text.len, js_int(js_get(pos, e, "line"), e, 0),
                           js_int(js_get(pos, e, "character"), e, 0));
    size_t a = at, b = at;
    while (a > 0 && lsp_ident((unsigned char)src[a - 1])) a--;
    while (b < doc->text.len && lsp_ident((unsigned char)src[b])) b++;
    if (a == b || !letter((unsigned char)src[a])) return 0;
    const char *word = src + a;
    size_t wlen = b - a;
    FmtTokens tokens = {0};
    LspOutline o = {0};
    int found = 0;
    if (lsp_outline(&doc->text, &o, &tokens)) {
        for (size_t f = 0; f < o.count && !found; f++) {
            const LspFunction *fn = &o.fns[f];
            if (at < fn->start || at > fn->end) continue;
            for (size_t n = 0; n < fn->params + fn->locals && !found; n++) {
                LspSpan s = o.names[fn->first_param + n];
                if (s.len == wlen && !memcmp(src + s.start, word, wlen)) {
                    *hit = (LspHit){doc, s.start, s.start + s.len, n < fn->params ? 1 : 2, NULL};
                    if (hover) {
                        jw(hover, n < fn->params ? "(parameter) " : "(local) ");
                        append(hover, word, wlen);
                        jw(hover, ": i32");
                    }
                    found = 1;
                }
            }
        }
        for (size_t f = 0; f < o.count && !found; f++) {
            const LspFunction *fn = &o.fns[f];
            if (fn->name.len == wlen && !memcmp(src + fn->name.start, word, wlen)) {
                *hit = (LspHit){doc, fn->name.start, fn->name.start + fn->name.len, 3, NULL};
                if (hover) jw_signature(hover, src, &o, fn);
                found = 1;
            }
        }
    }
    lsp_outline_free(&o);
    LspProject project = {0};
    if (!found && lsp_project_for(doc, &project)) {
        char *name = lsp_dup(word, wlen);
        for (size_t i = 0; i < project.count && !found; i++) {
            if (!strcmp(project.paths[i], doc->real)) continue;
            LspDoc *other = lsp_find(project.paths[i]);
            static LspDoc disk;  /* closed project file, read from disk for this lookup */
            if (!other) {
                free(disk.path); free(disk.real); free(disk.uri);
                disk.path = disk.real = NULL;
                disk.uri = lsp_path_to_uri(project.shown[i]);
                if (!lsp_read_file(project.paths[i], &disk.text)) continue;
                other = &disk;
            }
            const char *osrc = (const char *)other->text.data;
            if (lsp_outline(&other->text, &o, &tokens)) {
                for (size_t f = 0; f < o.count && !found; f++) {
                    const LspFunction *fn = &o.fns[f];
                    if (fn->name.len == wlen && !memcmp(osrc + fn->name.start, name, wlen)) {
                        *hit = (LspHit){other, fn->name.start, fn->name.start + fn->name.len, 3, NULL};
                        if (hover) jw_signature(hover, osrc, &o, fn);
                        found = 1;
                    }
                }
            }
            lsp_outline_free(&o);
        }
        free(name);
        lsp_project_free(&project);
    }
    free(tokens.items);
    return found;
}

static void lsp_request(const char *method, const char *id, size_t id_len, const char *params, const char *e) {
    Buffer b = {0}, scratch = {0};
    if (lsp_shutdown && strcmp(method, "shutdown")) {
        lsp_error(id, id_len, -32600, "server is shut down");
        return;
    }
    if (!strcmp(method, "initialize")) {
        lsp_reply_start(&b, id, id_len);
        jw(&b, "{\"capabilities\":{\"positionEncoding\":\"utf-16\","
               "\"textDocumentSync\":{\"openClose\":true,\"change\":1,\"save\":{\"includeText\":false}},"
               "\"documentFormattingProvider\":true,\"documentSymbolProvider\":true,"
               "\"definitionProvider\":true,\"hoverProvider\":true},"
               "\"serverInfo\":{\"name\":\"bolt\"}}}");
    } else if (!strcmp(method, "shutdown")) {
        lsp_shutdown = 1;
        lsp_reply_start(&b, id, id_len);
        jw(&b, "null}");
    } else if (!strcmp(method, "textDocument/formatting")) {
        LspDoc *doc = lsp_doc_param(params, e, &scratch);
        lsp_reply_start(&b, id, id_len);
        FmtTokens tokens = {0};
        Buffer out = {0};
        const char *src = doc ? (const char *)doc->text.data : NULL;
        if (doc && fmt_lex(src, doc->text.len, &tokens) && (fmt_print(&tokens, &out), 1) &&
            fmt_same(&tokens, (const char *)out.data, out.len) &&
            (out.len != doc->text.len || memcmp(out.data, src, out.len))) {
            jw(&b, "[{\"range\":");
            jw_range(&b, src, 0, doc->text.len);
            jw(&b, ",\"newText\":");
            jw_str(&b, (const char *)out.data, out.len);
            jw(&b, "}]}");
        } else jw(&b, "[]}");
        free(tokens.items);
        free(out.data);
    } else if (!strcmp(method, "textDocument/documentSymbol")) {
        LspDoc *doc = lsp_doc_param(params, e, &scratch);
        lsp_reply_start(&b, id, id_len);
        FmtTokens tokens = {0};
        LspOutline o = {0};
        jw(&b, "[");
        if (doc && lsp_outline(&doc->text, &o, &tokens)) {
            const char *src = (const char *)doc->text.data;
            for (size_t f = 0; f < o.count; f++) {
                const LspFunction *fn = &o.fns[f];
                Buffer sig = {0};
                jw_signature(&sig, src, &o, fn);
                if (f) jw(&b, ",");
                jw(&b, "{\"name\":");
                jw_str(&b, src + fn->name.start, fn->name.len);
                jw(&b, ",\"detail\":");
                jw_str(&b, (const char *)sig.data, sig.len);
                jw(&b, ",\"kind\":12,\"range\":");
                jw_range(&b, src, fn->start, fn->end);
                jw(&b, ",\"selectionRange\":");
                jw_range(&b, src, fn->name.start, fn->name.start + fn->name.len);
                jw(&b, "}");
                free(sig.data);
            }
        }
        jw(&b, "]}");
        if (doc) lsp_outline_free(&o);
        free(tokens.items);
    } else if (!strcmp(method, "textDocument/definition") || !strcmp(method, "textDocument/hover")) {
        int hover = method[13] == 'h';
        LspHit hit = {0};  /* set by lsp_resolve; zeroed for gcc -Wmaybe-uninitialized */
        Buffer text = {0};
        lsp_reply_start(&b, id, id_len);
        if (lsp_resolve(params, e, &scratch, &hit, hover ? &text : NULL)) {
            const char *src = (const char *)hit.doc->text.data;
            if (hover) {
                Buffer md = {0};
                jw(&md, "```ts\n");
                append(&md, text.data, text.len);
                jw(&md, "\n```");
                jw(&b, "{\"contents\":{\"kind\":\"markdown\",\"value\":");
                jw_str(&b, (const char *)md.data, md.len);
                jw(&b, "}}}");
                free(md.data);
            } else {
                jw(&b, "{\"uri\":");
                jw_str(&b, hit.doc->uri, strlen(hit.doc->uri));
                jw(&b, ",\"range\":");
                jw_range(&b, src, hit.start, hit.end);
                jw(&b, "}}");
            }
        } else jw(&b, "null}");
        free(text.data);
    } else {
        free(scratch.data);
        lsp_error(id, id_len, -32601, "method not found");
        return;
    }
    lsp_send(&b);
    free(b.data);
    free(scratch.data);
}

static void lsp_notification(const char *method, const char *params, const char *e) {
    Buffer uri = {0}, text = {0};
    int open = !strcmp(method, "textDocument/didOpen"), change = !strcmp(method, "textDocument/didChange");
    if (!strcmp(method, "exit")) exit(lsp_shutdown ? 0 : 1);
    if (!open && !change && strcmp(method, "textDocument/didClose")) return;
    const char *td = js_get(params, e, "textDocument");
    if (!js_str(js_get(td, e, "uri"), e, &uri)) return;
    char *path = lsp_uri_to_path((const char *)uri.data);
    if (!path) { free(uri.data); return; }
    char *real = lsp_real(path);
    LspDoc *doc = lsp_find(real);
    if (open) {
        if (!js_str(js_get(td, e, "text"), e, &text)) goto done;
        if (!doc) {
            lsp_docs = resize(lsp_docs, (lsp_doc_count + 1) * sizeof *lsp_docs);
            doc = &lsp_docs[lsp_doc_count++];
            *doc = (LspDoc){lsp_dup(path, strlen(path)), lsp_dup(real, strlen(real)),
                            lsp_dup((const char *)uri.data, uri.len), {0}};
        }
        lsp_set_text(&doc->text, &text);
        lsp_check(doc);
    } else if (change) {
        /* Full sync: the last content change holds the whole document. */
        const char *changes = js_get(params, e, "contentChanges"), *last = NULL, *item;
        for (size_t i = 0; (item = js_at(changes, e, i)); i++) last = item;
        if (!doc || !last || !js_str(js_get(last, e, "text"), e, &text)) goto done;
        lsp_set_text(&doc->text, &text);
        lsp_check(doc);
    } else if (doc) {
        LspDiag none = {0};
        lsp_publish(doc->uri, &doc->text, &none);
        free(doc->path); free(doc->real); free(doc->uri); free(doc->text.data);
        *doc = lsp_docs[--lsp_doc_count];
    }
done:
    free(path); free(real); free(uri.data); free(text.data);
}

static int lsp_main(void) {
    Buffer message = {0};
    char header[1024];
    for (;;) {
        long length = -1;
        for (;;) {
            if (!fgets(header, sizeof header, stdin)) return lsp_shutdown ? 0 : 1;
            if (!strcmp(header, "\r\n") || !strcmp(header, "\n")) break;
            if (!strncasecmp(header, "Content-Length:", 15)) length = strtol(header + 15, NULL, 10);
        }
        if (length < 0 || length > 268435456) { fprintf(stderr, "bolt --lsp: bad Content-Length\n"); return 1; }
        reserve(&message, (size_t)length + 1);
        if (fread(message.data, 1, (size_t)length, stdin) != (size_t)length) return lsp_shutdown ? 0 : 1;
        message.data[length] = 0;
        const char *p = (const char *)message.data, *e = p + length;
        Buffer method = {0};
        const char *id = js_get(p, e, "id"), *id_end = id ? js_skip(id, e) : NULL;
        const char *params = js_get(p, e, "params");
        if (!js_str(js_get(p, e, "method"), e, &method)) {
            if (!id && !js_get(p, e, "result") && !js_get(p, e, "error"))
                lsp_error(NULL, 0, -32700, "parse error");
            free(method.data);
            continue;  /* responses to server requests are ignored */
        }
        if (id && id_end) lsp_request((const char *)method.data, id, (size_t)(id_end - id), params, e);
        else lsp_notification((const char *)method.data, params, e);
        free(method.data);
    }
}
