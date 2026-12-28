// Money: other income, expenses with approval, the budget and cash counts.
const express = require('express');
const { UserError } = require('../lib/db');
const C = require('../lib/catalog');
const M = require('../lib/money');
const S = require('../lib/shifts');
const files = require('../lib/files');
const { financeReport } = require('../lib/report');
const { can, nameOf } = require('../lib/auth');
const { html, peso, pesoShort, plural, num, fmtDay, fmtDateTime, clean, centavos, amountField } = require('../views/html');
const { icon } = require('../views/icons');
const { meter } = require('../views/charts');
const { need } = require('./staff');
const { closedNote } = require('./sales');

const router = express.Router();
const who = nameOf;
const options = (list, picked) => list.map((v) => html`<option ${v === picked && 'selected'}>${v}</option>`);
const photoField = (label) => html`<div class="photo" data-upload="/admin/files?kind=receipt"><span class="lbl">${label} <span class="opt">optional</span></span><label class="btn ghost small">${icon('camera', 16)} Add a photo<input type="file" accept="image/*"></label><span class="state" aria-live="polite"></span><input type="hidden" name="file_id"></div>`;
const receipt = (x) => (x.file_id ? html`<a href="/admin/files/${x.file_id}" target="_blank">${x.or_no || 'Photo'}</a>` : x.or_no || '');
const removeForm = (action, label = 'Remove') => html`<details class="fold mini"><summary>${label}</summary><form method="post" action="${action}" data-ajax class="inline-form"><label class="vh">Why?</label><input name="reason" required maxlength="160" placeholder="Why?" aria-label="Why?"><button class="btn small ghost">${label}</button><p class="err" role="alert"></p></form></details>`;
const amountOf = (v, msg = 'Enter an amount in pesos, like 1500 or 1500.50.') => { const c = centavos(v); if (Number.isNaN(c)) throw new UserError(msg); return c; };

// ---------- income ----------
router.get('/admin/income', need('money'), (req, res) => {
  const ev = req.event, all = M.listIncome(ev.id), live = all.filter((i) => i.status === 'recorded'), gone = all.filter((i) => i.status === 'void');
  const total = live.reduce((s, i) => s + i.amount, 0);
  res.page('Income', html`<div class="title"><div><h1>Other income</h1><p class="sub">Donations, sponsors and anything besides tickets. Ticket sales are added by themselves.</p></div><p class="sum">${pesoShort(total)}</p></div>${closedNote(ev)}
    ${ev.locked_at ? '' : html`<form class="card" method="post" action="/admin/income" data-ajax><h2>Record income</h2><input type="hidden" name="event" value="${ev.id}">
      <div class="row"><div><label for="it">Type</label><select id="it" name="type">${options(M.INCOME_TYPES)}</select></div><div><label for="ia">Amount (₱)</label><input id="ia" name="amount" required inputmode="decimal" autocomplete="off"></div>
        <div><label for="is">From</label><input id="is" name="source" required maxlength="100" placeholder="Name, company or “Anonymous”"></div><div><label for="id">Received on</label><input id="id" name="received_on" type="date" required value="${C.today()}" max="${C.today()}"></div>
        <div><label for="iv">Received as</label><select id="iv" name="via">${options(M.RECEIVED_VIA)}</select></div><div><label for="io">Receipt number <span class="opt">optional</span></label><input id="io" name="or_no" maxlength="40"></div></div>
      <label for="in">Notes <span class="opt">optional</span></label><input id="in" name="notes" maxlength="200">
      ${photoField('Photo of the receipt or cheque')}<p class="err" role="alert"></p><p><button class="btn">Save income</button></p></form>`}
    <div class="card">${live.length ? html`<table class="stack"><thead><tr><th>Date</th><th>Type</th><th>From</th><th>Received as</th><th>Receipt</th><th class="num">Amount</th><th><span class="vh">Action</span></th></tr></thead><tbody>
      ${live.map((i) => html`<tr><td data-label="Date">${fmtDay(i.received_on)}</td><td data-label="Type">${i.type}</td><td data-label="From">${i.source}${i.notes ? html`<small>${i.notes}</small>` : ''}</td><td data-label="Received as">${i.received_via}<small>${who(i.recorded_by)}</small></td><td data-label="Receipt">${receipt(i)}</td><td class="num" data-label="Amount">${peso(i.amount)}</td><td class="act">${ev.locked_at ? '' : removeForm(`/admin/income/${i.id}/remove`)}</td></tr>`)}
      <tr class="total"><td colspan="5">Total</td><td class="num" data-label="Total">${peso(total)}</td><td></td></tr></tbody></table>` : html`<p class="empty">Nothing recorded yet.</p>`}
      ${gone.length ? html`<details class="fold"><summary>${plural(gone.length, 'removed entry', 'removed entries')}</summary><ul class="log">${gone.map((i) => html`<li><span><s>${peso(i.amount)} from ${i.source}</s></span><small>${i.closed_note}</small></li>`)}</ul></details>` : ''}</div>`, { active: 'money', tab: '/admin/income' });
});
router.post('/admin/income', need('money'), (req, res) => {
  const b = req.body;
  M.addIncome({ eventId: Number(b.event), receivedOn: b.received_on, type: b.type, source: clean(b.source, 100), notes: clean(b.notes, 200), amount: amountOf(b.amount), via: b.via, orNo: clean(b.or_no, 40), fileId: files.pickedFile(b.file_id, 'receipt') }, req.user);
  res.done('/admin/income', 'ok', 'Income saved.');
});
router.post('/admin/income/:id/remove', need('money'), (req, res) => { M.voidIncome(req.params.id, clean(req.body.reason, 160), req.user); res.done('/admin/income', 'ok', 'Entry removed. It stays in the activity log.'); });

// ---------- expenses ----------
router.get('/admin/expenses', need('money'), (req, res) => {
  const ev = req.event, all = M.listExpenses(ev.id), by = (...s) => all.filter((e) => s.includes(e.status)), u = req.user;
  const waiting = by('submitted'), toPay = by('approved'), paid = by('paid'), gone = by('rejected', 'void'), sum = (l) => l.reduce((s, e) => s + e.amount, 0), alone = u.role === 'admin' && !M.otherAdmins(u);
  const line = (e) => html`<div class="amount"><b>${peso(e.amount)}</b><span>${e.description}</span></div><p class="sub">${[e.category, e.payee, fmtDay(e.spent_on), `recorded by ${who(e.recorded_by)}`].filter(Boolean).join(', ')}${e.or_no || e.file_id ? html`. Receipt: ${receipt(e)}` : ''}</p>`;
  res.page('Expenses', html`<div class="title"><div><h1>Expenses</h1><p class="sub">Only paid expenses are taken from the proceeds.</p></div><p class="sum">${pesoShort(sum(paid))}</p></div>${closedNote(ev)}
    ${waiting.length ? html`<section class="card"><h2>Waiting for approval <b class="count">${waiting.length}</b></h2><div class="queue">${waiting.map((e) => html`<div>${line(e)}
      ${ev.locked_at ? '' : can(u, 'approve') && (e.recorded_by !== u.username || alone) ? html`<div class="toolbar"><form method="post" action="/admin/expenses/${e.id}/approve" data-ajax><button class="btn small">Approve</button><p class="err" role="alert"></p></form>${removeForm(`/admin/expenses/${e.id}/reject`, 'Don’t approve')}</div>`
        : html`<p class="sub">${can(u, 'approve') ? 'You recorded this, so another admin has to approve it.' : 'An admin has to approve this.'}</p>${e.recorded_by === u.username ? removeForm(`/admin/expenses/${e.id}/remove`) : ''}`}</div>`)}</div></section>` : ''}
    ${toPay.length ? html`<section class="card"><h2>Approved, to be paid <b class="count">${toPay.length}</b></h2><div class="queue">${toPay.map((e) => html`<div>${line(e)}${ev.locked_at ? '' : html`<details class="fold mini"><summary>Mark as paid</summary><form method="post" action="/admin/expenses/${e.id}/pay" data-ajax><div class="row"><div><label for="pd${e.id}">Paid on</label><input id="pd${e.id}" name="paid_on" type="date" required value="${C.today()}" max="${C.today()}"></div><div><label for="po${e.id}">Receipt number <span class="opt">optional</span></label><input id="po${e.id}" name="or_no" maxlength="40" value="${e.or_no}"></div></div>${photoField('Photo of the receipt')}<p class="err" role="alert"></p><button class="btn small">Save payment</button></form></details>`}</div>`)}</div></section>` : ''}
    ${ev.locked_at ? '' : html`<form class="card" method="post" action="/admin/expenses" data-ajax><h2>Record an expense</h2><input type="hidden" name="event" value="${ev.id}">
      <div class="row"><div><label for="xw">What for</label><input id="xw" name="description" required maxlength="160"></div><div><label for="xa">Amount (₱)</label><input id="xa" name="amount" required inputmode="decimal" autocomplete="off"></div>
        <div><label for="xc">Category</label><select id="xc" name="category">${options(M.CATEGORIES)}</select></div><div><label for="xp">Paid to <span class="opt">optional</span></label><input id="xp" name="payee" maxlength="100"></div>
        <div><label for="xd">Date</label><input id="xd" name="spent_on" type="date" required value="${C.today()}"></div><div><label for="xo">Receipt number <span class="opt">optional</span></label><input id="xo" name="or_no" maxlength="40"></div></div>
      ${photoField('Photo of the receipt')}<label class="tick"><input type="checkbox" name="paid" value="1"><span>Already paid<small>Leave this blank if you still need approval before paying.</small></span></label>
      <p class="err" role="alert"></p><p><button class="btn">Save expense</button></p></form>`}
    <section class="card"><h2>Paid</h2>${paid.length ? html`<table class="stack"><thead><tr><th>Date</th><th>What for</th><th>Category</th><th>Receipt</th><th>Approved by</th><th class="num">Amount</th><th><span class="vh">Action</span></th></tr></thead><tbody>
      ${paid.map((e) => html`<tr><td data-label="Date">${fmtDay(e.paid_on || e.spent_on)}</td><td data-label="What for">${e.description}${e.payee ? html`<small>${e.payee}</small>` : ''}</td><td data-label="Category">${e.category}</td><td data-label="Receipt">${receipt(e) || (ev.locked_at ? 'None' : html`<details class="fold mini"><summary>Add</summary><form method="post" action="/admin/expenses/${e.id}/receipt" data-ajax><label for="ro${e.id}">Receipt number</label><input id="ro${e.id}" name="or_no" maxlength="40">${photoField('Photo')}<p class="err" role="alert"></p><button class="btn small">Save</button></form></details>`)}</td>
        <td data-label="Approved by">${e.approved_by ? html`${who(e.approved_by)}${e.self_approved ? html`<small>Own entry</small>` : ''}` : html`<small>Before approvals existed</small>`}</td><td class="num" data-label="Amount">${peso(e.amount)}</td><td class="act">${!ev.locked_at && can(u, 'approve') ? removeForm(`/admin/expenses/${e.id}/remove`) : ''}</td></tr>`)}
      <tr class="total"><td colspan="5">Total</td><td class="num" data-label="Total">${peso(sum(paid))}</td><td></td></tr></tbody></table>` : html`<p class="empty">No paid expenses yet.</p>`}
      ${gone.length ? html`<details class="fold"><summary>${plural(gone.length, 'entry', 'entries')} not approved or removed</summary><ul class="log">${gone.map((e) => html`<li><span><s>${peso(e.amount)} for ${e.description}</s></span><small>${e.status === 'void' ? 'Removed' : 'Not approved'}: ${e.closed_note}</small></li>`)}</ul></details>` : ''}</section>`, { active: 'money', tab: '/admin/expenses' });
});
router.post('/admin/expenses', need('money'), (req, res) => {
  const b = req.body;
  const status = M.addExpense({ eventId: Number(b.event), description: clean(b.description, 160), amount: amountOf(b.amount), category: b.category, payee: clean(b.payee, 100), spentOn: b.spent_on, orNo: clean(b.or_no, 40), fileId: files.pickedFile(b.file_id, 'receipt'), paid: b.paid === '1' }, req.user);
  res.done('/admin/expenses', 'ok', { submitted: 'Expense saved. It needs an admin’s approval.', approved: 'Expense saved and approved.', paid: 'Expense saved.' }[status]);
});
const act = (path, thing, fn, message) => router.post(`/admin/expenses/:id/${path}`, need(thing), (req, res) => { fn(Number(req.params.id), req.body, req.user); res.done('/admin/expenses', 'ok', message); });
act('approve', 'approve', (id, b, u) => M.approveExpense(id, u), 'Expense approved.');
act('reject', 'approve', (id, b, u) => M.rejectExpense(id, clean(b.reason, 160), u), 'Expense not approved.');
act('pay', 'money', (id, b, u) => M.payExpense(id, { paidOn: b.paid_on, orNo: clean(b.or_no, 40), fileId: files.pickedFile(b.file_id, 'receipt') }, u), 'Payment saved.');
act('receipt', 'money', (id, b, u) => M.addReceipt(id, { orNo: clean(b.or_no, 40), fileId: files.pickedFile(b.file_id, 'receipt') }, u), 'Receipt added.');
act('remove', 'money', (id, b, u) => M.voidExpense(id, clean(b.reason, 160), u), 'Expense removed. It stays in the activity log.');

// ---------- budget ----------
router.get('/admin/budget', need('money'), (req, res) => {
  const ev = req.event, f = financeReport(ev.id), targets = M.getBudget(ev.id), edit = can(req.user, 'approve') && !ev.locked_at;
  const spent = Object.fromEntries(f.budget.map((b) => [b.category, b.actual])), total = f.budget.reduce((s, b) => s + b.actual, 0);
  res.page('Budget', html`<div class="title"><div><h1>Budget</h1><p class="sub">Compared with expenses that are approved or paid.</p></div></div>${closedNote(ev)}
    <form class="card" method="post" action="/admin/budget" data-ajax><input type="hidden" name="event" value="${ev.id}">
      <div class="goal"><div><label for="g">How much do you want to raise? (₱)</label><input id="g" name="goal" inputmode="decimal" value="${amountField(ev.income_goal)}" ${!edit && 'readonly'}></div>${f.goal ? html`<div class="meters"><div><div class="between"><span>Net proceeds so far</span><b>${pesoShort(f.net)}</b></div>${meter(Math.max(0, f.net), f.goal, { label: `${pesoShort(f.net)} of ${pesoShort(f.goal)}` })}</div></div>` : ''}</div>
      <table class="stack budget"><thead><tr><th>Category</th><th class="num">Budget (₱)</th><th class="num">Spent</th><th>Used</th><th class="num">Left</th></tr></thead><tbody>
      ${M.CATEGORIES.map((c, i) => { const t = targets[c] || 0, s = spent[c] || 0, over = s > t; return html`<tr><td class="lead" data-label="Category"><b>${c}</b></td><td class="num" data-label="Budget (₱)">${edit ? html`<input name="b${i}" inputmode="decimal" value="${amountField(t)}" placeholder="0" aria-label="Budget for ${c}">` : peso(t)}</td><td class="num" data-label="Spent">${peso(s)}</td>
        <td data-label="Used">${t || s ? html`${meter(s, t || s, { label: `${pesoShort(s)} of ${pesoShort(t)}`, over: over && !!s })}` : ''}</td><td class="num ${t && over && 'neg'}" data-label="Left">${t ? (over ? html`${icon('alert', 14)} ${peso(s - t)} over` : peso(t - s)) : s ? 'No budget set' : ''}</td></tr>`; })}
      <tr class="total"><td>Total</td><td class="num" data-label="Budget">${peso(f.budgetTotal)}</td><td class="num" data-label="Spent">${peso(total)}</td><td></td><td class="num" data-label="Left">${f.budgetTotal ? peso(f.budgetTotal - total) : ''}</td></tr></tbody></table>
      ${edit ? html`<p class="err" role="alert"></p><p><button class="btn">Save budget</button></p>` : html`<p class="sub">Only an admin can change the budget.</p>`}</form>`, { active: 'money', tab: '/admin/budget' });
});
router.post('/admin/budget', need('approve'), (req, res) => {
  const money = (v) => (String(v ?? '').trim() ? amountOf(v) : 0);
  M.saveBudget(Number(req.body.event), Object.fromEntries(M.CATEGORIES.map((c, i) => [c, money(req.body['b' + i])])), money(req.body.goal), req.user);
  res.done('/admin/budget', 'ok', 'Budget saved.');
});

// ---------- cash counts ----------
const cashAccess = (req, res, next) => (can(req.user, 'cash') || can(req.user, 'money') ? next() : need('cash')(req, res, next));
const coin = (p) => (p < 100 ? `${p}¢` : `₱${num(p / 100)}`);
router.get('/admin/cash', cashAccess, (req, res) => {
  const ev = req.event, u = req.user, mine = S.openShift(ev.id, u.username), box = mine && S.withTotals(mine);
  const all = S.listShifts(ev.id), list = can(u, 'money') ? all : all.filter((s) => s.username === u.username), done = list.filter((s) => s.closed_at), others = list.filter((s) => !s.closed_at && s.username !== u.username), old = can(u, 'money') ? S.uncounted(ev.id) : [];
  const diffWord = (d) => (d === 0 ? 'Exactly right' : `${peso(Math.abs(d))} ${d > 0 ? 'over' : 'short'}`);
  res.page('Cash counts', html`<div class="title"><div><h1>${can(u, 'money') ? 'Cash counts' : 'Cash count'}</h1><p class="sub">${ev.name}</p></div></div>${closedNote(ev)}
    ${!can(u, 'cash') || ev.locked_at ? '' : !box ? html`<form class="card" method="post" action="/admin/cash/open" data-ajax><h2>Open your cash box</h2><p>Enter the change money you start with. If you have none, leave it at 0.</p><input type="hidden" name="event" value="${ev.id}">
        <div class="inline-form"><label for="fl">Change money (₱)</label><input id="fl" name="float" inputmode="decimal" value="0" required><button class="btn">Open cash box</button><p class="err" role="alert"></p></div></form>`
      : html`<form class="card cashbox" method="post" action="/admin/cash/close" data-ajax data-count data-due="${box.due}"><h2>Your cash box</h2><input type="hidden" name="event" value="${ev.id}">
        <dl class="sumline"><div><dt>Change money</dt><dd>${peso(box.opening_float)}</dd></div><div><dt>Cash from ${plural(box.orders, 'sale')}</dt><dd>${peso(box.cash)}</dd></div><div class="t"><dt>Should be in the box</dt><dd>${peso(box.due)}</dd></div></dl>
        <h2>Count the cash</h2><p class="sub">How many of each do you have?</p><div class="pieces">${S.PIECES.map((p) => html`<div><label for="p${p}">${coin(p)}</label><input id="p${p}" name="p${p}" type="number" min="0" max="99999" inputmode="numeric" placeholder="0" data-piece="${p}"><output data-out="${p}"></output></div>`)}</div>
        <p class="counted" data-counted aria-live="polite">Counted: <b>₱0.00</b></p><div data-why hidden><label for="ex">What happened?</label><input id="ex" name="explanation" maxlength="200" placeholder="For example: gave ₱20 too much change"></div>
        <p class="err" role="alert"></p><button class="btn block">Finish and hand over the cash</button></form>
        <details class="card fold"><summary>Change money was wrong?</summary><form method="post" action="/admin/cash/float" data-ajax class="inline-form"><input type="hidden" name="event" value="${ev.id}"><label for="fc">Change money at the start (₱)</label><input id="fc" name="float" inputmode="decimal" value="${amountField(box.opening_float) || 0}" required><button class="btn ghost">Save</button><p class="err" role="alert"></p></form></details>`}
    ${others.length ? html`<section class="card"><h2>Still open</h2><ul class="rows">${others.map((s) => html`<li><span><b>${s.cashier}</b><small>since ${fmtDateTime(s.opened_at)}, ${plural(s.orders, 'cash sale')}</small></span><span class="end"><b>${peso(s.due)}</b></span></li>`)}</ul></section>` : ''}
    ${done.length ? html`<section class="card"><h2>Finished counts</h2><table class="stack"><thead><tr><th>Cashier</th><th class="num">Should have</th><th class="num">Counted</th><th>Result</th><th>Received by</th></tr></thead><tbody>${done.map((s) => { const d = s.counted - s.expected; return html`<tr><td data-label="Cashier">${s.cashier}<small>${fmtDateTime(s.closed_at)}</small></td><td class="num" data-label="Should have">${peso(s.expected)}</td><td class="num" data-label="Counted">${peso(s.counted)}</td><td data-label="Result"><span class="${d && 'diff'}">${diffWord(d)}</span>${s.explanation ? html`<small>${s.explanation}</small>` : ''}</td>
      <td data-label="Received by">${s.confirmed_by ? html`${who(s.confirmed_by)}<small>${fmtDateTime(s.confirmed_at)}</small>` : can(u, 'money') && !ev.locked_at ? html`<form method="post" action="/admin/cash/${s.id}/receive" data-ajax data-confirm="Did you receive ${peso(s.counted)} from ${s.cashier}?"><button class="btn small">Receive ${peso(s.counted)}</button><p class="err" role="alert"></p></form>` : html`<span class="sub">Waiting for finance</span>`}</td></tr>`; })}</tbody></table></section>` : ''}
    ${old.length ? html`<section class="card"><h2>Received before cash counts existed</h2><p class="sub">From the first version of this site. Check these amounts against the cash you have on hand.</p><ul class="rows">${old.map((o) => html`<li><span><b>${who(o.username)}</b><small>${plural(o.orders, 'order')}</small></span><span class="end"><b>${peso(o.cash)}</b></span></li>`)}</ul></section>` : ''}
    ${!list.length && !old.length && !can(u, 'cash') ? html`<div class="card empty"><p>No cash counts yet.</p></div>` : ''}`, { active: can(u, 'money') ? 'money' : 'cash', tab: '/admin/cash', scripts: box ? ['/count.js'] : [] });
});
router.post('/admin/cash/open', need('cash'), (req, res) => { S.startShift(Number(req.body.event), amountOf(req.body.float), req.user); res.done('/admin/sell', 'ok', 'Your cash box is open. You can start selling.'); });
router.post('/admin/cash/float', need('cash'), (req, res) => { S.setFloat(Number(req.body.event), amountOf(req.body.float), req.user); res.done('/admin/cash', 'ok', 'Change money updated.'); });
router.post('/admin/cash/close', need('cash'), (req, res) => {
  const pieces = {};
  for (const p of S.PIECES) { const n = parseInt(req.body['p' + p], 10); if (n > 0) pieces[p] = Math.min(n, 99999); }
  const r = S.closeShift(Number(req.body.event), { pieces, explanation: clean(req.body.explanation, 200) }, req.user);
  res.done('/admin/cash', 'ok', `Counted ${peso(r.counted)}. Hand it to finance.`);
});
router.post('/admin/cash/:id/receive', need('money'), (req, res) => { S.confirmShift(Number(req.params.id), req.user); res.done('/admin/cash', 'ok', 'Cash received.'); });

module.exports = { router };
