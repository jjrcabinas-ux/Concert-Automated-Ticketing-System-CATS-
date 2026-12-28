// Charts, drawn as plain HTML so they print and work without JavaScript. Hover or focus shows the exact figures (public/app.js).
const { html, peso, pesoShort, num, plural, fmtShortDay, fmtDay } = require('./html');

// Round numbers for the scale, so that half of it is a round number too.
function niceTop(max) {
  if (max <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 3, 4, 5, 6, 8, 10].map((m) => m * p).find((v) => v >= max);
}
const compact = (c) => { const n = c / 100; return n >= 10000 ? `₱${+(n / 1000).toFixed(1)}K` : `₱${num(n)}`; };

// Sales per day: one column per day, days without sales included, newest on the right.
function dailySales(days, { max = 21 } = {}) {
  if (!days.length) return html`<p class="empty">Sales per day will show here after the first payment.</p>`;
  const by = new Map(days.map((d) => [d.day, d])), end = Date.parse(days[days.length - 1].day), start = Math.max(Date.parse(days[0].day), end - (max - 1) * 86400e3);
  const all = [];
  for (let t = start; t <= end; t += 86400e3) { const k = new Date(t).toISOString().slice(0, 10); all.push(by.get(k) || { day: k, orders: 0, tickets: 0, sales: 0 }); }
  while (all.length < 7) all.unshift({ day: new Date(Date.parse(all[0].day) - 86400e3).toISOString().slice(0, 10), orders: 0, tickets: 0, sales: 0 });
  const top = niceTop(Math.max(...all.map((d) => d.sales))), best = Math.max(...all.map((d) => d.sales)), every = Math.ceil(all.length / 5);
  return html`<div class="cols" role="list" aria-label="Ticket sales per day">
    <div class="axis" aria-hidden="true"><span>${compact(top)}</span><span>${compact(top / 2)}</span><span>₱0</span></div>
    <div class="plot">${all.map((d, i) => html`<div class="col" role="listitem" tabindex="${d.sales ? 0 : -1}" data-tip="${peso(d.sales)}" data-tip2="${fmtDay(d.day)}, ${plural(d.tickets, 'ticket')}" aria-label="${fmtDay(d.day)}: ${peso(d.sales)}, ${plural(d.tickets, 'ticket')}">
      <div class="bar"><i style="height:${((d.sales / top) * 100).toFixed(1)}%">${d.sales === best && best ? html`<em>${pesoShort(d.sales)}</em>` : ''}</i></div>
      <span class="${(all.length - 1 - i) % every ? 'skip' : ''}">${fmtShortDay(d.day)}</span></div>`)}</div></div>`;
}

const meter = (value, whole, { label, over = false } = {}) => html`<div class="meter ${over && 'over'}" role="img" aria-label="${label}"><i style="width:${whole > 0 ? Math.min(100, (100 * value) / whole).toFixed(1) : 0}%"></i></div>`;

module.exports = { dailySales, meter };
