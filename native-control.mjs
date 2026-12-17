// Bun (or any JS engine) host control matching native-control.rs timing:
// warm-up outside the timer, batch doubling to ≥100µs / ≤65536, 31 samples, median_ns per call.
// Anti-elision via a live sink the engine cannot prove unused.

let sink = 0;

function blackBox(value) {
    sink ^= value | 0;
    if (sink === 0x7fffffff) sink = 1;
    return value | 0;
}

function mix(value, count) {
    value |= 0;
    count |= 0;
    while (count > 0) {
        value = (value << 4) | (value >>> 28);
        value = (value + 262148) ^ (value >>> 11);
        count = count - 1;
    }
    return value | 0;
}

function branches(count) {
    count |= 0;
    let state = 17;
    while (count > 0) {
        if (state & 1) state = state * 3 + count;
        else state = (state >>> 1) ^ count;
        count = count - 1;
    }
    return state | 0;
}

function step(value) {
    return (value * 31 + (value >>> 7)) | 0;
}

function calls(count) {
    count |= 0;
    let state = 11;
    while (count > 0) {
        state = count ^ step(state);
        count = count - 1;
    }
    return state | 0;
}

function measure(run) {
    const expected = blackBox(run());
    // Extra warm-ups so Bun/JSC compile sits outside the timed window (Bolt JITs before samples).
    for (let warm = 0; warm < 8; warm++) {
        if (blackBox(run()) !== expected) throw new Error('warmup mismatch');
    }
    const samples = new Float64Array(31);
    let batch = 1;
    let index = 0;
    while (index < samples.length) {
        const start = performance.now();
        for (let repeat = 0; repeat < batch; repeat++) {
            if (blackBox(run()) !== expected) throw new Error('inconsistent execution result');
        }
        const elapsedNs = (performance.now() - start) * 1e6;
        if (elapsedNs < 100_000 && batch < 65536) {
            batch *= 2;
            index = 0;
        } else {
            samples[index++] = elapsedNs;
        }
    }
    samples.sort();
    process.stdout.write(JSON.stringify({
        result: expected,
        batch,
        median_ns: samples[15] / batch,
        p95_ns: samples[29] / batch,
        sink,
    }) + '\n');
}

const [, , name, ...raw] = process.argv;
const args = raw.map(Number);
switch (name) {
    case 'mix':
        measure(() => mix(blackBox(args[0]), blackBox(args[1])));
        break;
    case 'branches':
        measure(() => branches(blackBox(args[0])));
        break;
    case 'calls':
        measure(() => calls(blackBox(args[0])));
        break;
    default:
        throw new Error(`unknown workload: ${name}`);
}
