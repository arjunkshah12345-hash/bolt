// Runs site/bolt.wasm: Bolt's own compile(), built for the browser by playground/build.sh.
// Each compile gets a fresh instance, so a compile error (which unwinds the module through
// a thrown exception) never leaves stale state behind. Instantiating takes well under 1 ms.
class CompileError extends Error {}

export async function loadBolt(source) {
    const module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source);
    return function compile(text) {
        let memory;
        const wasi = {
            fd_write(fd, iovs, count, written) {
                const view = new DataView(memory.buffer);
                let total = 0;
                for (let i = 0; i < count; i++) total += view.getUint32(iovs + i * 8 + 4, true);
                view.setUint32(written, total, true);
                return 0;
            },
            fd_close: () => 0, fd_fdstat_get: () => 0, fd_read: () => 0, fd_seek: () => 0,
            proc_exit() { throw new CompileError('exit'); },
        };
        const instance = new WebAssembly.Instance(module, {
            wasi_snapshot_preview1: wasi,
            bolt: { fail() { throw new CompileError('fail'); } },
        });
        const api = instance.exports;
        memory = api.memory;
        api._initialize();
        const bytes = new TextEncoder().encode(text);
        const pointer = api.bolt_alloc(bytes.length + 1);
        new Uint8Array(memory.buffer).set(bytes, pointer);
        const start = performance.now();
        try {
            const length = api.bolt_compile(pointer, bytes.length);
            const ms = performance.now() - start;
            const at = api.bolt_output();
            return { ok: true, bytes: new Uint8Array(memory.buffer.slice(at, at + length)), functions: api.bolt_functions(), ms };
        } catch (error) {
            if (!(error instanceof CompileError)) throw error;
            const heap = new Uint8Array(memory.buffer);
            let message = '';
            const at = api.bolt_error();
            if (at) for (let i = at; heap[i]; i++) message += String.fromCharCode(heap[i]);
            return { ok: false, line: api.bolt_error_line(), column: api.bolt_error_column(), message: message || 'compile failed' };
        }
    };
}
