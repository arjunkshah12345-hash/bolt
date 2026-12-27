// Highlighting for Bolt's TypeScript dialect. One regex pass; returns HTML.
const KEYWORDS = new Set(['export', 'function', 'let', 'const', 'while', 'if', 'else', 'return', 'type', 'number']);
const BUILTINS = new Set(['load8', 'load32', 'store8', 'store32']);
const TOKEN = /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|(\b\d+\b)|([A-Za-z_$][\w$]*)(\s*\()?|([^\sA-Za-z_$\d\/]+|\/)/g;
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

export function highlight(source) {
    let html = '', last = 0;
    for (const m of source.matchAll(TOKEN)) {
        html += esc(source.slice(last, m.index));
        last = m.index + m[0].length;
        const [whole, comment, number, word, call, punct] = m;
        if (comment) html += `<span class="tc">${esc(comment)}</span>`;
        else if (number) html += `<span class="tn">${number}</span>`;
        else if (word) {
            const cls = KEYWORDS.has(word) ? 'tk' : word === 'i32' ? 'tt' : BUILTINS.has(word) ? 'tb' : call ? 'tf' : 'ti';
            html += `<span class="${cls}">${esc(word)}</span>${call ? esc(call) : ''}`;
        } else html += `<span class="tp">${esc(punct ?? whole)}</span>`;
    }
    return html + esc(source.slice(last)) + '\n';
}
