/* Edge-coverage runtime for the Bolt fuzzer (clang -fsanitize-coverage=trace-pc-guard).
   Each instrumented edge gets a guard id; the first hit sets a byte in a shared
   map file named by BOLT_FUZZ_COV, then disarms the guard. Built without
   instrumentation so the runtime does not trace itself. */
#include <stdint.h>
#include <stdlib.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/mman.h>

#define BOLT_COV_MAP (1u << 16)
static uint8_t *cov_map;
static uint32_t cov_total;

void __sanitizer_cov_trace_pc_guard_init(uint32_t *start, uint32_t *stop) {
    if (start == stop || *start) return;
    for (uint32_t *guard = start; guard < stop; guard++) *guard = ++cov_total;
    if (cov_map) return;
    const char *path = getenv("BOLT_FUZZ_COV");
    if (!path) return;
    int fd = open(path, O_RDWR);
    if (fd < 0) return;
    void *mapped = mmap(NULL, BOLT_COV_MAP, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (mapped != MAP_FAILED) cov_map = mapped;
}

void __sanitizer_cov_trace_pc_guard(uint32_t *guard) {
    uint32_t id = *guard;
    if (!id) return;
    if (cov_map) cov_map[id & (BOLT_COV_MAP - 1)] = 1;
    *guard = 0;
}
