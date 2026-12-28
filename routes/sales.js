// Selling at the booth, orders, and checking GCash / bank payments.
const express = require('express');
const { UserError } = require('../lib/db');
const { history } = require('../lib/audit');
const C = require('../lib/catalog');
const O = require('../lib/orders');
const S = require('../lib/shifts');
const pay = require('../lib/checkout');
const email = require('../lib/email');
const files = require('../lib/files');
const settings = require('../lib/settings');
const { can, nameOf } = require('../lib/auth');
const { html, peso, pesoShort, plural, num, fmtDateTime, fmtTime, METHOD, orderBadge, clean, centavos } = require('../views/html');
const { icon } = require('../views/icons');
const { need } = require('./staff');
const { baseUrl, stepper, ticketCard, readQuantities } = require('./public');

const router = express.Router();
const closedNote = (ev) => (ev.locked_at ? html`<div class="notice">${icon('lock')}<span><strong>The books for this concert are closed.</strong> Nothing here can change unless an admin reopens them.</span></div>` : '');

// ---------- sell at the door ----------
router.get('/admin/sell', need('sell'), (req, res) => {
  const ev = req.event;
  O.expireOrders();
  const types = C.typesOnSale(ev.id), shift = S.openShift(ev.id, req.user.username), box = shift && S.withTotals(shift), admin = req.user.role === 'admin';
  const left = types.reduce((s, t) => s + t.available, 0);
  const recent = O.listOrders(ev.id, { status: 'paid', limit: 40 }).rows.filter((o) => o.received_by === req.user.username).slice(0, 5);
  res.page('Sell tickets', html`<div class="title"><div><h1>Sell tickets</h1><p class="sub">${ev.name}</p></div>
      <a class="box" href="/admin/cash">${icon('cash', 18)}<span>In your cash box<b>${peso(box ? box.due : 0)}</b></span></a></div>${closedNote(ev)}
    ${ev.locked_at ? '' : !left ? html`<div class="card empty"><p>Every seat is sold or reserved. Unpaid reservations are released when their time runs out.</p><p><a class="btn ghost small" href="/admin/orders?status=pending">See unpaid orders</a></p></div>` : html`<form class="card sell" method="post" action="/admin/sell" data-ajax data-sell>
      <input type="hidden" name="event" value="${ev.id}">
      ${types.map((t) => html`<div class="tier ${!t.available && 'soldout'}"><div class="info"><div class="name">${t.name}</div><div class="left">${t.available ? `${num(t.available)} left` : 'Sold out'}</div></div><div class="price">${t.price ? pesoShort(t.price) : 'Free'}</div>${t.available ? stepper(t, Math.min(O.MAX_AT_DOOR, t.available)) : ''}</div>`)}
      <div class="seg" role="radiogroup" aria-label="How is the buyer paying?">
        <label><input type="radio" name="method" value="cash" checked><span>${icon('cash', 18)} Cash</span></label>
        <label><input type="radio" name="method" value="transfer"><span>${icon('phone', 18)} GCash</span></label>
        ${admin ? html`<label><input type="radio" name="method" value="comp"><span>${icon('heart', 18)} Free</span></label>` : ''}</div>
      <div data-for="cash" class="panel"><label for="given">Cash the buyer gives you</label><input id="given" name="given" inputmode="decimal" autocomplete="off" placeholder="0" data-given>
        <div class="quick" data-quick></div><p class="change" data-change aria-live="polite"></p></div>
      <div data-for="transfer" class="panel" hidden>${settings.get('transfer_details') ? html`<p class="details">${settings.get('transfer_details')}</p>` : ''}
        <label for="sref">Reference number on the buyer’s receipt</label><input id="sref" name="ref" maxlength="40" autocomplete="off"><small class="hint">Look at the receipt in the buyer’s own app. Finance checks later that the money arrived.</small></div>
      ${admin ? html`<div data-for="comp" class="panel" hidden><label for="why">Who are these free tickets for?</label><input id="why" name="reason" maxlength="120" placeholder="For example: choir members, sponsor guests"></div>` : ''}
      <details class="fold"><summary>Add the buyer’s name and mobile</summary><div class="row"><div><label for="bn">Name</label><input id="bn" name="buyer_name" maxlength="80" autocomplete="off"></div>
        <div><label for="bm">Mobile number</label><input id="bm" name="mobile" maxlength="20" inputmode="tel" autocomplete="off"><small class="hint">With a mobile number they can open their tickets on their own phone.</small></div></div></details>
      <label class="tick"><input type="checkbox" name="admit" value="1"><span>Let them in now<small>For guests who go straight in. Their tickets are marked as used.</small></span></label>
      <p class="err" role="alert"></p><button class="btn block" data-total disabled>Choose tickets first</button></form>`}
    ${recent.length ? html`<section class="card"><h2>Your last sales</h2><ul class="rows">${recent.map((o) => html`<li><a href="/admin/sell/done/${o.id}"><span><b>${plural(o.qty, 'ticket')}</b><small>${o.ref}, ${fmtTime(o.paid_at)}, ${o.buyer_name}</small></span><span class="end"><b>${peso(o.total)}</b></span></a></li>`)}</ul></section>` : ''}`,
  { active: 'sell', narrow: true, scripts: ['/sell.js'] });
});

router.post('/admin/sell', need('sell'), (req, res) => {
  const b = req.body, mobile = clean(b.mobile, 20), m = O.cleanMobile(mobile);
  if (mobile && !m) throw new UserError('Enter an 11-digit mobile number, or leave it blank.');
  const o = O.sellAtDoor({ eventId: Number(b.event), quantities: readQuantities(b), buyerName: clean(b.buyer_name, 80), mobile: m, method: String(b.method), ref: b.ref, reason: clean(b.reason, 120), admit: b.admit === '1' }, req.user);
  const total = O.getOrder(o.id).total, given = centavos(b.given);
  res.done(`/admin/sell/done/${o.id}`, 'ok', given > total && b.method === 'cash' ? `Sold. Give ${peso(given - total)} change.` : 'Sold.');
});

router.get('/admin/sell/done/:id', need('sell'), async (req, res) => {
  const o = O.byId(req.params.id);
  if (!o || o.status !== 'paid') return res.redirect('/admin/sell');
  const inside = o.tickets.every((t) => t.status === 'used');
  const cards = inside ? '' : await Promise.all(o.tickets.map((t, i) => ticketCard(req, t, { event: o, name: o.buyer_name, nth: i + 1, of: o.tickets.length, share: false })));
  res.page('Sale ' + o.ref, html`<div class="title"><div><h1>${plural(o.qty, 'ticket')}, ${peso(o.total)}</h1><p class="sub">Order ${o.ref}, ${METHOD[o.payment_method].toLowerCase()}, ${fmtDateTime(o.paid_at)}</p></div></div>
    <div class="toolbar noprint"><a class="btn" href="/admin/sell">${icon('plus', 18)} Next sale</a>${inside ? '' : html`<button type="button" class="btn ghost" data-print>${icon('print', 18)} Print tickets</button>`}</div>
    ${inside ? html`<div class="card"><p>Already let in. No QR code is needed.</p></div>` : html`<p class="noprint">Let the buyer take a photo of ${o.qty === 1 ? 'this ticket' : 'each ticket'}${o.mobile ? html`. They can also open “Find my tickets” with <strong>${o.ref}</strong> and their mobile number` : ''}.</p>${cards}`}`, { active: 'sell', narrow: true });
});

// ---------- orders ----------
const FILTER_NAMES = [['', 'All'], ['pending', 'Unpaid'], ['check', 'To check'], ['paid', 'Paid'], ['refunded', 'Refunded'], ['cancelled', 'Cancelled']];
router.get('/admin/orders', need('orders'), (req, res) => {
  const ev = req.event, status = FILTER_NAMES.some(([k]) => k === req.query.status) ? req.query.status : '', search = clean(req.query.q, 40), page = Math.max(1, parseInt(req.query.page, 10) || 1);
  O.expireOrders();
  const list = O.listOrders(ev.id, { status, search, page }), n = O.countByStatus(ev.id), bulk = status === 'pending' && can(req.user, 'cancel') && !ev.locked_at;
  const link = (o) => { const u = new URLSearchParams(Object.entries({ status, q: search, page, ...o }).filter(([k, v]) => v && !(k === 'page' && v === 1))); return '/admin/orders' + (u.size ? '?' + u : ''); };
  res.page('Orders', html`<h1 class="${can(req.user, 'verify') && 'vh'}">Orders</h1>
    <form class="searchbar" method="get" action="/admin/orders" role="search"><input type="hidden" name="status" value="${status}"><label class="vh" for="q">Search orders</label>${icon('search')}<input id="q" name="q" type="search" value="${search}" placeholder="Order number, name, mobile or reference"><button class="btn small">Search</button></form>
    <nav class="chips" aria-label="Show">${FILTER_NAMES.filter(([k]) => k !== 'check' || n.check).map(([k, label]) => html`<a href="${link({ status: k, page: 1 })}" class="${k === status && 'on'}">${label} <b>${num(n[k || 'all'])}</b></a>`)}</nav>
    <div class="card">${list.rows.length ? html`${bulk ? html`<form id="bulk" class="bulk" method="post" action="/admin/orders/cancel" data-ajax data-confirm="Cancel the ticked orders? Their seats go back on sale."><label class="tick slim"><input type="checkbox" data-tick-all><span>Tick all on this page</span></label><button class="btn small ghost">Cancel ticked orders</button><p class="err" role="alert"></p></form>` : ''}<table class="stack orders"><thead><tr><th>Order</th><th>Buyer</th><th class="num">Tickets</th><th class="num">Total</th><th>Payment</th><th>Status</th><th><span class="vh">Action</span></th></tr></thead>
      <tbody>${list.rows.map((o) => html`<tr><td data-label="Order">${bulk ? html`<input type="checkbox" name="id" value="${o.id}" form="bulk" aria-label="Tick ${o.ref}">` : ''}<a href="/admin/orders/${o.id}"><b>${o.ref}</b></a><small>${fmtDateTime(o.created_at)}</small></td>
        <td data-label="Buyer">${o.buyer_name}<small>${o.mobile || 'At the booth'}</small></td><td class="num" data-label="Tickets">${o.qty}</td><td class="num" data-label="Total">${peso(o.total)}</td>
        <td data-label="Payment">${{ online: 'Online', transfer: 'GCash / bank', cash: 'Cash', free: 'Free', comp: 'Complimentary' }[o.payment_method]}</td><td data-label="Status">${orderBadge(o)}</td>
        <td class="act">${o.status === 'pending' && o.payment_method === 'cash' && can(req.user, 'cash') && !ev.locked_at ? html`<form method="post" action="/admin/orders/${o.id}/cash" data-ajax data-confirm="Did you receive ${peso(o.total)} in cash from ${o.buyer_name}?"><button class="btn small">Receive cash</button><p class="err" role="alert"></p></form>` : html`<a class="btn small ghost" href="/admin/orders/${o.id}">Open</a>`}</td></tr>`)}</tbody></table>
      <div class="pager"><span>${plural(list.total, 'order')}${list.pages > 1 ? `, page ${page} of ${list.pages}` : ''}</span>${page > 1 ? html`<a class="btn small ghost" href="${link({ page: page - 1 })}">Newer</a>` : ''}${page < list.pages ? html`<a class="btn small ghost" href="${link({ page: page + 1 })}">Older</a>` : ''}</div>`
      : html`<p class="empty">${search || status ? html`Nothing matches. <a href="/admin/orders">Show all orders</a>` : 'No orders yet.'}</p>`}</div>`, { active: 'orders', tab: '/admin/orders' });
});

router.get('/admin/orders/:id', need('orders'), (req, res) => {
  O.expireOrders();
  const o = O.byId(req.params.id);
  if (!o) return res.notFound('Order not found');
  const u = req.user, open = !o.locked_at, used = o.tickets.filter((t) => t.status === 'used').length, proof = files.fileInfo(o.proof_file);
  const noMoney = !o.total || (o.payment_method === 'transfer' && o.proof_status === 'rejected');
  const gateway = o.payment_method === 'online' && /^pay_/.test(o.payment_ref || '');
  const rows = [['Buyer', o.buyer_name], ['Mobile', o.mobile], ['Email', o.email], [settings.get('address_label'), o.address], ['Payment', METHOD[o.payment_method]], ['Reference no.', o.payment_ref], ['Received by', o.payment_method === 'cash' || o.channel === 'door' ? nameOf(o.received_by) : ''],
    ['Confirmed by', o.verified_by && `${nameOf(o.verified_by)}, ${fmtDateTime(o.verified_at)}`], ['PayMongo fee', o.gateway_fee ? peso(o.gateway_fee) : ''], ['Ordered', fmtDateTime(o.created_at)], ['Paid', fmtDateTime(o.paid_at)], ['Held until', o.status === 'pending' ? fmtDateTime(o.expires_at) : ''], ['Note', o.note]].filter(([, v]) => v);
  res.page('Order ' + o.ref, html`<p class="crumb"><a href="/admin/orders">Orders</a></p><div class="title"><div><h1>${o.ref} ${orderBadge(o)}</h1><p class="sub">${plural(o.qty, 'ticket')}, ${peso(o.total)}</p></div>
      <div class="toolbar"><a class="btn ghost small" href="/order/${o.token}" target="_blank">${icon('open', 16)} Buyer’s page</a></div></div>
    ${o.flag ? html`<div class="notice bad">${icon('alert')}<div><strong>${o.flag}.</strong>${can(u, 'refund') ? html`<form method="post" action="/admin/orders/${o.id}/sorted" data-ajax class="inline-form"><label class="vh" for="fx">What did you do about it?</label><input id="fx" name="note" required maxlength="160" placeholder="What did you do about it?"><button class="btn small">Mark as sorted out</button><p class="err" role="alert"></p></form>` : html`<p>An admin has to sort this out.</p>`}</div></div>` : ''}
    <div class="two"><section class="card"><h2>Details</h2><dl class="pairs">${rows.map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>
        <table><tr><th>Ticket</th><th class="num">Amount</th></tr>${o.items.map((i) => html`<tr><td>${i.qty} × ${i.name}</td><td class="num">${peso(i.qty * i.unit_price)}</td></tr>`)}<tr class="total"><td>Total</td><td class="num">${peso(o.total)}</td></tr></table>
        ${proof && can(u, 'verify') ? html`<p><a href="/admin/files/${proof.id}" target="_blank">See the receipt picture</a></p>` : ''}</section>
      <div>${o.status === 'pending' && open ? html`<section class="card"><h2>What do you want to do?</h2>
          ${o.proof_status === 'submitted' ? html`<p>The buyer sent a GCash or bank payment.</p>${can(u, 'verify') ? html`<p><a class="btn" href="/admin/payments">Check the payment</a></p>` : html`<p class="sub">Finance is checking it.</p>`}`
            : html`${can(u, 'cash') ? html`<form method="post" action="/admin/orders/${o.id}/cash" data-ajax data-confirm="Did you receive ${peso(o.total)} in cash from ${o.buyer_name}?"><button class="btn block">Receive ${peso(o.total)} cash</button><p class="err" role="alert"></p></form>` : ''}
            ${can(u, 'cancel') ? html`<form method="post" action="/admin/orders/${o.id}/cancel" data-ajax data-confirm="Cancel ${o.ref}? Its seats go back on sale."><button class="btn ghost block">Cancel this order</button><p class="err" role="alert"></p></form>` : ''}`}</section>` : ''}
        ${o.status === 'paid' && can(u, 'refund') && open ? html`<section class="card"><h2>${noMoney ? 'Cancel these tickets' : 'Refund'}</h2>${used ? html`<p>${plural(used, 'ticket')} from this order already went through the gate, so it can’t be ${noMoney ? 'cancelled' : 'refunded'}.</p>`
          : html`<form method="post" action="/admin/orders/${o.id}/refund" data-ajax data-confirm="${noMoney ? `Cancel the tickets of ${o.ref}?` : `Refund ${peso(o.total)} to ${o.buyer_name}?`} The tickets stop working right away.">
            <label for="rr">Reason</label><input id="rr" name="reason" required maxlength="160">${noMoney ? html`<p class="sub">No money was received for this order, so there is nothing to return.</p>` : gateway ? html`<p class="sub">PayMongo sends the money back to the buyer. Its fee is not returned to you.</p>`
              : html`<label for="rv">How are you returning the money?</label><select id="rv" name="via"><option value="cash">Cash</option><option value="transfer" ${o.payment_method === 'transfer' && 'selected'}>GCash / bank</option></select>`}
            <p class="err" role="alert"></p><button class="btn ghost danger block">${noMoney ? 'Cancel tickets' : `Refund ${peso(o.total)}`}</button></form>`}</section>` : ''}
        ${o.tickets.length ? html`<section class="card"><h2>Tickets</h2><ul class="rows">${o.tickets.map((t) => html`<li><span><b class="code">${t.code}</b><small>${t.name}${t.checked_in_at ? `, came in ${fmtDateTime(t.checked_in_at)}` : ''}</small></span><span class="end">${html`<span class="badge ${t.status}">${{ valid: 'Valid', used: 'Used', void: 'Cancelled' }[t.status]}</span>`}</span></li>`)}</ul>
          <div class="toolbar">${o.status === 'paid' ? html`<a class="btn ghost small" href="/order/${o.token}" target="_blank">${icon('print', 16)} Open to print</a>` : ''}${o.status === 'paid' && o.email && email.enabled() ? html`<form method="post" action="/admin/orders/${o.id}/email" data-ajax><button class="btn ghost small">Email again</button></form>` : ''}</div></section>` : ''}
        ${can(u, 'log') ? html`<section class="card"><h2>History</h2>${(() => { const h = history('order', o.id); return h.length ? html`<ul class="log">${h.map((l) => html`<li><span>${l.summary}</span><small>${nameOf(l.username)}, ${fmtDateTime(l.at)}</small></li>`)}</ul>` : html`<p class="sub">Nothing recorded.</p>`; })()}</section>` : ''}</div></div>`, { active: 'orders', tab: '/admin/orders' });
});

// Several unpaid orders at once, for example after someone reserved seats as a prank.
router.post('/admin/orders/cancel', need('cancel'), async (req, res) => {
  const ids = [].concat(req.body.id || []).map(Number).filter(Boolean).slice(0, 100), left = [];
  if (!ids.length) throw new UserError('Tick the orders you want to cancel.');
  for (const id of ids) {
    const o = O.byId(id);
    try { if (!o || (await pay.closePaymentPage(o))) throw new UserError('paid'); O.cancelOrder(id, req.user); }
    catch (e) { if (!(e instanceof UserError) && !e.gateway) throw e; left.push(o?.ref); }
  }
  const n = ids.length - left.length;
  res.done('/admin/orders?status=pending', left.length ? 'error' : 'ok', `${plural(n, 'order')} cancelled.${left.length ? ` Not cancelled, because a payment may be on its way: ${left.join(', ')}.` : ''}`);
});

const theOrder = (req) => { const o = O.byId(req.params.id); if (!o) throw new UserError('Order not found.'); return o; };
router.post('/admin/orders/:id/cash', need('cash'), async (req, res) => {
  const o = theOrder(req);
  if (await pay.closePaymentPage(o)) throw new UserError('This order was just paid online, so don’t take the cash.');
  O.receiveCash(o.id, req.user);
  email.ticketsReady(o.id, baseUrl(req));
  res.done(`/admin/orders/${o.id}`, 'ok', `Received ${peso(o.total)} from ${o.buyer_name}. The tickets are ready.`);
});
router.post('/admin/orders/:id/cancel', need('cancel'), async (req, res) => {
  const o = theOrder(req);
  if (await pay.closePaymentPage(o)) throw new UserError('This order was just paid online, so it was not cancelled.');
  O.cancelOrder(o.id, req.user);
  res.done(`/admin/orders/${o.id}`, 'ok', 'Order cancelled. Its seats are back on sale.');
});
router.post('/admin/orders/:id/refund', need('refund'), async (req, res) => {
  const o = O.startRefund(theOrder(req).id, { reason: clean(req.body.reason, 160), via: req.body.via }, req.user);
  const to = `/admin/orders/${o.id}`;
  if (o.noMoney) return res.done(to, 'ok', 'Tickets cancelled.');
  if (!o.viaGateway) return res.done(to, 'ok', `Tickets cancelled. Now return ${peso(o.total)} to ${o.buyer_name}.`);
  const outcome = await pay.sendRefund(o);
  if (outcome === 'refused') throw new UserError('PayMongo did not accept the refund, so the order stays paid and its tickets still work. Check your PayMongo balance and try again.');
  res.done(to, outcome === 'sent' ? 'ok' : 'error', outcome === 'sent' ? 'Refund sent through PayMongo. The tickets are cancelled.' : 'PayMongo did not answer. The tickets are cancelled. Check in PayMongo that the refund went out.');
});
router.post('/admin/orders/:id/sorted', need('refund'), (req, res) => {
  O.clearFlag(theOrder(req).id, clean(req.body.note, 160), req.user);
  res.done(`/admin/orders/${req.params.id}`, 'ok', 'Marked as sorted out.');
});
router.post('/admin/orders/:id/email', need('orders'), async (req, res) => {
  const ok = await email.ticketsReady(theOrder(req).id, baseUrl(req));
  res.done(`/admin/orders/${req.params.id}`, ok ? 'ok' : 'error', ok ? 'Email sent.' : 'The email could not be sent.');
});

// ---------- payments to check ----------
router.get('/admin/payments', need('verify'), (req, res) => {
  const ev = req.event, list = O.toCheck(ev.id);
  res.page('Payments to check', html`<h1 class="vh">Payments to check</h1>${closedNote(ev)}
    ${list.length ? html`<p class="sub">Look up each reference number in your GCash app or bank statement. Don’t rely on the picture: screenshots can be edited.</p>
      <div class="checks">${list.map((o) => { const pic = files.fileInfo(o.proof_file), door = o.status === 'paid'; return html`<section class="card check"><div class="amount"><b>${peso(o.total)}</b><span>${o.buyer_name}</span></div>
        <dl class="pairs"><div><dt>Reference no.</dt><dd class="ref">${o.payment_ref}</dd></div><div><dt>Order</dt><dd><a href="/admin/orders/${o.id}">${o.ref}</a>, ${plural(o.qty, 'ticket')}</dd></div><div><dt>Sent</dt><dd>${fmtDateTime(o.proof_at)}</dd></div>${door ? html`<div><dt>Sold by</dt><dd>${nameOf(o.received_by)}, at the booth. Tickets were already given.</dd></div>` : ''}</dl>
        ${pic ? html`<a class="thumb" href="/admin/files/${pic.id}" target="_blank"><img src="/admin/files/${pic.id}" alt="Receipt sent by ${o.buyer_name}" loading="lazy"></a>` : html`<p class="sub">No picture was sent.</p>`}
        ${ev.locked_at ? '' : html`<form method="post" action="/admin/payments/${o.id}/confirm" data-ajax class="inline-form"><label for="l${o.id}">Found it? Type the last 4 characters of its reference number</label><input id="l${o.id}" name="last4" required maxlength="4" minlength="4" autocomplete="off" inputmode="text" class="code"><button class="btn">Confirm</button><p class="err" role="alert"></p></form>
        <details class="fold"><summary>Not found</summary><form method="post" action="/admin/payments/${o.id}/reject" data-ajax class="inline-form"><label for="n${o.id}">${door ? 'What did you find?' : 'What should the buyer know?'}</label><input id="n${o.id}" name="reason" required maxlength="200" placeholder="${door ? 'For example: no payment with this number' : 'For example: we received ₱400 instead of ₱500'}"><button class="btn ghost">${door ? 'Report to admin' : 'Tell the buyer'}</button><p class="err" role="alert"></p></form></details>`}</section>`; })}</div>`
      : html`<div class="card empty"><p>${icon('check', 28)}</p><p>No payments to check.</p>${O.transferOn() ? '' : can(req.user, 'setup') ? html`<p class="sub">Buyers can’t pay by GCash or bank transfer yet. <a href="/admin/settings#pay">Add your account details</a></p>` : ''}</div>`}`, { active: 'orders', tab: '/admin/payments' });
});
router.post('/admin/payments/:id/confirm', need('verify'), (req, res) => {
  const o = O.confirmTransfer(theOrder(req).id, { last4: req.body.last4 }, req.user);
  if (o.status === 'pending') email.ticketsReady(o.id, baseUrl(req));
  res.done('/admin/payments', 'ok', `Confirmed ${peso(o.total)} for ${o.ref}.${o.status === 'pending' ? ' The buyer’s tickets are ready.' : ''}`);
});
router.post('/admin/payments/:id/reject', need('verify'), (req, res) => {
  const reason = clean(req.body.reason, 200), o = O.rejectTransfer(theOrder(req).id, reason, req.user);
  if (o.status === 'pending') email.paymentNotFound(o.id, reason, baseUrl(req));
  res.done('/admin/payments', 'ok', o.status === 'pending' ? `The buyer of ${o.ref} can now send the right reference number.` : `${o.ref} is now on the admin’s list.`);
});

module.exports = { router, closedNote };
