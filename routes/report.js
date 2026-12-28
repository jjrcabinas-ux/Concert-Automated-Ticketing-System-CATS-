// The financial report, its Excel workbook, closing the books, and the activity log.
const express = require('express');
const { now } = require('../lib/db');
const { listLog, logNames } = require('../lib/audit');
const M = require('../lib/money');
const settings = require('../lib/settings');
const { financeReport } = require('../lib/report');
const { reportWorkbook } = require('../lib/workbook');
const { can, nameOf: who } = require('../lib/auth');
const { html, peso, plural, num, fmtDay, fmtDateTime, fmtEventDate, METHOD, clean } = require('../views/html');
const { icon } = require('../views/icons');
const { dailySales, meter } = require('../views/charts');
const { need } = require('./staff');

const router = express.Router();

// "Price: ₱200 to ₱250" for entries that kept the old and new values.
const MONEY_KEYS = new Set([...M.CATEGORIES, 'price', 'goal', 'income_goal']);
function changes(detail) {
  const { before = {}, after = {} } = JSON.parse(detail);
  const say = (k, v) => (v === null || v === undefined || v === '' ? 'blank' : MONEY_KEYS.has(k) ? peso(v) : ['on_sale', 'active', 'transfer_on', 'cash_on', 'ask_address'].includes(k) ? (v && v !== '0' ? 'yes' : 'no') : String(v).slice(0, 140));
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]).map((k) => html`<li>${(k[0].toUpperCase() + k.slice(1)).replace(/_/g, ' ')}: ${say(k, before[k])} to <b>${say(k, after[k])}</b></li>`);
}

router.get('/admin/report', need('report'), (req, res) => {
  const ev = req.event, f = financeReport(ev.id), left = M.unfinished(ev.id), bad = f.checks.filter((c) => c.ok === false).length;
  const line = (label, amt, cls = '') => html`<tr class="${cls}"><td>${label}</td><td class="num">${peso(amt)}</td></tr>`;
  res.page('Financial report', html`<div class="title"><div><h1>Financial report</h1><p class="sub">${ev.name}<br>${fmtEventDate(ev.event_date)}, ${ev.venue}</p></div>
      <div class="toolbar noprint"><a class="btn" href="/admin/report.xlsx">${icon('download', 18)} Excel</a><button type="button" class="btn ghost" data-print>${icon('print', 18)} Print or save as PDF</button></div></div>
    <p class="printonly">Prepared from the ticketing system on ${fmtDateTime(now())}. ${ev.locked_at ? `Books closed by ${who(ev.locked_by)} on ${fmtDateTime(ev.locked_at)}.` : 'The books are still open, so these figures can change.'}</p>
    <section class="card statement"><h2>Receipts and disbursements</h2><table>
      <tr class="group"><th colspan="2">Money in</th></tr>${line(`Ticket sales, ${plural(f.paidOrders + f.refundCount, 'order')}`, f.gross)}${f.refunds ? line(`Less refunds, ${plural(f.refundCount, 'order')}`, -f.refunds) : ''}${f.incomeByType.map((i) => line(i.type, i.amt))}${line('Total money in', f.receipts, 'subtotal')}
      <tr class="group"><th colspan="2">Money out</th></tr>${f.expenseByCategory.map((e) => line(e.category, e.amt))}${f.fees ? line('Online payment fees (PayMongo)', f.fees) : ''}${line('Total money out', f.disbursements, 'subtotal')}
      ${f.overShort ? line(f.overShort > 0 ? 'Cash over when counted' : 'Cash short when counted', f.overShort) : ''}${line('Net proceeds', f.net, 'total grand')}</table>
      ${ev.purpose ? html`<p class="sub">For: ${ev.purpose}</p>` : ''}
      ${f.toPay.n || f.toApprove.n || f.pending.n ? html`<p class="sub">Not included: ${[f.toPay.n && `${peso(f.toPay.amt)} of approved expenses still to be paid`, f.toApprove.n && `${peso(f.toApprove.amt)} of expenses waiting for approval`, f.pending.n && `${plural(f.pending.n, 'unpaid order')} worth ${peso(f.pending.amt)}`].filter(Boolean).join('; ')}.</p>` : ''}</section>
    <section class="card"><h2>Cross-checks ${bad ? html`<b class="count">${bad}</b>` : ''}</h2><ul class="crosschecks">${f.checks.map((c) => html`<li class="${c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'note'}"><span class="mark">${icon(c.ok === true ? 'check' : c.ok === false ? 'x' : 'alert', 16)}</span><span><b>${c.label}</b><small>${c.detail}</small></span></li>`)}</ul></section>
    <section class="card"><h2>Sales by ticket type</h2><table class="stack"><thead><tr><th>Type</th><th class="num">Price</th><th class="num">Seats</th><th class="num">Sold</th><th class="num">Free</th><th class="num">Sales</th></tr></thead><tbody>
      ${f.types.map((t) => html`<tr><td data-label="Type">${t.name}</td><td class="num" data-label="Price">${peso(t.price)}</td><td class="num" data-label="Seats">${num(t.capacity)}</td><td class="num" data-label="Sold">${num(t.sold - t.comps)}</td><td class="num" data-label="Free">${num(t.comps)}</td><td class="num" data-label="Sales">${peso(t.revenue)}</td></tr>`)}
      <tr class="total"><td colspan="2">Total</td><td class="num" data-label="Seats">${num(f.capacity)}</td><td class="num" data-label="Sold">${num(f.ticketsSold)}</td><td class="num" data-label="Free">${num(f.comps)}</td><td class="num" data-label="Sales">${peso(f.netSales)}</td></tr></tbody></table></section>
    <div class="two"><section class="card"><h2>How tickets were paid</h2><table>${f.byMethod.filter((m) => m.method !== 'comp').map((m) => html`<tr><td>${METHOD[m.method]}<small>${plural(m.n, 'order')}</small></td><td class="num">${peso(m.amt)}</td></tr>`)}${f.byMethod.length ? line('Total', f.netSales, 'total') : html`<tr><td class="sub">No payments yet.</td></tr>`}</table></section>
      <section class="card" id="attendance"><h2>Attendance</h2><p class="bignum">${num(f.gate.used)}<small> of ${num(f.gate.issued)} tickets came in</small></p><div class="meters">${f.types.filter((t) => t.issued).map((t) => html`<div><div class="between"><span>${t.name}</span><b>${num(t.used)} of ${num(t.issued)}</b></div>${meter(t.used, t.issued, { label: `${t.used} of ${t.issued}` })}</div>`)}</div></section></div>
    <section class="card"><h2>Ticket sales per day</h2>${dailySales(f.daily)}${f.daily.length ? html`<details class="fold" data-print-open><summary>See the figures</summary><div class="scroll"><table class="daily"><thead><tr><th>Date</th><th class="num">Orders</th><th class="num">Tickets</th><th class="num">Sales</th><th class="num">Refunds</th></tr></thead><tbody>${f.daily.map((d) => html`<tr><td>${fmtDay(d.day)}</td><td class="num">${num(d.orders)}</td><td class="num">${num(d.tickets)}</td><td class="num">${peso(d.sales)}</td><td class="num">${d.refunds ? peso(-d.refunds) : ''}</td></tr>`)}</tbody></table></div></details>` : ''}</section>
    ${f.shifts.length ? html`<section class="card"><h2>Cash counts</h2><table class="stack"><thead><tr><th>Cashier</th><th class="num">Should have</th><th class="num">Counted</th><th class="num">Over or short</th><th>Received by</th></tr></thead><tbody>${f.shifts.map((s) => html`<tr><td data-label="Cashier">${s.cashier}<small>${s.closed_at ? fmtDateTime(s.closed_at) : 'Still open'}</small></td><td class="num" data-label="Should have">${peso(s.due)}</td><td class="num" data-label="Counted">${s.closed_at ? peso(s.counted) : ''}</td><td class="num" data-label="Over or short">${s.closed_at ? (s.counted === s.expected ? 'None' : peso(s.counted - s.expected)) : ''}${s.explanation ? html`<small>${s.explanation}</small>` : ''}</td><td data-label="Received by">${who(s.confirmed_by)}</td></tr>`)}</tbody></table></section>` : ''}
    ${f.budget.length ? html`<section class="card"><h2>Budget and actual</h2><table class="stack"><thead><tr><th>Category</th><th class="num">Budget</th><th class="num">Actual</th><th class="num">Left</th></tr></thead><tbody>${f.budget.map((b) => html`<tr><td data-label="Category">${b.category}</td><td class="num" data-label="Budget">${peso(b.target)}</td><td class="num" data-label="Actual">${peso(b.actual)}</td><td class="num ${b.actual > b.target && 'neg'}" data-label="Left">${peso(b.target - b.actual)}</td></tr>`)}</tbody></table></section>` : ''}
    <section class="signs printonly">${[['Prepared by', 'sign_prepared'], ['Reviewed by', 'sign_reviewed'], ['Approved by', 'sign_approved']].map(([l, k]) => html`<div><small>${l}</small><p>${settings.get(k)}</p><small>Name, signature and date</small></div>`)}</section>
    ${can(req.user, 'setup') ? html`<section class="card noprint">${ev.locked_at ? html`<h2>${icon('lock')} Books closed</h2><p>Closed by ${who(ev.locked_by)} on ${fmtDateTime(ev.locked_at)}. No figure can change.</p><details class="fold"><summary>Reopen the books</summary><form method="post" action="/admin/report/reopen" data-ajax class="inline-form"><input type="hidden" name="event" value="${ev.id}"><label for="why">Why? This is written in the activity log.</label><input id="why" name="reason" required maxlength="160"><button class="btn ghost">Reopen</button><p class="err" role="alert"></p></form></details>`
      : html`<h2>Close the books</h2><p>Do this after the event, once every payment, cash count and expense is settled. Ticket sales stop and no figure can change after that.</p>${left.length ? html`<p><strong>Finish these first:</strong></p><ul class="left">${left.map((l) => html`<li><a href="${l.href}">${l.text}</a></li>`)}</ul>`
        : html`<form method="post" action="/admin/report/close" data-ajax data-confirm="Close the books of ${ev.name}? Ticket sales stop, and nothing can change after this."><input type="hidden" name="event" value="${ev.id}"><button class="btn">${icon('lock', 18)} Close the books</button><p class="err" role="alert"></p></form>`}`}</section>` : ''}`, { active: 'report', tab: '/admin/report' });
});
router.post('/admin/report/close', need('setup'), (req, res) => { M.closeBooks(Number(req.body.event), req.user); res.done('/admin/report', 'ok', 'The books are closed.'); });
router.post('/admin/report/reopen', need('setup'), (req, res) => { M.reopenBooks(Number(req.body.event), clean(req.body.reason, 160), req.user); res.done('/admin/report', 'ok', 'The books are open again.'); });

const fileName = (ev) => ev.name.normalize('NFKD').replace(/[^\w -]/g, '').trim().replace(/\s+/g, ' ').slice(0, 60) || 'Concert';
router.get('/admin/report.xlsx', need('report'), (req, res) => {
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').attachment(`${fileName(req.event)} - financial report.xlsx`).send(reportWorkbook(req.event.id));
});

// ---------- activity log ----------
router.get('/admin/log', need('log'), (req, res) => {
  const person = clean(req.query.who, 30), search = clean(req.query.q, 60), page = Math.max(1, parseInt(req.query.page, 10) || 1), l = listLog({ eventId: req.event.id, who: person, search, page });
  const link = (p) => '/admin/log?' + new URLSearchParams(Object.entries({ who: person, q: search, page: p }).filter(([, v]) => v));
  const target = (r) => (r.entity === 'order' ? `/admin/orders/${r.entity_id}` : null);
  res.page('Activity log', html`<div class="title"><div><h1>Activity log</h1><p class="sub">Who did what, and when. Entries can’t be changed or deleted by anyone.</p></div></div>
    <form class="searchbar" method="get" action="/admin/log" role="search">${icon('search')}<label class="vh" for="q">Search</label><input id="q" name="q" type="search" value="${search}" placeholder="Search the log"><label class="vh" for="w">Person</label><select id="w" name="who" data-autosubmit><option value="">Everyone</option>${logNames().map((n) => html`<option value="${n}" ${n === person && 'selected'}>${who(n)}</option>`)}</select><button class="btn small">Search</button></form>
    <div class="card">${l.rows.length ? html`<ul class="log">${l.rows.map((r) => html`<li><span>${target(r) ? html`<a href="${target(r)}">${r.summary}</a>` : r.summary}</span><small>${who(r.username)}${r.role ? ` (${r.role})` : ''}, ${fmtDateTime(r.at)}</small>${r.detail ? html`<details class="fold mini"><summary>What changed</summary><ul>${changes(r.detail)}</ul></details>` : ''}</li>`)}</ul>
      <div class="pager"><span>${plural(l.total, 'entry', 'entries')}${l.pages > 1 ? `, page ${page} of ${l.pages}` : ''}</span>${page > 1 ? html`<a class="btn small ghost" href="${link(page - 1)}">Newer</a>` : ''}${page < l.pages ? html`<a class="btn small ghost" href="${link(page + 1)}">Older</a>` : ''}</div>` : html`<p class="empty">Nothing here yet.</p>`}</div>`, { active: 'report', tab: '/admin/log' });
});

module.exports = { router };
