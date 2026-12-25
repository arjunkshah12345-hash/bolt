// The module below is example.ts compiled by Bolt (the same bytes as example.wasm).
const BYTES = 'AGFzbQEAAAABDAJgAn9/AX9gAX8BfwMDAgABBxMCA2djZAAACWZpYm9uYWNjaQABCkQCJQEBfwJAA0AgAUEAR0UNASAAIAFvIQIgASEAIAIhAQwACwsgAAscACAAQQJIBEAgAA8LIABBAWsQASAAQQJrEAFqCw==';
document.documentElement.classList.add('js');

const bytes = Uint8Array.from(atob(BYTES), c => c.charCodeAt(0));
const ready = WebAssembly.instantiate(bytes).then(r => r.instance.exports);
const form = document.getElementById('runner');
const fn = document.getElementById('fn');
const a1 = document.getElementById('a1');
const a2 = document.getElementById('a2');
const a2l = document.getElementById('a2l');
const out = document.getElementById('result');

// Each export's body in the hex dump, so running one lights up the bytes that ran.
const hex = document.getElementById('hex');
const parts = hex.textContent.trim().split(' ');
const ranges = { gcd: [51, 88], fibonacci: [89, 117] };
hex.innerHTML = parts.map((b, i) => `<span data-i="${i}">${b}</span>`).join(' ');
function light(name) {
  const [from, to] = ranges[name];
  hex.querySelectorAll('span').forEach(s => s.classList.toggle('on', +s.dataset.i >= from && +s.dataset.i <= to));
}

function sync() {
  const two = fn.value === 'gcd';
  a2.hidden = a2l.hidden = !two;
  a1.previousElementSibling.textContent = two ? 'First argument' : 'Index';
  if (!two && (+a1.value > 32 || +a1.value < 0)) a1.value = 20;
  if (two && a1.value === '20') { a1.value = 270; a2.value = 192; }
}
fn.addEventListener('change', sync);

form.addEventListener('submit', async e => {
  e.preventDefault();
  const exports = await ready;
  const x = a1.value | 0, y = a2.value | 0;
  if (fn.value === 'fibonacci' && (x > 32 || x < 0)) { out.textContent = 'Pick an index from 0 to 32'; return; }
  const t = performance.now();
  try {
    const value = fn.value === 'gcd' ? exports.gcd(x, y) : exports.fibonacci(x);
    const ms = performance.now() - t;
    out.textContent = `${fn.value}(${fn.value === 'gcd' ? `${x}, ${y}` : x}) returns ${value}` + (ms >= 0.1 ? ` in ${ms.toFixed(1)} ms` : '');
  } catch (err) {
    out.textContent = `${fn.value} trapped: ${err.message}`;
  }
  light(fn.value);
});

// Board: selecting a row opens its note.
const rows = [...document.querySelectorAll('.board .row')];
rows.forEach(row => row.addEventListener('click', () => {
  rows.forEach(r => {
    const open = r === row;
    r.classList.toggle('open', open);
    r.setAttribute('aria-expanded', String(open));
    let d = r.querySelector('.r-detail');
    if (open && !d) {
      d = document.createElement('span');
      d.className = 'r-detail';
      d.textContent = r.dataset.detail;
      r.appendChild(d);
    }
  });
}));

// Entrances: parts of each section rise in turn as it arrives.
const groups = [
  ['.stats', '.sec-h, .m-photo, .m-fig'],
  ['.run', '.run-text, .run-code, .run-bytes'],
  ['.board-wrap', '.row'],
  ['.pipeline', '.pipe-h, .seg, .clauses p'],
  ['.tools', '.sec-h, .cell'],
  ['.cta', '.flank, .act'],
  ['.foot', '.blk, .foot-links, .credits'],
];
if ('IntersectionObserver' in window && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const io = new IntersectionObserver(entries => entries.forEach(entry => {
    if (!entry.isIntersecting) return;
    entry.target.querySelectorAll('.rise').forEach((el, i) => {
      el.style.transitionDelay = `${Math.min(i, 8) * 75}ms`;
      el.classList.add('in');
    });
    io.unobserve(entry.target);
  }), { threshold: 0.12 });
  groups.forEach(([section, parts]) => {
    const root = document.querySelector(section);
    if (!root) return;
    root.querySelectorAll(parts).forEach(el => el.classList.add('rise'));
    io.observe(root);
  });
}
