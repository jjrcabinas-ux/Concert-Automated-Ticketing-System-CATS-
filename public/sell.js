// Door sales: running total, quick cash amounts and the change to give.
(() => {
  const form = document.querySelector('[data-sell]');
  if (!form) return;
  const seats = [...form.querySelectorAll('input[data-price]')], btn = form.querySelector('[data-total]'), given = form.querySelector('[data-given]'), change = form.querySelector('[data-change]'), quick = form.querySelector('[data-quick]');
  const peso = (c) => '₱' + (c / 100).toLocaleString('en-PH', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 });
  const method = () => form.elements.method.value;
  const totals = () => seats.reduce((t, s) => { const n = Math.max(0, parseInt(s.value, 10) || 0); return { qty: t.qty + n, amt: t.amt + n * s.dataset.price }; }, { qty: 0, amt: 0 });
  const cents = (v) => Math.round((parseFloat(String(v).replace(/[₱,\s]/g, '')) || 0) * 100);

  function draw() {
    const { qty, amt } = totals(), how = method(), n = `${qty} ${qty === 1 ? 'ticket' : 'tickets'}`;
    seats.forEach((s) => s.closest('.tier').classList.toggle('picked', +s.value > 0));
    form.querySelectorAll('[data-for]').forEach((p) => { p.hidden = p.dataset.for !== how; });
    btn.disabled = !qty;
    btn.textContent = !qty ? 'Choose tickets first' : how === 'comp' ? `Give ${n} free` : amt ? `Sell ${n} for ${peso(amt)}` : `Give ${n}`;

    const amounts = qty && amt ? [...new Set([amt, ...[10000, 50000, 100000].map((b) => Math.ceil(amt / b) * b)])].slice(0, 4) : [];
    quick.replaceChildren(...amounts.map((a, i) => Object.assign(document.createElement('button'), { type: 'button', className: 'btn small ghost', textContent: i ? peso(a) : 'Exact', onclick: () => { given.value = a / 100; draw(); } })));
    const g = cents(given.value), diff = g - amt;
    change.textContent = !g || !qty ? '' : diff > 0 ? `Change: ${peso(diff)}` : diff < 0 ? `${peso(-diff)} short` : 'No change';
    change.classList.toggle('short', !!g && diff < 0);
  }
  form.addEventListener('input', draw);
  form.addEventListener('change', draw);
  form.addEventListener('submit', (e) => {
    const g = cents(given.value);
    if (method() === 'cash' && g && g < totals().amt) { e.preventDefault(); form.querySelector('.err').textContent = 'The cash is less than the total. Check the amount.'; given.focus(); }
  }, true);
  draw();
})();
