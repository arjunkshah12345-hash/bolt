import { loadBolt } from './compiler.js';
import { examples } from './examples.js';

document.documentElement.classList.add('js');
const $ = id => document.getElementById(id);

/* Playground: the real compiler, rerun on every edit. User code runs in a worker so a
   loop that never ends can be stopped. */
const source = $('source'), status = $('status'), hex = $('hex'), fnSelect = $('fn');
const argsBox = $('args'), result = $('result'), exampleSelect = $('example');
let compile = null, latest = null, timer = 0;

examples.forEach((e, i) => exampleSelect.add(new Option(e.name, i)));
exampleSelect.addEventListener('change', () => { load(examples[exampleSelect.value]); });

function load(example) {
  source.value = example.source;
  rebuild(example);
}

const SECTION = { 1: 's-1', 3: 's-3', 7: 's-7', 10: 's-10' };
function sections(bytes) {
  // Wasm: 8-byte header, then (id, LEB128 size, payload) per section.
  const spans = [['s-h', 0, 8]];
  let at = 8;
  while (at < bytes.length) {
    const start = at, id = bytes[at++];
    let size = 0, shift = 0, b;
    do { b = bytes[at++]; size |= (b & 127) << shift; shift += 7; } while (b & 128);
    at += size;
    spans.push([SECTION[id] || 's-x', start, at]);
  }
  return spans;
}

function showBytes(bytes) {
  const h = b => (b < 16 ? '0' : '') + b.toString(16); // hex byte
  hex.innerHTML = '<code>' + sections(bytes).map(([cls, from, to]) =>
    `<span class="${cls}">${Array.from(bytes.subarray(from, to), h).join(' ')}</span>`).join(' ') + '</code>';
}

function rebuild(preset) {
  if (!compile) return;
  const out = compile(source.value);
  if (!out.ok) {
    status.textContent = `Line ${out.line}, column ${out.column}: ${out.message}`;
    status.classList.add('err');
    latest = null;
    return;
  }
  status.classList.remove('err');
  // Browsers round performance.now() to 0.1 ms or coarser outside cross-origin isolation.
  const ms = out.ms < 0.1 ? 'under 0.1 ms' : `${out.ms.toFixed(1)} ms`;
  status.textContent = `${out.bytes.length} bytes, ${out.functions} function${out.functions === 1 ? '' : 's'}, compiled in ${ms}`;
  showBytes(out.bytes);
  const module = new WebAssembly.Module(out.bytes);
  const instance = new WebAssembly.Instance(module, {});
  const exported = WebAssembly.Module.exports(module).filter(e => e.kind === 'function')
    .map(e => ({ name: e.name, arity: instance.exports[e.name].length }));
  const previous = fnSelect.value;
  latest = { bytes: out.bytes, exported };
  fnSelect.replaceChildren(...exported.map(e => new Option(`${e.name}(${e.arity ? '…' : ''})`, e.name)));
  const wanted = preset?.call || (exported.some(e => e.name === previous) ? previous : exported[0]?.name);
  if (wanted) fnSelect.value = wanted;
  drawArgs(preset?.args);
  if (preset) result.textContent = '';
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

source.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(rebuild, 60); });
source.addEventListener('keydown', e => {
  if (e.key !== 'Tab' || e.shiftKey) return;
  e.preventDefault();
  source.setRangeText('    ', source.selectionStart, source.selectionEnd, 'end');
  rebuild();
});

const WORKER = URL.createObjectURL(new Blob([`onmessage = async ({data}) => {
  try {
    const {instance} = await WebAssembly.instantiate(data.bytes, {});
    const t = performance.now();
    const value = instance.exports[data.name](...data.args);
    postMessage({value, ms: performance.now() - t});
  } catch (error) { postMessage({error: String(error.message || error)}); }
};`], { type: 'text/javascript' }));

$('run').addEventListener('submit', e => {
  e.preventDefault();
  if (!latest) return;
  const name = fnSelect.value;
  const args = [...argsBox.querySelectorAll('input')].map(i => i.value | 0);
  const worker = new Worker(WORKER);
  const stop = setTimeout(() => { worker.terminate(); result.textContent = `${name} was still running after 3 s, so it was stopped.`; }, 3000);
  result.textContent = 'Running…';
  worker.onmessage = ({ data }) => {
    clearTimeout(stop); worker.terminate();
    result.textContent = data.error ? `Trap: ${data.error}` : `${name}(${args.join(', ')}) returns ${data.value} in ${data.ms < 0.1 ? 'under 0.1' : data.ms.toFixed(1)} ms`;
  };
  worker.postMessage({ bytes: latest.bytes, name, args });
});

fetch('bolt.wasm').then(r => r.arrayBuffer()).then(loadBolt).then(c => {
  compile = c;
  for (let i = 0; i < 3; i++) c(examples[0].source); // warm the engine so the first timing is not a cold start
  rebuild(examples[0]);
}).catch(() => {
  status.textContent = 'The compiler could not load here. Clone the repository and run sh build.sh.';
  status.classList.add('err');
});

/* Scale: compile time from the measured rate of 0.98 ms per 10,000 functions. */
const count = $('count'), countOut = $('count-out'), figure = $('figure');
const functionsAt = v => Math.round(10 ** (2 + v * 0.04) / 10) * 10 || 100; // 100 to 1,000,000, log scale
function scale() {
  const n = functionsAt(+count.value);
  countOut.textContent = n.toLocaleString('en-US');
  const ms = n * 0.098 / 1000;
  figure.textContent = ms < 0.1 ? ms.toFixed(3) : ms < 10 ? ms.toFixed(2) : ms.toFixed(1);
}
count.addEventListener('input', scale);
scale();

/* Benchmarks: crypto-bench.mjs, 21 rounds, Apple M4, medians in microseconds. */
const KERNELS = {
  sha256: { title: 'SHA-256, 16 KB × 4', bolt: 649, rust: 668, v8: 1184, fact: 'Message schedule indexed by a loop counter. Guard pages catch out-of-bounds accesses, so no access pays for a bounds compare.' },
  sha1: { title: 'SHA-1, 16 KB × 4', bolt: 490, rust: 605, v8: 539, fact: 'Long add chains are reassociated so the value that arrives last is added last.' },
  md5: { title: 'MD5, 16 KB × 4', bolt: 309, rust: 430, v8: 349, fact: 'Variable rotates lower to one ror; each round is a handful of instructions.' },
  blake2s: { title: 'BLAKE2s, 16 KB × 4', bolt: 398, rust: 330, v8: 1675, fact: 'Its state lives in linear memory; the JIT keeps 13 of the 16 words in registers across the loop.' },
  chacha20: { title: 'ChaCha20, 16 KB × 4', bolt: 381, rust: 284, v8: 1404, fact: 'The widest gap left: the byte-at-a-time xor loop costs 12 instructions per byte.' },
};
const bench = document.querySelector('.bench');
const buttons = document.querySelectorAll('.k-list button');
function pick(key) {
  const k = KERNELS[key];
  const max = Math.max(k.bolt, k.rust, k.v8);
  buttons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.k === key)));
  $('card-title').textContent = k.title;
  const rows = [['Bolt JIT', k.bolt, true], ['rustc -O', k.rust], ['V8 Wasm', k.v8]];
  $('bars').innerHTML = rows.map(([name, v, us]) => `<div class="b-row${us ? ' us' : ''}"><span class="b-name">${name}</span><span class="b-track"><span class="b-fill" style="--w:${(v / max * 100).toFixed(1)}%"></span></span><span class="b-val">${v.toLocaleString('en-US')} µs</span></div>`).join('');
  const r = k.bolt / k.rust;
  $('card-note').textContent = r < 1 ? `${r.toFixed(2)}× the time of rustc -O: Bolt is ahead.` : `${r.toFixed(2)}× the time of rustc -O: Bolt is behind.`;
  $('k-fact').textContent = k.fact;
  bench.classList.add('swap');
  setTimeout(() => bench.classList.remove('swap'), 450);
}
buttons.forEach(b => b.addEventListener('click', () => pick(b.dataset.k)));
pick('sha1');

/* Entrances: each section's parts rise in turn, once. The band opens like a shutter. */
const groups = [
  ['.play-head', 'h2, p'], ['.play', '.ide'], ['.scale', 'h2, .slider, .figure, .working'],
  ['.kernels', 'h2, li'], ['.bench', '.card, .k-fact'], ['.how-head', 'h2, p'], ['.how-body', '.diag, .phases > div'],
  ['.tools-head', 'h2, p'], ['.tiles', '.t'], ['.cta', '.flank, .act > *'], ['.foot', '.foot-mark, .foot-cols ul'],
];
const watch = new IntersectionObserver(entries => entries.forEach(entry => {
  if (!entry.isIntersecting) return;
  entry.target.querySelectorAll('.rise').forEach(el => el.classList.add('in'));
  if (entry.target.classList.contains('band')) { entry.target.classList.remove('shut'); setTimeout(() => entry.target.classList.add('open'), 1100); }
  watch.unobserve(entry.target);
}), { threshold: 0, rootMargin: '0px 0px -10% 0px' });
groups.forEach(([root, parts]) => document.querySelectorAll(root).forEach(r => {
  r.querySelectorAll(parts).forEach((el, i) => { el.classList.add('rise'); el.style.setProperty('--d', `${Math.min(i, 6) * 75}ms`); });
  watch.observe(r);
}));
const band = document.querySelector('.band');
band.classList.add('shut');
watch.observe(band);
