// Entrances: the parts of each section rise in turn, once.
document.documentElement.classList.add('js');
const watch = new IntersectionObserver(entries => entries.forEach(entry => {
  if (!entry.isIntersecting) return;
  entry.target.querySelectorAll('.rise').forEach(el => el.classList.add('in'));
  watch.unobserve(entry.target);
}), { threshold: 0, rootMargin: '0px 0px -10% 0px' });
document.querySelectorAll('.b-sec').forEach(section => {
  section.querySelectorAll('h2, .b-intro, .b-text > p, .build, .lock, .rules > li, .sw, .specimens > div, .uses > li, .strip > figure, .voice > li, .donts > li, .files li')
    .forEach((el, i) => { el.classList.add('rise'); el.style.setProperty('--d', `${Math.min(i, 6) * 70}ms`); });
  watch.observe(section);
});
