// What buyers see: concert page, order, tickets, "Find my tickets", privacy and refund pages.
const express = require('express');
const QRCode = require('qrcode');
const { PUBLIC_URL } = require('../lib/config');
const { UserError, q } = require('../lib/db');
const { BUYER } = require('../lib/audit');
const settings = require('../lib/settings');
const C = require('../lib/catalog');
const O = require('../lib/orders');
const PM = require('../lib/paymongo');
const pay = require('../lib/checkout');
const email = require('../lib/email');
const files = require('../lib/files');
const { can } = require('../lib/auth');
const { limit, hit, visitor } = require('../lib/limits');
const { html, peso, pesoShort, plural, fmtDateTime, fmtEventDate, fmtLocalWhen, METHOD, badge, orderBadge, clean } = require('../views/html');
const { icon } = require('../views/icons');

const router = express.Router();
const baseUrl = (req) => PUBLIC_URL || `${req.protocol}://${req.get('host')}`;

// ---------- pieces ----------
const facts = (ev) => html`<ul class="facts"><li>${icon('calendar')}<span>${fmtEventDate(ev.event_date)}</span></li><li>${icon('pin')}<span>${ev.venue}</span></li>
  ${ev.purpose ? html`<li>${icon('heart')}<span>Proceeds go to: ${ev.purpose}</span></li>` : ''}</ul>`;
const poster = (ev) => { const f = files.fileInfo(ev.poster_id); return f ? html`<img class="poster" src="/files/${f.token}" alt="Poster for ${ev.name}">` : ''; };
const stepper = (t, max) => html`<div class="stepper"><button type="button" data-step="-1" aria-label="One less ${t.name}">${icon('minus', 18)}</button>
  <input type="number" name="qty_${t.id}" value="0" min="0" max="${max}" inputmode="numeric" data-price="${t.price}" aria-label="Number of ${t.name} tickets">
  <button type="button" data-step="1" aria-label="One more ${t.name}">${icon('plus', 18)}</button></div>`;
const seatsLeft = (t) => (!t.available ? 'Sold out' : t.available <= 20 ? `Only ${t.available} left` : `${t.available.toLocaleString('en-PH')} left`);

const WALLETS = { gcash: 'GCash', paymaya: 'Maya', card: 'card', qrph: 'QR Ph', grab_pay: 'GrabPay', shopee_pay: 'ShopeePay', billease: 'BillEase', dob: 'online banking', dob_ubp: 'UnionBank' };
const walletNames = () => { const n = PM.methods().map((m) => WALLETS[m] || m); return n.length > 1 ? n.slice(0, -1).join(', ') + ' or ' + n[n.length - 1] : n[0]; };
// "for 48 hours", or until the concert when that comes first.
const holdWords = (ev) => (C.manila(ev.event_date) - Date.now() < 48 * 3600e3 ? 'until the concert starts' : 'for 48 hours');
const PAY = {
  online: { label: 'Pay online now', small: () => `${PM.enabled() ? walletNames() : 'GCash or another e-wallet'}. Your tickets appear right away. Finish paying within ${O.HOLD_MINUTES.online} minutes.` },
  transfer: { label: 'Send to our GCash or bank account', small: (ev) => `We hold your seats ${holdWords(ev)}. Your tickets appear once we have confirmed the payment.` },
  cash: { label: () => `Pay cash at ${settings.get('cash_place')}`, small: (ev) => `We hold your seats ${holdWords(ev)}. Bring your order number.` },
};
const payLabel = (m) => (typeof PAY[m].label === 'function' ? PAY[m].label() : PAY[m].label);

// ---------- concerts ----------
router.get('/', (req, res) => {
  const events = C.onSaleNow();
  if (events.length === 1) return res.redirect('/event/' + events[0].id);
  res.page('Concerts', html`<h1>Upcoming concerts</h1>
    ${events.map((ev) => { const types = C.typesOnSale(ev.id), left = types.reduce((s, t) => s + t.available, 0); return html`<div class="card event-card">${poster(ev)}<div><h2>${ev.name}</h2>${facts(ev)}
      <p>${types.length ? html`<strong>From ${pesoShort(Math.min(...types.map((t) => t.price)))}</strong>, ${left ? plural(left, 'seat') + ' left' : 'sold out'}` : 'Ticket prices are coming soon.'}</p><a class="btn" href="/event/${ev.id}">${left ? 'Get tickets' : 'See the concert'}</a></div></div>`; })}
    ${events.length ? '' : html`<div class="card empty"><p>No concerts are on sale right now. Please check back soon.</p><p><a href="/find">Find tickets you already bought</a></p></div>`}`);
});

router.get('/event/:id', (req, res) => {
  const ev = C.getEvent(req.params.id), sale = ev && C.salesState(ev);
  // A concert that isn't on sale yet stays private, except to admins who are setting it up.
  if (!ev || (sale.state === 'off' && !can(req.user, 'setup') && !q('SELECT 1 FROM orders WHERE event_id = ? LIMIT 1').get(ev.id))) return res.notFound('This concert isn’t on sale', 'It may have finished, or sales may not have opened yet.');
  O.expireOrders();
  const types = C.typesOnSale(ev.id), left = types.reduce((s, t) => s + t.available, 0), ways = O.waysToPay();
  const tiers = types.map((t) => html`<div class="tier ${!t.available && 'soldout'}"><div class="info"><div class="name">${t.name}</div>
      <div class="left ${t.available && t.available <= 20 && 'few'}">${seatsLeft(t)}</div></div><div class="price">${t.price ? pesoShort(t.price) : 'Free'}</div>${t.available ? stepper(t, Math.min(O.MAX_PER_ORDER, t.available)) : ''}</div>`);
  const closed = { off: 'Tickets for this concert are not on sale.', soon: `Ticket sales open on ${sale.from ? fmtLocalWhen(sale.from) : ''}.`, closed: 'Online ticket sales are closed.', finished: 'This concert is over. Thank you to everyone who came.' }[sale.state]
    || (!types.length ? 'Ticket prices are coming soon.' : !left ? 'All tickets are sold out.' : '');
  const form = html`<form class="wizard card" method="post" action="/event/${ev.id}/order" data-max="${O.MAX_PER_ORDER}">
      <div class="steps" aria-hidden="true"><i class="ln"><b></b></i>
        <button type="button" class="st on" data-go="0" tabindex="-1"><u>1</u>Tickets</button>
        <button type="button" class="st" data-go="1" tabindex="-1"><u>2</u>Your details</button>
        <button type="button" class="st" data-go="2" tabindex="-1"><u>3</u>Review and pay</button></div>
      <div class="vp"><div class="tr">
        <section class="pg" aria-label="Step 1 of 3: Choose your tickets"><h2>Choose your tickets</h2>${tiers}
          <p class="tot">Total: <strong data-total>₱0.00</strong><small>Up to ${O.MAX_PER_ORDER} tickets per order</small></p></section>
        <section class="pg" aria-label="Step 2 of 3: Your details"><h2>Your details</h2>
          <div class="row">
            <div><label for="n">Full name</label><input id="n" name="buyer_name" required maxlength="80" autocomplete="name"></div>
            <div><label for="m">Mobile number</label><input id="m" name="mobile" required inputmode="tel" maxlength="20" autocomplete="tel" placeholder="0917 123 4567" aria-describedby="mh"><small class="hint" id="mh">You need this to find your tickets again.</small></div>
          </div>
          ${email.enabled() ? html`<label for="e">Email <span class="opt">optional</span></label><input id="e" name="email" type="email" maxlength="120" autocomplete="email" aria-describedby="eh"><small class="hint" id="eh">We will send your tickets here too.</small>` : ''}
          ${settings.isOn('ask_address') ? html`<label for="a">${settings.get('address_label')}</label><input id="a" name="address" required maxlength="120" autocomplete="street-address">` : ''}
          <p class="fine">We use your details only for this order. <a href="/privacy" target="_blank">Privacy notice</a></p></section>
        <section class="pg" aria-label="Step 3 of 3: Review and pay"><h2>Review and pay</h2>
          <div class="review" data-review></div>
          <div data-pay><h2>How will you pay?</h2>
          ${ways.map((m, i) => html`<label class="radio"><input type="radio" name="payment_method" value="${m}" ${!i && 'checked'}><span><strong>${payLabel(m)}</strong><small>${PAY[m].small(ev)}</small></span></label>`)}</div>
          ${settings.get('refund_policy') ? html`<p class="fine">By ordering you agree to the <a href="/refunds" target="_blank">refund policy</a>.</p>` : ''}</section>
      </div></div>
      <p class="werr" role="alert"></p>
      <div class="ft"><button type="button" class="btn ghost bk">Back</button>
        <button type="button" class="btn nx">Next</button>
        <span class="gw"><button type="submit" class="btn go" data-s="idle"><i class="g"></i><span class="lab">Place order</span>
          <span class="dots" aria-hidden="true"><b></b><b></b><b></b></span>
          <svg class="ck" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button></span></div>
      <p class="vh" aria-live="polite" data-say></p></form>`;
  const f = files.fileInfo(ev.poster_id), about = `${fmtEventDate(ev.event_date)}, ${ev.venue}. ${ev.description}`.slice(0, 200);
  res.page(ev.name, html`${sale.state === 'off' && can(req.user, 'setup') ? html`<div class="notice">${icon('lock')}<span>Only admins can see this page until you open ticket sales. <a href="/admin/events">Go to set-up</a></span></div>` : ''}
    <div class="hero ${f && 'with-poster'}">${poster(ev)}<div><h1>${ev.name}</h1>${facts(ev)}${ev.description ? html`<p class="about">${ev.description}</p>` : ''}</div></div>
    ${closed ? html`<div class="card closed"><p><strong>${closed}</strong></p><p>Already bought? <a href="/find">Find my tickets</a></p></div>` : form}`, {
    scripts: closed ? [] : ['/wizard.js'],
    head: html`<meta name="description" content="${about}"><meta property="og:type" content="website"><meta property="og:title" content="${ev.name}"><meta property="og:description" content="${about}"><meta property="og:url" content="${baseUrl(req)}/event/${ev.id}">${f ? html`<meta property="og:image" content="${baseUrl(req)}/files/${f.token}">` : ''}`,
  });
});

const readQuantities = (b) => {
  const out = {};
  for (const [k, v] of Object.entries(b)) { const m = /^qty_(\d+)$/.exec(k), n = parseInt(v, 10); if (m && n > 0 && n <= 1000) out[m[1]] = n; }
  return out;
};

router.post('/event/:id/order', limit('order', 150, 10, 'Too many orders from this internet connection. Please wait a few minutes.'), (req, res) => {
  const b = req.body, buyerName = clean(b.buyer_name, 80), mobile = O.cleanMobile(b.mobile), address = clean(b.address);
  if (!buyerName) throw new UserError('Please enter your full name.');
  if (!mobile) throw new UserError('Enter an 11-digit mobile number, like 0917 123 4567.');
  if (settings.isOn('ask_address') && !address) throw new UserError(`Please fill in: ${settings.get('address_label')}.`);
  const mail = email.enabled() ? clean(b.email, 120) : '';
  if (mail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new UserError('That email address doesn’t look right.');
  const quantities = readQuantities(b), seats = Object.values(quantities).reduce((s, n) => s + n, 0);
  if (!hit('seats|' + visitor(req), 400, 60, Math.min(seats, O.MAX_PER_ORDER))) throw new UserError('Too many seats were reserved from this internet connection in the last hour. Try again later, or use mobile data.');
  const o = O.createOrder({ eventId: req.params.id, buyerName, mobile, email: mail, address, method: b.payment_method, quantities });
  if (o.method === 'free') { email.ticketsReady(o.id, baseUrl(req)); return res.done('/order/' + o.token, 'ok', 'Your tickets are ready.'); }
  res.done(o.method === 'online' ? '/pay/' + o.token : '/order/' + o.token);
});

// ---------- one ticket, drawn like a ticket ----------
async function ticketCard(req, t, { event, name, nth, of, share = true }) {
  const link = `${baseUrl(req)}/t/${t.code}`, qr = await QRCode.toDataURL(link, { margin: 1, width: 480, errorCorrectionLevel: 'M' });
  const st = t.status;
  return html`<article class="ticket ${st}" aria-label="Ticket ${nth} of ${of}"><div class="body"><h3>${event.event_name || event.name}</h3>
      <p class="type">${t.name || t.type_name}</p>
      <dl><div><dt>When</dt><dd>${fmtEventDate(event.event_date)}</dd></div><div><dt>Where</dt><dd>${event.venue}</dd></div><div><dt>Name</dt><dd>${name}</dd></div></dl>
      <p class="n">Ticket ${nth} of ${of}${st !== 'valid' ? html` ${badge(st)}` : ''}</p>
      ${share && st === 'valid' && of > 1 ? html`<button type="button" class="btn small ghost noprint" data-share="${link}" data-share-title="Your ticket for ${event.event_name || event.name}">${icon('share', 16)} Send this ticket</button>` : ''}</div>
    <div class="stub"><img src="${qr}" alt="QR code for ticket ${t.code}" width="240" height="240"><b class="code">${t.code}</b></div></article>`;
}

// ---------- order page ----------
function timeline(steps, at) {
  return html`<ol class="progress">${steps.map((s, i) => html`<li class="${i < at ? 'done' : i === at ? 'now' : ''}"><u>${i < at ? icon('check', 16) : i + 1}</u>${s}</li>`)}</ol>`;
}
const STEPS = ['Reserved', 'You pay', 'We check', 'Tickets ready'];
function transferBox(o) {
  const qr = files.fileInfo(settings.get('transfer_qr_id')), details = settings.get('transfer_details').trim();
  if (o.proof_status === 'submitted') return html`<div class="card">${timeline(STEPS, 2)}
    <h2>We are checking your payment</h2><p>Reference number <strong>${o.payment_ref}</strong>, ${peso(o.total)}. Your tickets will appear on this page once we find it in our account. Your seats stay reserved until then.</p></div>`;
  return html`<div class="card">${timeline(STEPS, 1)}
    ${o.proof_status === 'rejected' ? html`<div class="notice bad">${icon('alert')}<span><strong>We could not confirm your payment.</strong> ${o.proof_note}</span></div>` : ''}
    <h2>Send ${peso(o.total)}</h2>
    <div class="payto">${qr ? html`<img src="/files/${qr.token}" alt="QR code to pay us">` : ''}<div>${details ? html`<p class="details">${details}</p>` : ''}
      <p>Send the exact amount before <strong>${fmtDateTime(o.expires_at)}</strong>. If there is space for a message, write <strong>${o.ref}</strong>.</p></div></div>
    <h2>Then tell us the reference number</h2>
    <form method="post" action="/order/${o.token}/transfer" data-ajax>
      <label for="ref">Reference number on your receipt</label><input id="ref" name="ref" required minlength="6" maxlength="40" autocomplete="off" inputmode="text" placeholder="For example 5012 345 678901">
      <div class="photo" data-upload="/order/${o.token}/proof"><span class="lbl">Screenshot of the receipt <span class="opt">optional, but it helps</span></span>
        <label class="btn ghost small">${icon('image', 16)} Choose a picture<input type="file" accept="image/*"></label><span class="state" aria-live="polite"></span><input type="hidden" name="file_id"></div>
      <p class="err" role="alert"></p><button class="btn">Send for checking</button></form></div>`;
}

router.get('/order/:token', limit('order page', 2000, 5), async (req, res) => {
  let o = O.byToken(req.params.token);
  if (!o) return res.notFound('Order not found', 'Check the link, or use “Find my tickets”.');
  // Covers a missed payment notice: if the buyer already paid, pick it up when they open their order.
  if (o.status === 'pending' && o.gateway_open && PM.enabled()) await Promise.race([pay.checkNow(o).catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
  O.expireOrders();
  o = O.byToken(req.params.token);
  const ways = O.waysToPay().filter((m) => m !== o.payment_method), waiting = o.status === 'pending', ev = { event_name: o.event_name, event_date: o.event_date, venue: o.venue };
  const over = C.isOver(o);
  const top = {
    pending: () => (o.payment_method === 'transfer' ? transferBox(o)
      : o.payment_method === 'cash' ? html`<div class="card">${timeline(['Reserved', 'Pay cash', 'Tickets ready'], 1)}<h2>Your seats are reserved</h2><p>Pay <strong>${peso(o.total)}</strong> in cash at <strong>${settings.get('cash_place')}</strong> before <strong>${fmtDateTime(o.expires_at)}</strong>.</p>
          <p class="bigref">Your order number<b>${o.ref}</b></p><p>Your tickets appear on this page as soon as your payment is recorded. After that time, unpaid seats go back on sale.</p></div>`
      : html`<div class="card"><h2>Finish paying</h2><p>Your seats are held until <strong>${fmtDateTime(o.expires_at)}</strong>.</p><p><a class="btn" href="/pay/${o.token}">Pay ${peso(o.total)}</a></p></div>`),
    cancelled: () => html`<div class="card"><h2>This order was cancelled</h2><p>${o.note === 'Not paid in time' ? 'It was not paid in time, so the seats went back on sale.' : 'Its seats went back on sale.'}</p>${over ? '' : html`<p><a class="btn" href="/event/${o.event_id}">Order again</a></p>`}</div>`,
    refunded: () => html`<div class="card"><h2>This order was refunded</h2><p>${peso(o.total)} was returned, and the tickets no longer work at the gate.</p></div>`,
    paid: () => '',
  }[o.status]();
  const tickets = o.status === 'paid' ? await Promise.all(o.tickets.map((t, i) => ticketCard(req, t, { event: ev, name: o.buyer_name, nth: i + 1, of: o.tickets.length }))) : [];
  const other = waiting && o.proof_status !== 'submitted';
  res.page('Order ' + o.ref, html`<h1>${o.status === 'paid' ? (o.tickets.length === 1 ? 'Your ticket' : 'Your tickets') : `Order ${o.ref}`} ${o.status === 'paid' ? '' : o.proof_status === 'submitted' ? badge('check', 'Being checked') : orderBadge(o)}</h1>
    ${o.status === 'paid' ? html`<p class="sub">Show ${o.tickets.length === 1 ? 'this QR code' : 'each QR code'} at the gate. One code lets one person in.</p>
      <div class="toolbar noprint"><button type="button" class="btn ghost small" data-print>${icon('print', 16)} Print</button><a class="btn ghost small" href="/order/${o.token}/calendar.ics">${icon('calendar', 16)} Add to calendar</a></div>${tickets}` : top}
    <div class="card"><h2>Order ${o.ref}</h2><div class="scroll"><table>
      <tr><th>Ticket</th><th class="num">Price</th><th class="num">Amount</th></tr>
      ${o.items.map((i) => html`<tr><td>${i.qty} × ${i.name}</td><td class="num">${peso(i.unit_price)}</td><td class="num">${peso(i.qty * i.unit_price)}</td></tr>`)}
      <tr class="total"><td colspan="2">Total</td><td class="num">${peso(o.total)}</td></tr></table></div>
      <p class="sub">${o.buyer_name}, ${o.mobile}${o.paid_at ? html`<br>${METHOD[o.payment_method]}, ${fmtDateTime(o.paid_at)}` : ''}</p></div>
    ${other && ways.length ? html`<details class="card fold"><summary>Pay another way</summary>${ways.map((m) => html`<form method="post" action="/order/${o.token}/method" data-ajax><input type="hidden" name="method" value="${m}"><button class="radio as-button"><span><strong>${payLabel(m)}</strong><small>${PAY[m].small(o)}</small></span></button><p class="err" role="alert"></p></form>`)}</details>` : ''}
    ${other ? html`<form class="center noprint" method="post" action="/order/${o.token}/cancel" data-ajax data-confirm="Cancel this order? Your seats go back on sale."><button class="link">Cancel this order</button><p class="err" role="alert"></p></form>` : ''}
    <p class="fine center noprint">Keep this page: save the link or take a screenshot. You can also get back here with <a href="/find">Find my tickets</a>.</p>`,
  { narrow: true, personal: true, bodyAttrs: waiting ? html`data-watch="/order/${o.token}/state" data-state="${o.status} ${o.proof_status}"` : '' });
});
router.get('/order/:token/state', limit('order state', 5000, 5), (req, res) => {
  O.expireOrders();
  const o = q('SELECT status, proof_status FROM orders WHERE token = ?').get(req.params.token);
  res.json({ state: o ? `${o.status} ${o.proof_status || ''}` : '' });
});

const orderFor = (req) => { const o = O.byToken(req.params.token); if (!o) throw new UserError('Order not found.'); return o; };
router.post('/order/:token/proof', limit('proof', 200, 30), express.raw({ type: 'image/*', limit: files.MAX_BYTES }), (req, res) => {
  const o = orderFor(req);
  if (o.status !== 'pending' || o.payment_method !== 'transfer') throw new UserError('This order isn’t waiting for a payment.');
  if (!hit('proof|' + o.id, 8, 30)) throw new UserError('That is a lot of pictures. Please wait a few minutes.');
  res.json({ id: files.saveImage(req.body, 'proof', BUYER).id });
});
router.post('/order/:token/transfer', limit('transfer', 200, 30), (req, res) => {
  const o = orderFor(req);
  O.claimTransfer(o.id, { ref: req.body.ref, fileId: files.pickedFile(req.body.file_id, 'proof') });
  res.done('/order/' + o.token, 'ok', 'Thank you. We will check your payment.');
});
router.post('/order/:token/method', limit('method', 200, 30), async (req, res) => {
  const o = orderFor(req), method = String(req.body.method || '');
  if (await pay.closePaymentPage(o)) return res.done('/order/' + o.token, 'ok', 'Your online payment went through. Your tickets are ready.');
  O.changeMethod(o.id, method);
  res.done(method === 'online' ? '/pay/' + o.token : '/order/' + o.token);
});
router.post('/order/:token/cancel', limit('cancel', 200, 30), async (req, res) => {
  const o = orderFor(req);
  if (await pay.closePaymentPage(o)) return res.done('/order/' + o.token, 'ok', 'Your online payment went through, so this order was not cancelled.');
  O.cancelOrder(o.id, BUYER);
  res.done('/order/' + o.token, 'ok', 'Your order was cancelled.');
});

router.get('/order/:token/calendar.ics', (req, res) => {
  const o = orderFor(req), stamp = (d) => d.toISOString().replace(/[-:]|\.\d{3}/g, ''), start = C.manila(o.event_date);
  const text = (s) => String(s).replace(/[\\;,]/g, '\\$&').replace(/\n/g, '\\n');
  res.type('text/calendar').attachment('concert.ics').send(['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//CATS//Concert tickets//EN', 'BEGIN:VEVENT', `UID:${o.ref}@cats`, `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(start)}`, `DTEND:${stamp(new Date(start.getTime() + 3 * 3600e3))}`, `SUMMARY:${text(o.event_name)}`, `LOCATION:${text(o.venue)}`, `DESCRIPTION:${text(`Your tickets: ${baseUrl(req)}/order/${o.token}`)}`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'));
});

// ---------- a single ticket: what each QR code opens, and what a buyer sends to a companion ----------
router.get('/t/:code', limit('ticket', 2000, 5), async (req, res) => {
  const t = O.ticketByCode(String(req.params.code).toUpperCase());
  if (!t) return res.notFound('Ticket not found', 'Check the link or the code.');
  res.page('Ticket for ' + t.event_name, html`${can(req.user, 'gate') ? html`<div class="card staffbar"><h2>Staff: check this guest in</h2>${t.status === 'valid' ? html`<form method="post" action="/admin/checkin"><input type="hidden" name="scan" value="${crypto.randomUUID()}"><input type="hidden" name="code" value="${t.code}"><input type="hidden" name="event" value="${t.event_id}"><button class="btn block">Let them in</button></form>`
      : html`<p>${badge(t.status)} ${t.checked_in_at ? `Came in ${fmtDateTime(t.checked_in_at)}` : ''}</p>`}</div>` : html`<h1>Your ticket</h1><p class="sub">Show this QR code at the gate. It lets one person in.</p>`}
    ${await ticketCard(req, t, { event: t, name: t.buyer_name, nth: t.nth, of: t.of, share: false })}
    <p class="fine center noprint">Anyone with this link can use the ticket, so only send it to the person who will use it.</p>`, { narrow: true, personal: true });
});

// ---------- find my tickets ----------
router.get('/find', (req, res) => res.page('Find my tickets', html`<h1>Find my tickets</h1><p class="sub">Use the order number and the mobile number from your order.</p>
  <form class="card" method="post" action="/find" data-ajax><label for="r">Order number</label><input id="r" name="ref" required maxlength="20" placeholder="BC-XXXXXX" autocapitalize="characters" autocomplete="off">
    <label for="m">Mobile number</label><input id="m" name="mobile" required maxlength="20" inputmode="tel" autocomplete="tel" placeholder="0917 123 4567">
    <p class="err" role="alert"></p><p><button class="btn">Find my order</button></p></form>
  <p class="fine center">Lost your order number? ${settings.get('contact') ? html`Contact us: ${settings.get('contact')}` : 'Ask the organiser. They can look you up by name.'}</p>`, { narrow: true }));
router.post('/find', limit('find', 300, 10), (req, res) => {
  const o = O.findOrder(req.body.ref, req.body.mobile);
  if (!o) throw new UserError('No order matches that order number and mobile number. Check both and try again.');
  res.done('/order/' + o.token);
});

// ---------- policies ----------
function privacyText() {
  const own = settings.get('privacy_notice').trim();
  if (own) return own;
  const org = settings.get('org_name') || settings.get('site_name'), contact = settings.get('contact');
  return [`${org} collects your name${settings.isOn('ask_address') ? ', address' : ''} and mobile number${email.enabled() ? ' (and your email address if you give it)' : ''} when you order tickets. If you pay by GCash or bank transfer, we also keep the reference number and the receipt picture you send.`,
    'We use these only to hold your seats, confirm your payment, give you your tickets, check you in at the gate, and prepare the financial report of the concert.',
    `Only our staff and volunteers who handle ticket sales can see them.${PM.enabled() ? ' Online payments are handled by PayMongo, which receives your name and mobile number to process the payment. We never see your card or e-wallet login.' : ''}${email.enabled() ? ' Ticket emails are delivered by Resend.' : ''} We do not sell your details or use them for advertising.`,
    'This site uses cookies only to show you messages and to keep staff logged in.',
    `Under the Data Privacy Act of 2012 you may ask to see, correct or delete your details.${contact ? ` Contact us: ${contact}` : ' Please contact the organiser of the concert.'}`].join('\n\n');
}
const paragraphs = (s) => s.split(/\n{2,}/).map((p) => html`<p class="lines">${p}</p>`);
router.get('/privacy', (req, res) => res.page('Privacy notice', html`<h1>Privacy notice</h1><div class="card">${paragraphs(privacyText())}</div>`, { narrow: true }));
router.get('/refunds', (req, res) => {
  const s = settings.get('refund_policy').trim();
  if (!s) return res.notFound('Page not found');
  res.page('Refund policy', html`<h1>Refund policy</h1><div class="card">${paragraphs(s)}</div>`, { narrow: true });
});

router.get('/files/:token', (req, res) => {
  const f = files.fileByToken(req.params.token);
  if (!f || !files.PUBLIC_KINDS.includes(f.kind)) return res.sendStatus(404);
  res.set({ 'Content-Type': f.mime, 'Cache-Control': 'public, max-age=31536000, immutable' }).send(Buffer.from(f.data));
});

module.exports = { router, baseUrl, stepper, ticketCard, readQuantities, privacyText };
