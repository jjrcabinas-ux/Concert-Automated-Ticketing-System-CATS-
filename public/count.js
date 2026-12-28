// Cash count: adds up the bills and coins and shows at once whether the box is right.
(() => {
  const form = document.querySelector('[data-count]');
  if (!form) return;
  const due = +form.dataset.due, pieces = [...form.querySelectorAll('[data-piece]')], total = form.querySelector('[data-counted]'), why = form.querySelector('[data-why]');
  const peso = (c) => '₱' + (Math.abs(c) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function draw() {
    let sum = 0, any = false;
    for (const p of pieces) {
      const n = Math.max(0, parseInt(p.value, 10) || 0), v = n * p.dataset.piece;
      sum += v; any ||= p.value !== '';
      form.querySelector(`[data-out="${p.dataset.piece}"]`).textContent = n ? peso(v) : '';
    }
    const d = sum - due;
    total.innerHTML = '';
    total.append('Counted: ', Object.assign(document.createElement('b'), { textContent: peso(sum) }));
    if (any) total.append(Object.assign(document.createElement('span'), { className: d ? 'diff' : 'exact', textContent: d ? `${peso(d)} ${d > 0 ? 'over' : 'short'}` : 'Exactly right' }));
    why.hidden = !any || !d;
  }
  form.addEventListener('input', draw);
  form.addEventListener('problem', () => { why.hidden = false; });
  draw();
})();
