/* The browser build has no Wasm exception handling. A compile error calls the host's
 * bolt.fail, which throws a JavaScript exception that unwinds the module; the page then
 * reads the diagnostic and discards the instance. Nothing in a browser compile needs to
 * resume after the jump, so setjmp only ever returns 0. */
#pragma once
typedef int jmp_buf[1];
__attribute__((import_module("bolt"), import_name("fail"))) _Noreturn void bolt_throw(void);
#define setjmp(buf) 0
#define longjmp(buf, value) bolt_throw()
