// Gate check-in: the phone scanner (public/gate.js) and a plain form that works without it.
const express = require('express');
const { UserError } = require('../lib/db');
const G = require('../lib/gate');
const { nameOf } = require('../lib/auth');
const { html, num, fmtDateTime, fmtTime, fmtEventDate, clean, plural } = require('../views/html');
const { icon } = require('../views/icons');
const { need } = require('./staff');

const router = express.Router();
router.use(['/admin/checkin', '/admin/gate'], need('gate'));

function result(r) {
  if (!r) return '';
  const t = r.ticket;
  return html`<div class="result ${r.ok ? 'ok' : 'bad'}" role="alert"><span class="big">${icon(r.ok ? 'check' : 'x', 44)}</span><b>${r.title}</b>
    ${t ? html`<p>${t.type}<br>${t.name}</p>` : ''}${r.text ? html`<p>${r.text}</p>` : ''}${r.why === 'used' && t.at ? html`<p>Came in at ${fmtDateTime(t.at)}</p>` : ''}</div>`;
}

router.get('/admin/checkin', (req, res) => {
  const ev = req.event, code = G.codeFrom(clean(req.query.code, 200)), n = G.counts(ev.id);
  res.page('Gate', html`<div data-gate data-event="${ev.id}" data-name="${ev.name}">
    <div class="offline" data-offline hidden>${icon('offline', 18)}<span>No internet. Keep scanning, and keep this page open. <b data-queue></b></span></div>
    <div class="title"><div><h1>Gate</h1><p class="sub">${ev.name}</p></div><p class="inside"><b data-used>${num(n.used)}</b> of <span data-issued>${num(n.issued)}</span> inside</p></div>
    <noscript>${noScript}</noscript>
    <div class="finder" data-finder><video playsinline muted aria-label="Camera"></video><i></i><button type="button" class="btn" data-start>${icon('camera')} Start scanning</button><button type="button" class="btn small torch" data-torch hidden aria-label="Light">${icon('torch', 18)}</button><p data-camera-note hidden></p></div>
    <div data-result aria-live="assertive"></div>
    <form class="card" method="post" action="/admin/checkin" data-code-form><input type="hidden" name="event" value="${ev.id}"><input type="hidden" name="scan" value="${crypto.randomUUID()}"><label for="c">Or type the code under the QR</label>
      <div class="inline-form"><input id="c" name="code" value="${code}" required maxlength="200" autocapitalize="characters" autocomplete="off" spellcheck="false" class="code"><button class="btn">Check in</button></div></form>
    <details class="card fold" data-lookup><summary>Guest has no ticket to show</summary><form data-search class="inline-form"><label for="gs">Name, mobile or order number</label><input id="gs" type="search" autocomplete="off" minlength="3" required><button class="btn ghost">Find</button></form><div data-found></div></details>
    <section class="card" data-recent hidden><h2>Last scans on this phone</h2><ul class="rows"></ul></section>
    <p class="fine center"><a href="/admin/gate/list">Print the guest list</a>, in case the internet or the phones fail.</p></div>`, { active: 'gate', narrow: true, scripts: ['/vendor/jsQR.js', '/gate.js'] });
});
const noScript = html`<p class="notice">Turn on JavaScript to scan with the camera. You can still type codes below.</p>`;

// Plain form: used without JavaScript, and by the "Let them in" button on a ticket's own page.
// Each page carries its own scan number, so refreshing the green screen is recognised as the same check-in.
router.post('/admin/checkin', (req, res) => {
  const ev = Number(req.body.event) || req.event.id, r = G.admit({ code: clean(req.body.code, 200), eventId: ev, scanId: clean(req.body.scan, 60) }, req.user);
  if (r.repeat) r.text = `Same check-in as at ${fmtTime(r.ticket.at)}, not a second guest.`;
  res.page('Gate', html`<h1>Gate</h1>${result(r)}<p><a class="btn block" href="/admin/checkin">Next guest</a></p>
    ${r.ok ? html`<form method="post" action="/admin/gate/undo" class="center" data-ajax><input type="hidden" name="ticket" value="${r.ticket.id}"><input type="hidden" name="event" value="${ev}"><button class="link">Undo this check-in</button><p class="err" role="alert"></p></form>` : ''}`, { active: 'gate', narrow: true });
});

// ---------- used by the scanner ----------
const eventOf = (req) => { const id = Number(req.body?.event || req.query.event); if (!id) throw new UserError('Reload this page.'); return id; };
router.get('/admin/gate/data', (req, res) => res.json(G.offlineList(eventOf(req))));
router.post('/admin/gate/admit', (req, res) => {
  const eventId = eventOf(req), b = req.body, r = G.admit({ code: b.code && clean(b.code, 200), ticketId: b.ticket ? Number(b.ticket) : undefined, eventId, scanId: b.scan && clean(b.scan, 60), at: b.at }, req.user);
  if (r.why === 'used') r.text = `Came in at ${fmtTime(r.ticket.at)}${r.ticket.by && r.ticket.by !== req.user.username ? `, let in by ${nameOf(r.ticket.by)}` : ''}.`;
  res.json({ ...r, ...G.counts(eventId) });
});
// Scans made while offline, sent when the connection is back.
router.post('/admin/gate/sync', (req, res) => {
  const eventId = eventOf(req), scans = Array.isArray(req.body.scans) ? req.body.scans.slice(0, 500) : [];
  const done = scans.map((s) => { const r = G.admit({ code: clean(s.code, 200), eventId, scanId: clean(s.scan, 60), at: s.at, offline: true }, req.user); return { scan: s.scan, ok: r.ok, title: r.title, name: r.ticket?.name }; });
  res.json({ done, ...G.counts(eventId) });
});
router.get('/admin/gate/search', (req, res) => { const s = clean(req.query.q, 60); res.json({ tickets: s.length < 3 ? [] : G.search(eventOf(req), s).map((t) => ({ ...t, at: t.at && fmtTime(t.at) })) }); });
router.post('/admin/gate/undo', (req, res) => {
  const eventId = eventOf(req), t = G.undo(Number(req.body.ticket), eventId, req.user);
  if (req.is('json')) return res.json({ ticket: t, ...G.counts(eventId) });
  res.done('/admin/checkin', 'ok', `Undone. ${t.name}’s ticket can be used again.`);
});

router.get('/admin/gate/list', (req, res) => {
  const ev = req.event, list = G.printList(ev.id);
  res.page('Guest list', html`<div class="title"><div><h1>Guest list</h1><p class="sub">${ev.name}, ${fmtEventDate(ev.event_date)}. ${plural(list.length, 'ticket')}, printed ${fmtDateTime(Date.now())}</p></div><button type="button" class="btn noprint" data-print>${icon('print', 18)} Print</button></div>
    <p class="noprint">Print this shortly before the gates open. Tick each guest as they come in, then type the ticked codes on the Gate page afterwards.</p>
    <div class="card"><table class="guests"><thead><tr><th>In</th><th>Name</th><th>Ticket</th><th>Code</th><th>Order</th></tr></thead><tbody>${list.map((t) => html`<tr><td><span class="tickbox">${t.status === 'used' && icon('check', 14)}</span></td><td>${t.buyer_name}</td><td>${t.type_name}</td><td class="code">${t.code}</td><td>${t.ref}</td></tr>`)}</tbody></table></div>`, { active: 'gate' });
});

module.exports = { router };
