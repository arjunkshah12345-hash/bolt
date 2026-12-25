/* Bolt compiled to WebAssembly for the site's playground: the same compile() as the CLI,
 * reading source from linear memory instead of a file. Build with playground/build.sh. */
#include <stdlib.h>
/* Referenced by the CLI's file writers, which the browser build never calls. */
static int mkstemp(char *path) { (void)path; return -1; }
static char *realpath(const char *path, char *resolved) { (void)path; (void)resolved; return 0; }
#define main bolt_cli_main
#include "../bolt.c"
#undef main

static Compiler state;

__attribute__((export_name("bolt_alloc"))) void *bolt_alloc(size_t size) { return malloc(size); }

/* Returns the module's length, or traps through bolt.fail with the diagnostic recorded. */
__attribute__((export_name("bolt_compile"))) int bolt_compile(const char *source, size_t length) {
    Compiler *ctx = &state;
    ctx->path = "playground.ts";
    ctx->capturing = 1;
    ctx->input_bytes.len = 0;
    append(&ctx->input_bytes, source, length);
    byte(&ctx->input_bytes, 0);
    ctx->input_bytes.len = length;
    compile(ctx);
    return (int)ctx->module.len;
}

__attribute__((export_name("bolt_output"))) const uint8_t *bolt_output(void) { return state.module.data; }
__attribute__((export_name("bolt_functions"))) size_t bolt_functions(void) { return state.count; }
__attribute__((export_name("bolt_error"))) const char *bolt_error(void) { return state.diag_message; }
__attribute__((export_name("bolt_error_line"))) size_t bolt_error_line(void) { return state.diag_line; }
__attribute__((export_name("bolt_error_column"))) size_t bolt_error_column(void) { return state.diag_column; }
