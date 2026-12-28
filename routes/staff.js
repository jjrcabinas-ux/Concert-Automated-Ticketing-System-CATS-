// Staff area: sign-in, the dashboard, own account and the how-to guide.
const express = require('express');
const { HTTPS, DEMO_OK, HOSTED } = require('../lib/config');
const { UserError } = require('../lib/db');
const auth = require('../lib/auth');
const { can, ROLES } = auth;
const C = require('../lib/catalog');
const O = require('../lib/orders');
const PM = require('../lib/paymongo');
const settings = require('../lib/settings');
const { financeReport } = require('../lib/report');
const limits = require('../lib/limits');
const { html, raw, peso, pesoShort, plural, num, fmtEventDate, fmtDateTime, badge, orderBadge, clean } = require('../views/html');
const { icon } = require('../views/icons');
const { dailySales, meter } = require('../views/charts');

const router = express.Router();

// ---------- sign-in ----------
router.get('/admin/login', (req, res) => {
  if (req.user) return res.redirect(ROLES[req.user.role].home);
  res.page('Staff login', html`<h1>Staff login</h1><form class="card" method="post" action="/admin/login" data-ajax>
    <input type="hidden" name="next" value="${req.query.next}"><label for="u">Username</label><input id="u" name="username" required autocomplete="username" autocapitalize="none" autofocus>
    <label for="p">Password</label><input id="p" name="password" type="password" required autocomplete="current-password">
    <p class="err" role="alert"></p><p><button class="btn block">Log in</button></p></form>
    <p class="fine center">Forgot your password? An admin can give you a new one under Set up, Staff.</p>`, { staff: true, narrow: true });
});
// Guessing stops for 15 minutes after ten wrong passwords for one account from one place, a hundred for one account from
// anywhere, or sixty from one place in all. (Volunteers at a venue often share one connection, so the last one is roomy.)
router.post('/admin/login', (req, res) => {
  const name = clean(req.body.username, 30).toLowerCase(), place = 'place|' + limits.visitor(req), here = `login|${name}|${limits.visitor(req)}`, account = 'account|' + name;
  if (limits.over(here, 10) || limits.over(account, 100) || limits.over(place, 60)) throw new UserError('Too many wrong passwords. Try again in 15 minutes.');
  const user = auth.checkLogin(name, req.body.password);
  if (!user) { for (const k of [here, account, place]) limits.hit(k, 0, 15); throw new UserError('Wrong username or password.'); }
  limits.reset(here);
  res.append('Set-Cookie', `sid=${auth.createSession(user)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${auth.SESSION_HOURS * 3600}${HTTPS ? '; Secure' : ''}`);
  const next = String(req.body.next || '');
  res.done(/^\/admin(\/|\?|$)/.test(next) && !next.startsWith('/admin/log') ? next : ROLES[user.role].home);
});

// Everything below needs a staff account.
router.use('/admin', (req, res, next) => {
  if (!req.user) {
    const to = '/admin/login' + (req.method === 'GET' ? '?next=' + encodeURIComponent(req.originalUrl) : '');
    return req.wantsJson ? res.status(401).json({ error: 'You were logged out. Please log in again.', redirect: to }) : res.redirect(to);
  }
  req.event = C.getEvent(req.cookies.concert) || C.currentEvent();
  res.set('Cache-Control', 'no-store');
  next();
});
// Route guard: need('refund') lets only the roles that may refund through.
const need = (thing) => (req, res, next) => (can(req.user, thing) ? next() : req.wantsJson || req.method !== 'GET' ? next(new UserError(`Your ${ROLES[req.user.role].label} account can’t do this. Ask an admin.`)) : res.redirect(ROLES[req.user.role].home));

router.post('/admin/logout', (req, res) => {
  auth.endSession(req.cookies.sid);
  res.append('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.redirect('/admin/login');
});
router.get('/admin/pick', (req, res) => {
  const ev = C.getEvent(req.query.event);
  if (ev) res.append('Set-Cookie', `concert=${ev.id}; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=31536000`);
  res.back();
});

// ---------- dashboard ----------
function setupSteps(ev) {
  const done = new Set(settings.get('setup_done').split(','));
  if (done.has('hidden') || !ev) return null;
  const steps = [
    ['Name your site and organiser', '/admin/settings#names', done.has('names')],
    ['Fill in the concert’s name, date and venue', '/admin/events', ev.name !== C.SAMPLE_NAME],
    ['Set your ticket types and prices', '/admin/events#types', done.has('types')],
    ['Choose how buyers can pay', '/admin/settings#pay', done.has('pay')],
    ['Add your cashiers, gate and finance staff', '/admin/staff', auth.listUsers().length > 1],
    ['Open ticket sales', '/admin/events#sales', !!ev.on_sale && ev.name !== C.SAMPLE_NAME],
  ].map(([label, href, ok]) => ({ label, href, ok }));
  return steps.every((s) => s.ok) ? null : steps;
}

// What needs a person today, most urgent first.
function attention(ev, user, f) {
  const list = [], add = (name, text, action, href, tone) => list.push({ icon: name, text, action, href, tone });
  for (const o of O.flagged(ev.id)) add('alert', html`<strong>${o.ref}</strong> ${o.flag}.`, 'Sort it out', `/admin/orders/${o.id}`, 'bad');
  const check = O.toCheck(ev.id);
  if (check.length) add('phone', html`<strong>${plural(check.length, 'GCash or bank payment')}</strong> to check, ${peso(check.reduce((s, o) => s + o.total, 0))}.`, 'Check payments', '/admin/payments');
  if (f.toApprove.n && can(user, 'approve')) add('wallet', html`<strong>${plural(f.toApprove.n, 'expense')}</strong> waiting for approval, ${peso(f.toApprove.amt)}.`, 'Review', '/admin/expenses');
  const counts = f.shifts.filter((s) => s.closed_at && !s.confirmed_by);
  if (counts.length) add('cash', html`<strong>${plural(counts.length, 'cash count')}</strong> to receive, ${peso(counts.reduce((s, c) => s + c.counted, 0))}.`, 'Receive cash', '/admin/cash');
  const old = f.shifts.filter((s) => !s.closed_at && s.cash && Date.now() - Date.parse(s.opened_at) > 24 * 3600e3);
  for (const s of old) add('cash', html`<strong>${s.cashier}</strong> has not counted ${peso(s.cash)} in cash since ${fmtDateTime(s.opened_at)}.`, 'See cash counts', '/admin/cash');
  const held = f.types.reduce((s, t) => s + t.held, 0);
  if (f.capacity >= 20 && held > f.capacity * 0.3) add('clock', html`<strong>${plural(held, 'seat')}</strong> of ${num(f.capacity)} are held by unpaid orders. If they look unusual, cancel them.`, 'See unpaid orders', '/admin/orders?status=pending');
  if (C.isOver(ev) && !ev.locked_at && f.paidOrders && can(user, 'setup')) add('lock', html`The concert is over. Finish the report and <strong>close the books</strong>.`, 'Open the report', '/admin/report');
  if (can(user, 'setup') && f.paidOrders) {
    const last = settings.get('backup_downloaded');
    if (!last || Date.now() - Date.parse(last) > 7 * 86400e3) add('data', last ? html`Your last downloaded backup is from <strong>${fmtDateTime(last)}</strong>.` : html`You haven’t <strong>downloaded a backup</strong> yet. Keep one outside the website.`, 'Back up now', '/admin/settings#backup');
  }
  return list;
}

const SALE_WORDS = { open: ['open', 'On sale'], soon: ['pending', 'Opens soon'], closed: ['cancelled', 'Online sales closed'], finished: ['cancelled', 'Finished'], off: ['cancelled', 'Not on sale'] };
const saleBadge = (ev) => (ev.locked_at ? badge('used', 'Books closed') : badge(...SALE_WORDS[C.salesState(ev).state]));

router.get('/admin', (req, res) => {
  if (!can(req.user, 'dashboard')) return res.redirect(ROLES[req.user.role].home);
  const ev = req.event, f = financeReport(ev.id), todo = attention(ev, req.user, f), steps = can(req.user, 'setup') && setupSteps(ev);
  const recent = O.listOrders(ev.id, { limit: 6 }).rows, mode = PM.mode();
  const flow = [['Ticket sales', f.netSales], ['Donations, sponsors and other', f.otherIncome], ['Expenses paid', -f.expenses], f.fees ? ['Online payment fees', -f.fees] : null, f.overShort ? [f.overShort > 0 ? 'Cash over' : 'Cash short', f.overShort] : null].filter(Boolean);
  res.page('Dashboard', html`<div class="title"><div><h1>${ev.name}</h1><p class="sub">${fmtEventDate(ev.event_date)}, ${ev.venue}</p></div>${saleBadge(ev)}</div>
    ${steps ? html`<section class="card setup"><div class="between"><h2>Get your concert ready</h2><form method="post" action="/admin/setup/hide" data-ajax><button class="link">Hide</button></form></div>
      <ol>${steps.map((s) => html`<li class="${s.ok && 'done'}"><a href="${s.href}"><u>${s.ok ? icon('check', 14) : ''}</u>${s.label}</a></li>`)}</ol></section>` : ''}
    ${mode === 'demo' && DEMO_OK && HOSTED ? html`<div class="notice bad">${icon('alert')}<span><strong>Demo payments are switched on.</strong> Anyone can get tickets without paying. Remove ALLOW_DEMO_PAYMENTS from your hosting settings.</span></div>` : ''}
    ${mode === 'test' ? html`<div class="notice">${icon('alert')}<span><strong>PayMongo is in test mode.</strong> Payments are simulated. Switch to your live key to collect real money.</span></div>` : ''}
    ${todo.length ? html`<section class="card todo"><h2>Needs attention</h2><ul>${todo.map((t) => html`<li class="${t.tone}"><span class="mark">${icon(t.icon, 18)}</span><p>${t.text}</p><a class="btn small ghost" href="${t.href}">${t.action}</a></li>`)}</ul></section>` : ''}
    <div class="dash">
      <section class="card hero-stat"><h2>Net proceeds so far</h2><p class="v ${f.net < 0 && 'neg'}">${pesoShort(f.net)}</p>
        ${f.goal ? html`${meter(Math.max(0, f.net), f.goal, { label: `${pesoShort(f.net)} of ${pesoShort(f.goal)}` })}<p class="sub">${f.net >= f.goal ? 'Goal reached: ' : `${Math.max(0, Math.floor((100 * f.net) / f.goal))}% of the goal, `}${pesoShort(f.goal)}</p>` : html`<p class="sub">${ev.purpose ? html`For: ${ev.purpose}` : can(req.user, 'setup') ? html`<a href="/admin/budget">Set a goal</a>` : ''}</p>`}
        <table class="flow">${flow.map(([l, a]) => html`<tr><td>${l}</td><td class="num">${peso(a)}</td></tr>`)}</table></section>
      <div class="kpis">
        <a class="kpi" href="/admin/orders?status=paid"><span class="v">${num(f.ticketsSold + f.comps)}<small> of ${num(f.capacity)}</small></span><span class="l">Tickets issued${f.comps ? `, ${num(f.comps)} complimentary` : ''}</span></a>
        <a class="kpi" href="/admin/orders?status=pending"><span class="v">${num(f.pending.n)}</span><span class="l">Unpaid orders, ${pesoShort(f.pending.amt)}</span></a>
        <a class="kpi" href="${can(req.user, 'gate') ? '/admin/checkin' : '/admin/report#attendance'}"><span class="v">${num(f.gate.used)}<small> of ${num(f.gate.issued)}</small></span><span class="l">Guests checked in</span></a>
        <a class="kpi" href="/admin/income"><span class="v">${pesoShort(f.otherIncome)}</span><span class="l">Donations and sponsors</span></a>
      </div>
      <section class="card"><h2>Ticket sales per day</h2>${dailySales(f.daily)}</section>
      <section class="card"><h2>Seats by ticket type</h2><div class="meters">${f.types.map((t) => html`<div><div class="between"><span>${t.name}${t.active ? '' : ' (not on sale)'}</span><b>${num(t.sold)} of ${num(t.capacity)}</b></div>${meter(t.sold, t.capacity, { label: `${t.sold} of ${t.capacity} sold` })}<small>${t.held ? `${num(t.held)} held, ` : ''}${num(t.available)} left at ${pesoShort(t.price)}</small></div>`)}</div></section>
    </div>
    <section class="card"><div class="between"><h2>Latest orders</h2><a href="/admin/orders">See all orders</a></div>
      ${recent.length ? html`<ul class="rows">${recent.map((o) => html`<li><a href="/admin/orders/${o.id}"><span><b>${o.buyer_name}</b><small>${o.ref}, ${plural(o.qty, 'ticket')}, ${fmtDateTime(o.created_at)}</small></span><span class="end"><b>${peso(o.total)}</b>${orderBadge(o)}</span></a></li>`)}</ul>` : html`<p class="empty">No orders yet. ${C.salesState(ev).state === 'open' ? html`Share this page with buyers: <a href="/event/${ev.id}">public ticket page</a>` : ''}</p>`}</section>`, { active: 'home' });
});
router.post('/admin/setup/hide', need('setup'), (req, res) => { settings.markStep('hidden'); res.done('/admin'); });

// ---------- own password ----------
router.get('/admin/account', (req, res) => res.page('Change my password', html`<h1>Change my password</h1><p class="sub">${req.user.name} (${req.user.username}), ${ROLES[req.user.role].label}</p>
  ${auth.passwordFromHost(req.user) ? html`<div class="card"><p>This password comes from <code>ADMIN_PASSWORD</code> in your hosting settings. Change it there, then restart the site.</p></div>`
    : html`<form class="card" method="post" action="/admin/account" data-ajax><label for="c">Current password</label><input id="c" name="current" type="password" required autocomplete="current-password">
    <label for="n">New password, at least 10 characters</label><input id="n" name="next" type="password" required minlength="10" autocomplete="new-password"><p class="err" role="alert"></p><p><button class="btn">Change password</button></p></form>`}`, { narrow: true }));
router.post('/admin/account', (req, res) => {
  auth.changeOwnPassword(req.user, req.body.current, req.body.next);
  res.done('/admin/login', 'ok', 'Password changed. Log in with the new one.');
});

// ---------- guide: one printable page per role ----------
const GUIDE = {
  cashier: ['Cashier', 'Selling at the booth and receiving cash', [
    ['Before you start', 'Open <b>Cash count</b> and enter the change money in your cash box.'],
    ['Sell to a walk-in', 'Open <b>Sell</b>. Tap + for each ticket, choose Cash or GCash, and enter what the buyer hands you. The screen shows the change to give.'],
    ['Give the ticket', 'Let the buyer take a photo of the QR codes on your screen. If they are walking in right now, tick <b>Let them in now</b> instead.'],
    ['Buyer already has an order number', 'Open <b>Orders</b>, search the number or name, then tap <b>Receive cash</b>. Their tickets appear on their own phone.'],
    ['Buyer pays by GCash', 'Look at the receipt on their phone and type its reference number. Finance checks later that the money arrived.'],
    ['When you finish', 'Open <b>Cash count</b>, enter how many of each bill and coin you have, then hand the cash to finance. If it doesn’t match, count again before writing a reason.'],
    ['Made a mistake?', 'You can’t undo a sale. Call an admin.']]],
  gate: ['Gate', 'Letting guests in', [
    ['Before gates open', 'Open <b>Gate</b> on your phone while you still have internet, and allow the camera. The phone saves the guest list, so it keeps working if the signal drops.'],
    ['Scan', 'Point the camera at the QR code. <b>Green</b>: let one person in. <b>Red</b>: stop and read the reason.'],
    ['Already used', 'Someone came in with this ticket. Check the time shown, then send the guest to the booth.'],
    ['Code won’t scan', 'Ask the guest to turn up their screen’s brightness, or type the 10-character code under the QR.'],
    ['No ticket to show', 'Search their name, mobile or order number. Check an ID before letting them in.'],
    ['Orange bar on top', 'You are offline. Keep scanning. Keep the page open until the bar disappears, so your scans are sent.'],
    ['Wrong tap', 'Tap <b>Undo</b> right after the scan.']]],
  finance: ['Finance', 'Checking and recording the money', [
    ['GCash and bank payments', 'Open <b>Orders, Payments to check</b>. Look up each reference number <b>in the GCash app or bank statement</b>, not on the screenshot. Found it? Type its last 4 digits to confirm. Tickets go out right away.'],
    ['Not found', 'Choose <b>Not found</b> and say why. The buyer sees the reason and can send the right number.'],
    ['Donations and sponsors', 'Record each one under <b>Money, Income</b> with the receipt number.'],
    ['Expenses', 'Record each one under <b>Money, Expenses</b> with a photo of the receipt. An admin approves it. Mark it as paid when the money goes out.'],
    ['Cash from cashiers', 'Count it in front of the cashier, then tap <b>Receive</b> under <b>Money, Cash counts</b>.'],
    ['The report', 'Open <b>Report</b>. The cross-checks at the top should all be green before the books are closed. Download the Excel file for the bookkeeper, or print it for signing.']]],
  admin: ['Admin', 'Running the concert', [
    ['Set up', 'Fill in the concert, ticket types and payment details under <b>Set up</b>, then tick <b>Open ticket sales</b>.'],
    ['Give everyone their own account', 'Add each volunteer under <b>Set up, Staff</b>. Never share one login: the report shows who received which cash.'],
    ['Approve expenses', 'Review them under <b>Money, Expenses</b>. You can’t approve one you recorded yourself, unless you are the only admin.'],
    ['Refund', 'Open the order and choose <b>Refund</b>. The tickets stop working at once. PayMongo payments go back automatically; return cash and GCash yourself.'],
    ['Complimentary tickets', 'Open <b>Sell</b> and choose <b>Free</b>. Say who they are for.'],
    ['Before the event', 'Download a backup, and print the guest list from the <b>Gate</b> page in case the internet fails.'],
    ['After the event', 'Finish the cash counts, payments and expenses, then <b>Close the books</b> on the Report page. After that nothing can change unless you reopen them, and that is logged.']]],
};
router.get('/admin/guide', (req, res) => {
  const mine = req.user.role, order = mine === 'admin' ? ['admin', 'finance', 'cashier', 'gate'] : [mine];
  res.page('How to use this', html`<div class="title"><div><h1>How to use this</h1><p class="sub">${mine === 'admin' ? 'One page per role. Print them for your volunteers.' : ROLES[mine].does + '.'}</p></div><button type="button" class="btn ghost small noprint" data-print>${icon('print', 16)} Print</button></div>
    ${order.map((r) => html`<section class="card guide"><h2>${GUIDE[r][0]}: ${GUIDE[r][1].toLowerCase()}</h2><dl>${GUIDE[r][2].map(([t, d]) => html`<dt>${t}</dt><dd>${raw(d)}</dd>`)}</dl></section>`)}`, { narrow: true });
});

module.exports = { router, need, saleBadge };
