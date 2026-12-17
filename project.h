#include <pthread.h>
#include <stdatomic.h>

typedef struct {
    const char *path;
    Snapshot saved, pending;
    off_t size;
    int reused, failed;
    const char *diag_message;
    size_t diag_line, diag_column;
    int diag_errno;
} Unit;

typedef struct {
    Unit *units;
    unsigned size, jobs;
    atomic_uint next;
    atomic_uint scratch_slot;
    Buffer *scratches;
    unsigned *order;
    int memory;
    const char *output;
    struct iovec *parts;
    size_t prefix_bytes;
    int linked;
    unsigned relinked;
    uint64_t index_ns;
} Project;

/* Largest-first claim order; ties keep ascending manifest index. Units stay argv-ordered. */
static void schedule_units(Project *project) {
    for (unsigned index = 0; index < project->size; index++) project->order[index] = index;
    for (unsigned index = 1; index < project->size; index++) {
        unsigned unit = project->order[index];
        off_t size = project->units[unit].size;
        unsigned slot = index;
        while (slot > 0) {
            unsigned previous = project->order[slot - 1];
            off_t previous_size = project->units[previous].size;
            if (previous_size > size || (previous_size == size && previous < unit)) break;
            project->order[slot] = previous;
            slot--;
        }
        project->order[slot] = unit;
    }
}

static void parse_unit(Compiler *ctx, Unit *unit) {
    ctx->path = unit->path;
    ctx->diag_message = NULL;
    ctx->diag_errno = 0;
    /* Stat-pass I/O failure already recorded; keep errno/path for ordered print. */
    if (unit->failed) return;
    unit->diag_message = NULL;
    unit->diag_errno = 0;
    /* Per-worker scratch: full-byte compare to immutable saved text; do not alias unit pending.
     * unit->size is a read capacity hint only; read_input still drains to EOF. */
    unit->failed = read_input(ctx, unit->size);
    if (unit->failed) {
        unit->diag_errno = ctx->diag_errno;
        return;
    }
    unit->reused = unit->saved.text.data && ctx->input_bytes.len == unit->saved.text.len &&
        !memcmp(ctx->input_bytes.data, unit->saved.text.data, ctx->input_bytes.len);
    if (unit->reused) return;
    ctx->bodies = unit->pending.code;
    ctx->records = unit->pending.records;
    ctx->calls = unit->pending.calls;
    if (setjmp(ctx->recovery)) {
        unit->failed = 1;
        unit->diag_message = ctx->diag_message;
        unit->diag_line = ctx->diag_line;
        unit->diag_column = ctx->diag_column;
    } else compile(ctx);
    Buffer recycle = unit->pending.text;
    unit->pending = (Snapshot){ctx->input_bytes, ctx->bodies, ctx->records, ctx->calls};
    ctx->input_bytes = recycle;
    ctx->input_bytes.len = 0;
}

static void *parse_worker(void *argument) {
    Project *project = argument;
    unsigned slot = atomic_fetch_add_explicit(&project->scratch_slot, 1, memory_order_relaxed);
    Compiler worker = {.deferred = 1, .memory = project->memory, .input_bytes = project->scratches[slot]};
    for (;;) {
        unsigned claim = atomic_fetch_add_explicit(&project->next, 1, memory_order_relaxed);
        if (claim >= project->size) break;
        parse_unit(&worker, &project->units[project->order[claim]]);
    }
    project->scratches[slot] = worker.input_bytes;
    free(worker.body.data);
    return NULL;
}

static Snapshot *selected(Unit *unit) {
    return unit->reused ? &unit->saved : &unit->pending;
}

static int same_interface(const Unit *unit) {
    if (unit->saved.records.len != unit->pending.records.len) return 0;
    const Declaration *old = (Declaration *)unit->saved.records.data;
    const Declaration *next = (Declaration *)unit->pending.records.data;
    for (size_t pos = 0; pos < unit->saved.records.len / sizeof(Declaration); pos++) {
        if (old[pos].params != next[pos].params || old[pos].published != next[pos].published ||
            old[pos].hash != next[pos].hash || !same(old[pos].name, next[pos].name)) return 0;
    }
    return 1;
}

static void index_project(Compiler *ctx, Project *project, size_t declarations) {
    reset(ctx);
    if (ctx->capacity < declarations * 2) grow(ctx, declarations);
    unsigned published = 0;
    reserve(&ctx->signatures, declarations);
    reserve(&ctx->exports, declarations * 24);
    for (unsigned index = 0; index < project->size; index++) {
        Unit *unit = &project->units[index];
        Snapshot *part = selected(unit);
        ctx->source = (char *)part->text.data;
        ctx->path = unit->path;
        Declaration *list = (Declaration *)part->records.data;
        size_t length = part->records.len / sizeof(Declaration);
        for (size_t pos = 0; pos < length; pos++) {
            if (pos + 16 < length)
                __builtin_prefetch(ctx->symbols + (list[pos + 16].hash & (ctx->capacity - 1)), 1, 1);
            if (pos + 1 < length && list[pos + 1].published)
                __builtin_prefetch(list[pos + 1].name.start, 0, 3);
            ctx->cursor = list[pos].name.start;
            register_function(ctx, list[pos].name, list[pos].params, list[pos].published, list[pos].hash);
            published += list[pos].published;
        }
    }
    module_prefix_project(ctx, published);
    project->prefix_bytes = ctx->module.len;
}

static int link_project(Compiler *ctx, Project *project) {
    if (setjmp(ctx->recovery)) return 1;
    size_t code_bytes = 0, declarations = 0;
    int stable = project->linked;
    project->linked = 0;
    project->relinked = 0;
    for (unsigned index = 0; index < project->size; index++) {
        Unit *unit = &project->units[index];
        Snapshot *part = selected(unit);
        code_bytes += part->code.len;
        declarations += part->records.len / sizeof(Declaration);
        if (stable && !unit->reused && !same_interface(unit)) stable = 0;
    }
    uint64_t index_start = nanos();
    if (!stable) index_project(ctx, project, declarations);
    project->index_ns = nanos() - index_start;
    /* Export payload stays in ctx->exports; code header follows it in the writev list. */
    reserve(&ctx->module, project->prefix_bytes + 16);
    ctx->module.len = project->prefix_bytes;
    section_header(&ctx->module, 10, ctx->count, code_bytes);
    project->parts[0] = (struct iovec){ctx->module.data, project->prefix_bytes};
    project->parts[1] = (struct iovec){ctx->exports.data, ctx->exports.len};
    project->parts[2] = (struct iovec){ctx->module.data + project->prefix_bytes,
                                       ctx->module.len - project->prefix_bytes};
    size_t ordinal = 0;
    for (unsigned index = 0; index < project->size; index++) {
        Unit *unit = &project->units[index];
        Snapshot *part = selected(unit);
        project->parts[index + 3] = (struct iovec){part->code.data, part->code.len};
        size_t base = ordinal;
        ordinal += part->records.len / sizeof(Declaration);
        if (stable && unit->reused) continue;
        if (stable) {
            Declaration *list = (Declaration *)part->records.data;
            for (size_t pos = 0; pos < part->records.len / sizeof(Declaration); pos++) {
                ctx->functions[base + pos].name = list[pos].name;
            }
        }
        ctx->source = (char *)part->text.data;
        ctx->path = unit->path;
        link_calls(ctx, part->calls, part->code.data);
        project->relinked++;
    }
    return 0;
}

static int project_build(Compiler *ctx, Project *project) {
    uint64_t start = nanos();
    struct stat destination;
    int exists = !stat(project->output, &destination);
    size_t bytes = 0;
    for (unsigned index = 0; index < project->size; index++) {
        Unit *unit = &project->units[index];
        const char *input = unit->path;
        struct stat info;
        unit->failed = 0;
        unit->diag_message = NULL;
        unit->diag_errno = 0;
        unit->reused = 0;
        unit->size = 0;
        if (stat(input, &info)) {
            unit->failed = 1;
            unit->diag_errno = errno;
            continue;
        }
        if (exists && info.st_dev == destination.st_dev && info.st_ino == destination.st_ino) {
            fprintf(stderr, "%s: output must differ from input\n", input); return 1;
        }
        if (!S_ISREG(info.st_mode) || info.st_size < 0 || (size_t)info.st_size > 268435456 - bytes) {
            fprintf(stderr, "%s: expected regular files totaling at most 256 MiB\n", input); return 1;
        }
        unit->size = info.st_size;
        bytes += info.st_size;
    }
    schedule_units(project);
    atomic_store(&project->next, 0);
    atomic_store(&project->scratch_slot, 0);
    pthread_t threads[63];
    unsigned launched = 0;
    while (launched + 1 < project->jobs) {
        int error = pthread_create(&threads[launched], NULL, parse_worker, project);
        if (error) { fprintf(stderr, "worker: %s; using fewer threads\n", strerror(error)); break; }
        launched++;
    }
    parse_worker(project);
    for (unsigned index = 0; index < launched; index++) {
        int error = pthread_join(threads[index], NULL);
        if (error) { fprintf(stderr, "join: %s\n", strerror(error)); exit(1); }
    }
    unsigned reused = 0;
    int failed = 0;
    for (unsigned index = 0; index < project->size; index++) {
        Unit *unit = &project->units[index];
        if (unit->failed) {
            failed = 1;
            if (unit->diag_message)
                fprintf(stderr, "%s:%zu:%zu: %s\n", unit->path, unit->diag_line, unit->diag_column,
                        unit->diag_message);
            else if (unit->diag_errno) {
                errno = unit->diag_errno;
                perror(unit->path);
            }
            continue;
        }
        reused += unit->reused;
    }
    if (failed) return 1;
    uint64_t parsed = nanos();
    if (link_project(ctx, project)) return 1;
    uint64_t linked = nanos();
    if (save_parts(ctx, project->output, project->parts, project->size + 3)) return 1;
    for (unsigned index = 0; index < project->size; index++) {
        Unit *unit = &project->units[index];
        if (!unit->reused) {
            Snapshot spare = unit->saved;
            unit->saved = unit->pending;
            unit->pending = spare;
        }
    }
    project->linked = 1;
    printf("{\"ok\":true,\"files\":%u,\"jobs\":%u,\"reused_files\":%u,\"relinked_files\":%u,\"functions\":%zu,"
           "\"read_parse_ns\":%llu,\"link_ns\":%llu,\"index_ns\":%llu,\"total_ns\":%llu}\n",
           project->size, launched + 1, reused, project->relinked, ctx->count, (unsigned long long)(parsed - start),
           (unsigned long long)(linked - parsed), (unsigned long long)project->index_ns,
           (unsigned long long)(nanos() - start));
    return 0;
}

static int project_main(Compiler *ctx, int argc, char **argv, int watch) {
    long jobs = sysconf(_SC_NPROCESSORS_ONLN);
    if (jobs < 1) jobs = 1;
    if (jobs > 64) jobs = 64;
    while (argc && (!strcmp(argv[0], "-j") || !strcmp(argv[0], "--memory"))) {
        if (!strcmp(argv[0], "--memory")) {
            ctx->memory = 1;
            argc--; argv++;
            continue;
        }
        if (argc < 2) goto usage;
        char *end;
        jobs = strtol(argv[1], &end, 10);
        if (*end || jobs < 1 || jobs > 64) goto usage;
        argc -= 2;
        argv += 2;
    }
    if (argc < 2) goto usage;
    unsigned size = argc - 1;
    Project project = {.size = size, .jobs = jobs < size ? (unsigned)jobs : size,
                       .output = argv[0], .memory = ctx->memory};
    project.units = calloc(size, sizeof(Unit));
    project.parts = calloc(size + 3, sizeof(struct iovec));
    project.scratches = calloc(project.jobs, sizeof(Buffer));
    project.order = calloc(size, sizeof(unsigned));
    if (!project.units || !project.parts || !project.scratches || !project.order) { perror("calloc"); return 1; }
    for (unsigned index = 0; index < size; index++) project.units[index].path = argv[index + 1];
    ctx->watching = 1;
    int status = 0;
    if (!watch) status = project_build(ctx, &project);
    else {
        int ch;
        while ((ch = getchar()) != EOF) {
            if (ch != '\n') continue;
            if (project_build(ctx, &project)) puts("{\"ok\":false}");
            fflush(stdout);
        }
        status = ferror(stdin) ? 1 : 0;
    }
    for (unsigned index = 0; index < project.jobs; index++) free(project.scratches[index].data);
    free(project.scratches);
    free(project.order);
    return status;
usage:
    fprintf(stderr, "usage: bolt --project|--watch-project [-j 1..64] [--memory] output.wasm file.ts ...\n");
    return 2;
}
