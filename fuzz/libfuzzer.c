/* libFuzzer target for Bolt's frontend + Wasm emitter (Linux clang, real ASan/UBSan).
   Each input is compiled in --watch mode (non-exiting diagnostics via longjmp):
   first a line-aligned prefix, then the full input, so the second pass exercises
   incremental function reuse against the first pass's snapshot. */
#define main bolt_cli_main
#include "../bolt.c"
#undef main

static void fuzz_load(Compiler *ctx, const uint8_t *data, size_t size) {
    reserve(&ctx->input_bytes, size + 1 + TOKEN_PADDING);
    if (size) memcpy(ctx->input_bytes.data, data, size);
    memset(ctx->input_bytes.data + size, 0, 1 + TOKEN_PADDING);
    ctx->input_bytes.len = size;
}

static int fuzz_compile(Compiler *ctx) {
    if (setjmp(ctx->recovery)) return 1;
    compile(ctx);
    return 0;
}

static void fuzz_commit(Compiler *ctx) {
    Snapshot spare = ctx->previous;
    ctx->previous = (Snapshot){ctx->input_bytes, ctx->bodies, ctx->records, ctx->calls};
    ctx->input_bytes = spare.text;
    ctx->bodies = spare.code;
    ctx->records = spare.records;
    ctx->calls = spare.calls;
}

static void fuzz_release(Compiler *ctx) {
    Buffer *buffers[] = {&ctx->types, &ctx->signatures, &ctx->exports, &ctx->bodies, &ctx->body,
        &ctx->module, &ctx->input_bytes, &ctx->records, &ctx->calls, &ctx->previous.text,
        &ctx->previous.code, &ctx->previous.records, &ctx->previous.calls};
    for (size_t index = 0; index < sizeof buffers / sizeof *buffers; index++) free(buffers[index]->data);
    free(ctx->functions);
    free(ctx->symbols);
    free(ctx);
}

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
    if (size > 65536) return 0;
    Compiler *ctx = calloc(1, sizeof *ctx);
    if (!ctx) return 0;
    ctx->path = "fuzz.ts";
    ctx->watching = 1;
    size_t cut = size / 2;
    while (cut < size && data[cut] != '\n') cut++;
    fuzz_load(ctx, data, cut);
    if (!fuzz_compile(ctx)) fuzz_commit(ctx);
    fuzz_load(ctx, data, size);
    if (!fuzz_compile(ctx)) {
        /* A successful compile must emit a Wasm header. */
        if (ctx->module.len < 8 || memcmp(ctx->module.data, "\0asm\1\0\0\0", 8)) __builtin_trap();
        /* Identical source through the reuse path must produce identical bytes. */
        size_t fresh_len = ctx->module.len;
        uint8_t *fresh = malloc(fresh_len);
        if (!fresh) __builtin_trap();
        memcpy(fresh, ctx->module.data, fresh_len);
        fuzz_commit(ctx);
        fuzz_load(ctx, data, size);
        if (fuzz_compile(ctx)) __builtin_trap();
        if (ctx->module.len != fresh_len || memcmp(ctx->module.data, fresh, fresh_len)) __builtin_trap();
        free(fresh);
    }
    fuzz_release(ctx);
    return 0;
}
