import { loadBolt } from './compiler.js';
import { examples } from './examples.js';
import { highlight } from './highlight.js';
import { disassemble } from './wat.js';

const $ = id => document.getElementById(id);
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const fmtMs = ms => ms < 0.1 ? 'under 0.1 ms' : `${ms.toFixed(1)} ms`; // browsers round performance.now() to 0.1 ms

/* ---------- Playground ---------- */
const source = $('source'), hl = $('hl'), gutter = $('gutter'), wat = $('wat'), hex = $('hex');
const fnSelect = $('fn'), argsBox = $('args'), consoleEl = $('console');
const stState = $('st-state'), stText = $('st-text'), stMeta = $('st-meta');
let compile = null, latest = null, timer = 0, current = 0;

const tabs = $('tabs');
examples.forEach((e, i) => {
  const b = document.createElement('button');
  b.className = 'tab'; b.type = 'button'; b.role = 'tab'; b.textContent = e.file;
  b.setAttribute('aria-selected', String(i === 0));
  b.addEventListener('click', () => open(i));
  tabs.append(b);
});

function open(i) {
  current = i;
  [...tabs.children].forEach((b, j) => b.setAttribute('aria-selected', String(j === i)));
  source.value = examples[i].source;
  source.scrollTop = 0;
  paint();
  rebuild(examples[i]);
}

function paint(errLine = 0) {
  hl.innerHTML = highlight(source.value);
  const lines = source.value.split('\n').length;
  gutter.innerHTML = Array.from({ length: lines }, (_, i) => i + 1 === errLine ? `<span class="err">${i + 1}</span>` : i + 1).join('\n');
  sync();
}
function sync() { hl.scrollTop = source.scrollTop; hl.scrollLeft = source.scrollLeft; gutter.scrollTop = source.scrollTop; }
source.addEventListener('scroll', sync);

const SECTION = { 1: ['s-1', 'types'], 3: ['s-3', 'functions'], 5: ['s-5', 'memory'], 7: ['s-7', 'exports'], 10: ['s-10', 'code'] };
function showBytes(bytes) {
  const spans = [['s-h', 0, 8]];
  let at = 8;
  while (at < bytes.length) {
    const start = at, id = bytes[at++];
    let size = 0, shift = 0, b;
    do { b = bytes[at++]; size |= (b & 127) << shift; shift += 7; } while (b & 128);
    at += size;
    spans.push([SECTION[id]?.[0] || 's-x', start, at]);
  }
  const h = b => (b < 16 ? '0' : '') + b.toString(16);
  const key = `<span class="hex-key"><b class="s-h">header</b>${Object.values(SECTION).filter(([c]) => spans.some(s => s[0] === c)).map(([c, n]) => `<b class="${c}">${n}</b>`).join('')}</span>`;
  hex.innerHTML = key + spans.map(([cls, a, z]) => `<span class="${cls}">${Array.from(bytes.subarray(a, z), h).join(' ')}</span>`).join(' ');
}

function status(ok, text, meta = '') {
  stState.classList.toggle('bad', !ok);
  stState.classList.remove('loading');
  stText.textContent = text;
  stMeta.textContent = meta;
}

function rebuild(preset) {
  if (!compile) return;
  const out = compile(source.value);
  if (!out.ok) {
    paint(out.line);
    status(false, `${examples[current]?.file ?? 'source'}:${out.line}:${out.column}  ${out.message}`);
    latest = null;
    return;
  }
  paint();
  status(true, `Compiled in ${fmtMs(out.ms)}`, `${out.bytes.length} bytes · ${out.functions} function${out.functions === 1 ? '' : 's'} · wasm32`);
  wat.innerHTML = disassemble(out.bytes);
  showBytes(out.bytes);
  const module = new WebAssembly.Module(out.bytes);
  const instance = new WebAssembly.Instance(module, {});
  const exported = WebAssembly.Module.exports(module).filter(e => e.kind === 'function')
    .map(e => ({ name: e.name, arity: instance.exports[e.name].length }));
  const previous = fnSelect.value;
  latest = { bytes: out.bytes, exported };
  fnSelect.replaceChildren(...exported.map(e => new Option(e.name, e.name)));
  const wanted = preset?.call || (exported.some(e => e.name === previous) ? previous : exported[0]?.name);
  if (wanted) fnSelect.value = wanted;
  drawArgs(preset?.args);
}

function drawArgs(values) {
  const fn = latest?.exported.find(e => e.name === fnSelect.value);
  const old = [...argsBox.querySelectorAll('input')].map(i => i.value);
  argsBox.replaceChildren(...Array.from({ length: fn ? fn.arity : 0 }, (_, i) => {
    const input = document.createElement('input');
    input.type = 'number'; input.inputMode = 'numeric'; input.step = '1';
    input.setAttribute('aria-label', `Argument ${i + 1}`);
    input.value = values?.[i] ?? old[i] ?? 0;
    return input;
  }));
}
fnSelect.addEventListener('change', () => drawArgs());

source.addEventListener('input', () => { paint(); clearTimeout(timer); timer = setTimeout(rebuild, 40); });
source.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); $('run').requestSubmit(); return; }
  if (e.key !== 'Tab' || e.shiftKey) return;
  e.preventDefault();
  source.setRangeText('    ', source.selectionStart, source.selectionEnd, 'end');
  paint(); rebuild();
});

document.querySelectorAll('.out-tabs button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.out-tabs button').forEach(x => x.setAttribute('aria-selected', String(x === b)));
  wat.hidden = b.dataset.view !== 'wat';
  hex.hidden = b.dataset.view !== 'hex';
}));

const WORKER = URL.createObjectURL(new Blob([`onmessage = async ({data}) => {
  try {
    const {instance} = await WebAssembly.instantiate(data.bytes, {});
    const t = performance.now();
    const value = instance.exports[data.name](...data.args);
    postMessage({value, ms: performance.now() - t});
  } catch (error) { postMessage({error: String(error.message || error)}); }
};`], { type: 'text/javascript' }));

function log(html) {
  consoleEl.querySelector('.hint')?.remove();
  const p = document.createElement('p');
  p.innerHTML = html;
  consoleEl.append(p);
  while (consoleEl.children.length > 30) consoleEl.firstChild.remove();
  consoleEl.scrollTop = consoleEl.scrollHeight;
}

$('run').addEventListener('submit', e => {
  e.preventDefault();
  if (!latest) return;
  const name = fnSelect.value;
  const args = [...argsBox.querySelectorAll('input')].map(i => i.value | 0);
  const call = `${esc(name)}(${args.join(', ')})`;
  const worker = new Worker(WORKER);
  const stop = setTimeout(() => { worker.terminate(); log(`<span class="bad">${call} still running after 3 s, stopped</span>`); }, 3000);
  worker.onmessage = ({ data }) => {
    clearTimeout(stop); worker.terminate();
    log(data.error ? `${call} <span class="bad">trap: ${esc(data.error)}</span>` : `${call} → <span class="val">${data.value}</span>  <span>${fmtMs(data.ms)}</span>`);
  };
  worker.postMessage({ bytes: latest.bytes, name, args });
});

/* ---------- Benchmarks ---------- */
const KERNELS = [ // crypto-bench.mjs, 21 rounds, Apple M4, medians in µs
  ['SHA-256', 649, 668, 1184], ['SHA-1', 490, 605, 539], ['MD5', 309, 430, 349], ['BLAKE2s', 398, 330, 1675], ['ChaCha20', 381, 284, 1404],
];
const MAX = 1700;
$('bench-rows').innerHTML = KERNELS.map(([name, bolt, rust, v8]) => {
  const r = bolt / rust;
  const bar = (cls, v, us) => `<div class="b-bar${us ? ' us' : ''}"><span class="b-track"><span class="b-fill ${cls}" style="--w:${(v / MAX * 100).toFixed(1)}%"></span></span><span class="b-val">${v.toLocaleString('en-US')} µs</span></div>`;
  return `<div class="b-group"><span class="b-name">${name}</span><div class="b-bars">${bar('k-bolt', bolt, true)}${bar('k-rust', rust)}${bar('k-v8', v8)}</div><span class="b-ratio ${r < 1 ? 'ahead' : 'behind'}">${r.toFixed(2)}× rustc</span></div>`;
}).join('');

/* ---------- Terminal: real output from the CLI ---------- */
const P = '<span class="p">❯</span> ';
const SESSIONS = {
  run: ['zsh · bolt --run', [
    `${P}<span class="o">./bolt --run example.ts gcd 270 192</span>`, '6',
    `${P}<span class="o">./bolt --run example.ts fibonacci 30</span>`, '832040',
    `${P}<span class="o">./bolt --bench-run example.ts fibonacci 25</span>`,
    '<span class="d">{"result":75025,"code_bytes":244,"jit_functions":1,\n "jit_ns":75000,"median_ns":362000.000}</span>']],
  project: ['zsh · corpus/crypto', [
    `${P}<span class="o">bolt --project -j 6 --memory crypto.wasm *.ts</span>`,
    '<span class="d">{"ok":true,"files":6,"jobs":6,"reused_files":0,\n "relinked_files":6,"functions":21,\n "read_parse_ns":1079000,"link_ns":13000,\n "total_ns":2146000}</span>',
    `${P}<span class="o">wc -c crypto.wasm</span>`, '    7891 crypto.wasm']],
  fmt: ['zsh · bolt --fmt', [
    `${P}<span class="o">cat mix.ts</span>`, 'export function f(a:i32):i32{return a+1;}',
    `${P}<span class="o">bolt --fmt --check mix.ts</span>`, 'mix.ts', '<span class="r">exit 1</span>',
    `${P}<span class="o">bolt --fmt mix.ts && cat mix.ts</span>`, 'export function f(a: i32): i32 {\n    return a + 1;\n}']],
  lsp: ['bolt --lsp · JSON-RPC', [
    '<span class="d">→ textDocument/hover  mix.ts 4:37</span>',
    '<span class="g">← export function mix(state: i32, round: i32): i32</span>',
    '<span class="d">→ textDocument/didOpen  mix.ts</span>',
    '<span class="r">← publishDiagnostics  4:48  unknown function</span>',
    '<span class="d">capabilities: hover · definition · documentSymbol\n              formatting · diagnostics on open and change</span>']],
};
let typing = 0;
function play(key) {
  const [title, lines] = SESSIONS[key];
  $('term-title').textContent = title;
  const term = $('term');
  clearTimeout(typing);
  if (reduced) { term.innerHTML = lines.join('\n') + '\n' + P + '<span class="caret"></span>'; return; }
  term.innerHTML = '';
  let i = 0;
  const step = () => {
    if (i >= lines.length) { term.insertAdjacentHTML('beforeend', P + '<span class="caret"></span>'); return; }
    term.insertAdjacentHTML('beforeend', lines[i] + '\n');
    typing = setTimeout(step, lines[i++].startsWith(P) ? 380 : 140);
  };
  step();
}
document.querySelectorAll('#tool-list button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('#tool-list button').forEach(x => x.setAttribute('aria-selected', String(x === b)));
  play(b.dataset.tool);
}));

/* ---------- Live differential fuzzing: Bolt's output on V8 vs a JavaScript reference ---------- */
const OPS = [['+', (x, y) => (x + y) | 0], ['-', (x, y) => (x - y) | 0], ['*', Math.imul], ['&', (x, y) => x & y], ['|', (x, y) => x | y],
  ['^', (x, y) => x ^ y], ['<<', (x, y) => x << y], ['>>', (x, y) => x >> y], ['>>>', (x, y) => (x >>> y) | 0]];
const rand = n => Math.floor(Math.random() * n);
function expr(depth) {
  if (depth === 0 || Math.random() < 0.25) {
    const pick = rand(3);
    if (pick === 0) return ['a', (a) => a];
    if (pick === 1) return ['b', (a, b) => b];
    const c = rand(4) ? rand(32) : rand(2147483647);
    return [String(c), () => c];
  }
  const [op, f] = OPS[rand(OPS.length)];
  const [ls, lf] = expr(depth - 1), [rs, rf] = expr(depth - 1);
  return [`(${ls} ${op} ${rs})`, (a, b) => f(lf(a, b), rf(a, b))];
}
const fuzz = $('fuzz');
let checks = 0, fuzzing = 0;
function fuzzOnce() {
  if (!compile) return;
  const [text, ref] = expr(3);
  const out = compile(`export function f(a: i32, b: i32): i32 { return ${text}; }`);
  const a = rand(2) ? rand(1000) : (Math.random() * 4294967296) | 0, b = rand(2) ? rand(40) : (Math.random() * 4294967296) | 0;
  let line;
  if (!out.ok) line = `<span class="r">compile error: ${esc(out.message)}</span>`;
  else {
    const got = new WebAssembly.Instance(new WebAssembly.Module(out.bytes), {}).exports.f(a, b);
    const want = ref(a, b);
    checks++;
    const shown = text.length > 44 ? text.slice(0, 43) + '…' : text;
    line = got === want ? `<span class="d">${String(checks).padStart(5)}</span>  ${esc(shown)}  <span class="g">${got}</span>`
      : `<span class="r">${checks} MISMATCH ${esc(text)} a=${a} b=${b}: wasm ${got}, js ${want}</span>`;
  }
  fuzz.insertAdjacentHTML('beforeend', `<span>${line}</span>`);
  while (fuzz.children.length > 24) fuzz.firstChild.remove();
}
const fuzzWatch = new IntersectionObserver(([e]) => {
  clearInterval(fuzzing);
  if (e.isIntersecting && !reduced) fuzzing = setInterval(fuzzOnce, 260);
  else if (e.isIntersecting) for (let i = 0; i < 14; i++) fuzzOnce();
});

/* ---------- Copy buttons ---------- */
document.querySelectorAll('[data-copy]').forEach(b => b.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(b.dataset.copy); } catch { return; }
  const label = b.querySelector('.copy-label') || b;
  const was = label.textContent;
  label.textContent = 'Copied';
  setTimeout(() => { label.textContent = was; }, 1400);
}));

/* ---------- Reveals: windows and figures resolve once ---------- */
const reveal = new IntersectionObserver(entries => entries.forEach(e => {
  if (!e.isIntersecting) return;
  e.target.classList.add('in');
  reveal.unobserve(e.target);
}), { rootMargin: '0px 0px -8% 0px' });
document.querySelectorAll('.figs .fig').forEach((f, i) => f.style.setProperty('--d', `${i * 90}ms`));
document.querySelectorAll('.reveal, .bench').forEach(el => reveal.observe(el));

/* ---------- Boot ---------- */
source.value = examples[0].source;
paint();
stState.classList.add('loading');
play('run');
fetch('bolt.wasm').then(r => r.arrayBuffer()).then(loadBolt).then(c => {
  compile = c;
  examples.forEach(e => c(e.source)); // warm the engine first
  const t = performance.now();
  examples.forEach(e => c(e.source));
  const all = performance.now() - t;
  $('page-stat').textContent = `This page compiled its ${examples.length} examples in ${fmtMs(all)}, in your browser.`;
  open(0);
  fuzzWatch.observe(fuzz);
}).catch(() => status(false, 'The compiler could not load here. Clone the repository and run sh build.sh.'));
