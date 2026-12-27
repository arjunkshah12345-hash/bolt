// A small WebAssembly text printer for the modules Bolt writes: i32 code, structured
// control flow, calls and the four memory built-ins. Returns HTML with token classes.
const OPS = {
    0x00: 'unreachable', 0x01: 'nop', 0x02: 'block', 0x03: 'loop', 0x04: 'if', 0x05: 'else', 0x0b: 'end',
    0x0c: 'br', 0x0d: 'br_if', 0x0f: 'return', 0x10: 'call', 0x1a: 'drop', 0x1b: 'select',
    0x20: 'local.get', 0x21: 'local.set', 0x22: 'local.tee',
    0x28: 'i32.load', 0x2d: 'i32.load8_u', 0x36: 'i32.store', 0x3a: 'i32.store8', 0x41: 'i32.const',
    0x45: 'i32.eqz', 0x46: 'i32.eq', 0x47: 'i32.ne', 0x48: 'i32.lt_s', 0x49: 'i32.lt_u', 0x4a: 'i32.gt_s',
    0x4b: 'i32.gt_u', 0x4c: 'i32.le_s', 0x4d: 'i32.le_u', 0x4e: 'i32.ge_s', 0x4f: 'i32.ge_u',
    0x67: 'i32.clz', 0x68: 'i32.ctz', 0x69: 'i32.popcnt', 0x6a: 'i32.add', 0x6b: 'i32.sub', 0x6c: 'i32.mul',
    0x6d: 'i32.div_s', 0x6e: 'i32.div_u', 0x6f: 'i32.rem_s', 0x70: 'i32.rem_u', 0x71: 'i32.and', 0x72: 'i32.or',
    0x73: 'i32.xor', 0x74: 'i32.shl', 0x75: 'i32.shr_s', 0x76: 'i32.shr_u', 0x77: 'i32.rotl', 0x78: 'i32.rotr',
};
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const t = (cls, text) => `<span class="${cls}">${esc(String(text))}</span>`;

export function disassemble(bytes) {
    let at = 8;
    const u = () => { let r = 0, s = 0, b; do { b = bytes[at++]; r |= (b & 127) << s; s += 7; } while (b & 128); return r >>> 0; };
    const sl = () => { let r = 0, s = 0, b; do { b = bytes[at++]; r |= (b & 127) << s; s += 7; } while (b & 128); if (s < 32 && (b & 64)) r |= -1 << s; return r | 0; };
    const name = () => { const n = u(); const s = new TextDecoder().decode(bytes.subarray(at, at + n)); at += n; return s; };
    const types = [], funcs = [], names = {}, bodies = [];
    let memory = false;
    while (at < bytes.length) {
        const id = bytes[at++], size = u(), end = at + size;
        if (id === 1) { for (let n = u(); n--;) { at++; const p = u(); at += p; const r = u(); at += r; types.push([p, r]); } }
        else if (id === 3) { for (let n = u(); n--;) funcs.push(u()); }
        else if (id === 5) memory = true;
        else if (id === 7) { for (let n = u(); n--;) { const nm = name(); const kind = bytes[at++]; const i = u(); if (kind === 0) names[i] = nm; } }
        else if (id === 10) { for (let n = u(); n--;) { const len = u(); bodies.push([at, at + len]); at += len; } }
        at = end;
    }
    const fname = i => '$' + (names[i] ?? `f${i}`);
    const out = [t('p', '(') + t('k', 'module')];
    if (memory) out.push(`  ${t('p', '(')}${t('k', 'memory')} ${t('n', 1)}${t('p', ')')}`);
    bodies.forEach(([start, stop], fi) => {
        at = start;
        const [params, results] = types[funcs[fi]];
        let locals = 0;
        for (let n = u(); n--;) { locals += u(); at++; }
        let head = `  ${t('p', '(')}${t('k', 'func')} ${t('f', fname(fi))}`;
        if (names[fi] !== undefined) head += ` ${t('p', '(')}${t('k', 'export')} ${t('s', `"${names[fi]}"`)}${t('p', ')')}`;
        for (let p = 0; p < params; p++) head += ` ${t('p', '(')}${t('k', 'param')} ${t('ty', 'i32')}${t('p', ')')}`;
        if (results) head += ` ${t('p', '(')}${t('k', 'result')} ${t('ty', 'i32')}${t('p', ')')}`;
        out.push(head);
        if (locals) out.push(`    ${t('p', '(')}${t('k', 'local')}${` ${t('ty', 'i32')}`.repeat(locals)}${t('p', ')')}`);
        let depth = 2;
        while (at < stop) {
            const op = bytes[at++];
            if (op === 0x0b && at === stop) break;
            if (op === 0x0b || op === 0x05) depth--;
            let line = t(op <= 0x11 ? 'c' : 'o', OPS[op] ?? `0x${op.toString(16)}`);
            if (op === 0x02 || op === 0x03 || op === 0x04) { const bt = bytes[at++]; if (bt === 0x7f) line += ` ${t('p', '(')}${t('k', 'result')} ${t('ty', 'i32')}${t('p', ')')}`; }
            else if (op === 0x0c || op === 0x0d || (op >= 0x20 && op <= 0x22)) line += ' ' + t('n', u());
            else if (op === 0x10) line += ' ' + t('f', fname(u()));
            else if (op === 0x41) line += ' ' + t('n', sl());
            else if (op >= 0x28 && op <= 0x3e) { u(); const off = u(); if (off) line += ' ' + t('k', `offset=${off}`); }
            out.push('  '.repeat(depth) + line);
            if (op === 0x02 || op === 0x03 || op === 0x04 || op === 0x05) depth++;
        }
        out[out.length - 1] += t('p', ')');
    });
    out[out.length - 1] += t('p', ')');
    return out.join('\n');
}
