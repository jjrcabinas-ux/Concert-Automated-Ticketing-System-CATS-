// Set-up for admins: concert and ticket types, staff accounts, settings, pictures and backups.
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HOSTED } = require('../lib/config');
const { UserError, backupTo, now } = require('../lib/db');
const { log } = require('../lib/audit');
const auth = require('../lib/auth');
const { ROLES, can } = auth;
const C = require('../lib/catalog');
const PM = require('../lib/paymongo');
const email = require('../lib/email');
const files = require('../lib/files');
const settings = require('../lib/settings');
const { html, num, fmtDateTime, fmtEventDate, badge, clean, cleanLines, centavos, amountField } = require('../views/html');
const { icon } = require('../views/icons');
const { need, saleBadge } = require('./staff');
const { privacyText, baseUrl } = require('./public');

const router = express.Router();

// ---------- pictures ----------
const picture = (name, kind, id, label, hint) => { const f = files.fileInfo(id); return html`<div class="photo" data-upload="/admin/files?kind=${kind}"><span class="lbl">${label} <span class="opt">optional</span></span>${f ? html`<img class="now" src="/files/${f.token}" alt="">` : ''}
  <label class="btn ghost small">${icon('image', 16)} ${f ? 'Change picture' : 'Choose a picture'}<input type="file" accept="image/*"></label><span class="state" aria-live="polite"></span><input type="hidden" name="${name}" value="${f?.id}">${f ? html`<label class="tick slim"><input type="checkbox" name="${name}_remove" value="1"><span>Remove this picture</span></label>` : ''}${hint ? html`<small class="hint">${hint}</small>` : ''}</div>`; };
const pickedPicture = (b, name, kind) => (b[name + '_remove'] === '1' ? null : files.pickedFile(b[name], kind));

const KIND_NEEDS = { poster: 'setup', logo: 'setup', payqr: 'setup', receipt: 'money' };
router.post('/admin/files', express.raw({ type: 'image/*', limit: files.MAX_BYTES }), (req, res) => {
  const kind = String(req.query.kind);
  if (!KIND_NEEDS[kind] || !can(req.user, KIND_NEEDS[kind])) throw new UserError('Your account can’t add this picture.');
  res.json({ id: files.saveImage(req.body, kind, req.user).id });
});
router.get('/admin/files/:id', need('money'), (req, res) => {
  const f = files.fileInfo(req.params.id), full = f && files.fileByToken(f.token);
  if (!full) return res.sendStatus(404);
  res.set({ 'Content-Type': full.mime, 'Content-Disposition': 'inline' }).send(Buffer.from(full.data));
});

// ---------- concert ----------
const typeRow = (ev, t) => html`<form class="typerow" method="post" action="/admin/events/${ev.id}/types${t ? `/${t.id}` : ''}" data-ajax>
  <div class="g"><label for="tn${t?.id}">${t ? 'Ticket type' : 'New ticket type'}</label><input id="tn${t?.id}" name="name" required maxlength="60" value="${t?.name}" placeholder="${t ? '' : 'For example: VIP'}"></div>
  <div><label for="tp${t?.id}">Price (₱)</label><input id="tp${t?.id}" name="price" required inputmode="decimal" value="${t ? (t.price ? amountField(t.price) : '0') : ''}"></div><div><label for="tc${t?.id}">Seats</label><input id="tc${t?.id}" name="capacity" required inputmode="numeric" value="${t?.capacity}"></div>
  ${t ? html`<label class="tick slim"><input type="checkbox" name="active" value="1" ${t.active && 'checked'}><span>On sale</span></label>` : ''}<button class="btn small ${t && 'ghost'}">${t ? 'Save' : 'Add'}</button>${t && !t.orders ? html`<button class="btn small ghost" formaction="/admin/events/${ev.id}/types/${t.id}/remove" formnovalidate data-confirm="Remove “${t.name}”?">Remove</button>` : ''}
  ${t ? html`<small class="hint">${num(t.sold)} sold${t.held ? `, ${num(t.held)} held` : ''}, ${num(t.available)} left</small>` : ''}<p class="err" role="alert"></p></form>`;

router.get('/admin/events', need('setup'), (req, res) => {
  const ev = req.event, types = C.ticketTypes(ev.id), all = C.listEvents();
  res.page('Concert', html`<div class="title"><div><h1>${ev.name}</h1><p class="sub">${fmtEventDate(ev.event_date)}</p></div><div class="toolbar">${saleBadge(ev)}<a class="btn ghost small" href="/event/${ev.id}" target="_blank">${icon('open', 16)} Buyer’s page</a></div></div>
    <form class="card" method="post" action="/admin/events/${ev.id}" data-ajax><h2>About the concert</h2>
      <div class="row"><div><label for="en">Name</label><input id="en" name="name" required maxlength="100" value="${ev.name}"></div><div><label for="ed">Date and time</label><input id="ed" type="datetime-local" name="event_date" required value="${ev.event_date}"></div><div><label for="ev">Venue</label><input id="ev" name="venue" required maxlength="100" value="${ev.venue}"></div><div><label for="ep">What the money is for <span class="opt">optional</span></label><input id="ep" name="purpose" maxlength="120" value="${ev.purpose}" placeholder="For example: chapel roof repair"></div></div>
      <label for="ex">Description</label><textarea id="ex" name="description" rows="3" maxlength="800">${ev.description}</textarea>${picture('poster_id', 'poster', ev.poster_id, 'Poster', 'Shown on the ticket page, and when someone shares the link on Facebook or Messenger.')}
      <h2 id="sales">Ticket sales</h2><label class="tick"><input type="checkbox" name="on_sale" value="1" ${ev.on_sale && 'checked'}><span>Open ticket sales<small>Until you tick this, only admins can see the ticket page.</small></span></label>
      <div class="row"><div><label for="so">Start selling on <span class="opt">optional</span></label><input id="so" type="datetime-local" name="sales_open" value="${ev.sales_open}"></div><div><label for="sc">Stop online sales on <span class="opt">optional</span></label><input id="sc" type="datetime-local" name="sales_close" value="${ev.sales_close}"><small class="hint">If blank, online sales stop when the concert starts. Your cashiers can still sell at the door.</small></div></div>
      <p class="err" role="alert"></p><p><button class="btn">Save concert</button></p></form>
    <section class="card" id="types"><h2>Ticket types</h2>${types.map((t) => typeRow(ev, t))}${ev.locked_at ? '' : typeRow(ev)}<p class="sub">A new price applies to new orders only.</p></section>
    <details class="card fold"><summary>Add another concert</summary><form method="post" action="/admin/events" data-ajax><div class="row"><div><label for="nn">Name</label><input id="nn" name="name" required maxlength="100"></div><div><label for="nd">Date and time</label><input id="nd" type="datetime-local" name="event_date" required></div><div><label for="nv">Venue</label><input id="nv" name="venue" required maxlength="100"></div></div><p class="err" role="alert"></p><p><button class="btn">Create concert</button></p></form>
      ${all.length > 1 ? html`<ul class="rows">${all.map((e) => html`<li><a href="/admin/pick?event=${e.id}"><span><b>${e.name}</b><small>${fmtEventDate(e.event_date)}</small></span><span class="end">${saleBadge(e)}</span></a></li>`)}</ul>` : ''}</details>`, { active: 'setup', tab: '/admin/events' });
});
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
function readEvent(b) {
  const when = (v) => (LOCAL.test(String(v || '').slice(0, 16)) ? String(v).slice(0, 16) : null);
  const e = { name: clean(b.name, 100), event_date: when(b.event_date), venue: clean(b.venue, 100), description: cleanLines(b.description, 800), purpose: clean(b.purpose, 120), sales_open: when(b.sales_open), sales_close: when(b.sales_close), on_sale: b.on_sale === '1' ? 1 : 0 };
  if (!e.name || !e.event_date || !e.venue) throw new UserError('Fill in the name, date and time, and venue.');
  if (e.sales_close && e.sales_close > e.event_date) throw new UserError('Online sales can’t stop after the concert has started.');
  if (e.sales_open && e.sales_open >= (e.sales_close || e.event_date)) throw new UserError('Ticket sales have to start before they stop.');
  return e;
}
router.post('/admin/events', need('setup'), (req, res) => {
  const id = C.saveEvent(null, readEvent(req.body), req.user);
  res.append('Set-Cookie', `concert=${id}; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=31536000`);
  res.done('/admin/events', 'ok', 'Concert created. Add its ticket types, then open ticket sales.');
});
router.post('/admin/events/:id', need('setup'), (req, res) => {
  const id = Number(req.params.id), e = readEvent(req.body), cur = C.getEvent(id);
  if (e.on_sale && !cur?.on_sale && cur?.locked_at) throw new UserError('The books for this concert are closed, so ticket sales can’t open.');
  if (e.on_sale && !C.typesOnSale(id).length) throw new UserError('Add at least one ticket type before opening ticket sales.');
  C.saveEvent(id, { ...e, poster_id: pickedPicture(req.body, 'poster_id', 'poster') }, req.user);
  res.done('/admin/events', 'ok', e.on_sale && !cur.on_sale ? 'Ticket sales are open.' : 'Concert saved.');
});
function readType(b, isNew) {
  const t = { name: clean(b.name, 60), price: centavos(b.price), capacity: /^\d{1,6}$/.test(String(b.capacity).replace(/,/g, '').trim()) ? parseInt(String(b.capacity).replace(/,/g, ''), 10) : NaN, active: isNew || b.active === '1' ? 1 : 0 };
  if (!t.name) throw new UserError('Enter a name for the ticket type.');
  if (Number.isNaN(t.price)) throw new UserError('Enter the price in pesos, like 250. Use 0 for free tickets.');
  if (Number.isNaN(t.capacity)) throw new UserError('Enter how many seats there are.');
  return t;
}
router.post('/admin/events/:id/types', need('setup'), (req, res) => { C.saveType(Number(req.params.id), null, readType(req.body, true), req.user); settings.markStep('types'); res.done('/admin/events#types', 'ok', 'Ticket type added.'); });
router.post('/admin/events/:id/types/:type', need('setup'), (req, res) => { C.saveType(Number(req.params.id), req.params.type, readType(req.body), req.user); settings.markStep('types'); res.done('/admin/events#types', 'ok', 'Ticket type saved.'); });
router.post('/admin/events/:id/types/:type/remove', need('setup'), (req, res) => { C.removeType(Number(req.params.id), req.params.type, req.user); settings.markStep('types'); res.done('/admin/events#types', 'ok', 'Ticket type removed.'); });

// ---------- staff ----------
const roleOptions = (picked) => Object.entries(ROLES).map(([k, r]) => html`<option value="${k}" ${k === picked && 'selected'}>${r.label}</option>`);
const showPassword = (req, res, title, user, password) => res.page(title, html`<h1>${title}</h1><div class="card"><p>Give these to <strong>${user.name || user.username}</strong>. The password is shown only once.</p>
  <dl class="login"><div><dt>Log in at</dt><dd>${baseUrl(req)}/admin</dd></div><div><dt>Username</dt><dd class="code">${user.username}</dd></div><div><dt>Password</dt><dd class="code">${password}</dd></div></dl>
  <p class="toolbar"><a class="btn" href="/admin/staff">Done</a></p></div>`, { active: 'setup', tab: '/admin/staff', narrow: true });

router.get('/admin/staff', need('setup'), (req, res) => {
  const list = auth.listUsers();
  res.page('Staff', html`<div class="title"><div><h1>Staff</h1><p class="sub">Give each volunteer their own login, so the records show who did what.</p></div></div>
    <form class="card" method="post" action="/admin/staff"><h2>Add someone</h2><div class="row"><div><label for="sn">Full name</label><input id="sn" name="name" required maxlength="60"></div><div><label for="su">Username</label><input id="su" name="username" required minlength="3" maxlength="30" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]+" title="Letters and numbers, without spaces" autocapitalize="none" autocomplete="off"></div><div><label for="sr">What will they do?</label><select id="sr" name="role">${roleOptions('cashier')}</select></div></div>
      <ul class="roles">${Object.values(ROLES).map((r) => html`<li><b>${r.label}</b> ${r.does}.</li>`)}</ul><p><button class="btn">Add and create password</button></p></form>
    <section class="card"><h2>Accounts</h2>${list.map((u) => html`<form class="typerow" method="post" action="/admin/staff/${u.id}" data-ajax><div class="g"><label for="un${u.id}">${u.username}</label><input id="un${u.id}" name="name" maxlength="60" value="${u.name}" placeholder="Full name"></div><div><label for="ur${u.id}">Role</label><select id="ur${u.id}" name="role">${roleOptions(u.role)}</select></div>
      <label class="tick slim"><input type="checkbox" name="active" value="1" ${u.active && 'checked'}><span>Can log in</span></label><button class="btn small ghost">Save</button>${auth.passwordFromHost(u) ? '' : html`<button class="btn small ghost" formaction="/admin/staff/${u.id}/password" formnovalidate data-plain data-confirm="Give ${u.name || u.username} a new password? The old one stops working.">New password</button>`}
      <small class="hint">${u.last_login_at ? `Last login ${fmtDateTime(u.last_login_at)}` : 'Never logged in'}</small><p class="err" role="alert"></p></form>`)}</section>`, { active: 'setup', tab: '/admin/staff' });
});
router.post('/admin/staff', need('setup'), (req, res) => {
  const user = { name: clean(req.body.name, 60), username: clean(req.body.username, 30).toLowerCase(), role: String(req.body.role) };
  showPassword(req, res, 'Account ready', user, auth.addUser(user, req.user));
});
router.post('/admin/staff/:id', need('setup'), (req, res) => { auth.updateUser(Number(req.params.id), { name: clean(req.body.name, 60), role: String(req.body.role), active: req.body.active === '1' }, req.user); res.done('/admin/staff', 'ok', 'Account saved.'); });
router.post('/admin/staff/:id/password', need('setup'), (req, res) => { const r = auth.resetPassword(Number(req.params.id), req.user); showPassword(req, res, 'New password', r.user, r.password); });

// ---------- settings ----------
router.get('/admin/settings', need('setup'), (req, res) => {
  const s = settings.all(), on = (k) => s[k] === '1' && 'checked', last = s.backup_downloaded;
  const text = (key, label, hint, max = 100) => html`<div><label for="${key}">${label}</label><input id="${key}" name="${key}" maxlength="${max}" value="${s[key]}">${hint ? html`<small class="hint">${hint}</small>` : ''}</div>`;
  const online = { live: ['paid', 'On', 'Buyers can pay with PayMongo.'], test: ['pending', 'Test mode', 'Payments are simulated. Add your live key to collect real money.'], demo: HOSTED ? ['cancelled', 'Off', 'Add your PayMongo keys in the hosting settings to turn it on.'] : ['pending', 'Demo', 'This local copy shows a pretend payment button. It never appears on the hosted site.'] }[PM.mode()];
  res.page('Settings', html`<h1>Settings</h1>
    <form class="card" id="names" method="post" action="/admin/settings/names" data-ajax><h2>Names and contact</h2><div class="row">${text('site_name', 'Name of this site', 'Shown at the top of every page.', 60)}${text('org_name', 'Organiser', 'For example: San Isidro Parish')}${text('contact', 'Contact for questions', 'A mobile number, email or Facebook page.')}</div>${picture('logo_id', 'logo', s.logo_id, 'Logo')}<p class="err" role="alert"></p><p><button class="btn">Save names</button></p></form>
    <form class="card" id="pay" method="post" action="/admin/settings/pay" data-ajax><h2>How buyers can pay</h2>
      <div class="way"><div class="between"><b>Online with PayMongo</b>${badge(online[0], online[1])}</div><p class="sub">${online[2]}</p></div>
      <div class="way"><label class="tick"><input type="checkbox" name="transfer_on" value="1" ${on('transfer_on')}><span>GCash or bank transfer<small>No merchant account needed. Buyers send the money, then enter the reference number. Finance checks each one.</small></span></label>
        <label for="transfer_details">Where to send the money</label><textarea id="transfer_details" name="transfer_details" rows="3" maxlength="500" placeholder="GCash 0917 123 4567, Juan D.&#10;BPI 1234 5678 90, San Isidro Parish">${s.transfer_details}</textarea>${picture('transfer_qr_id', 'payqr', s.transfer_qr_id, 'Your GCash or bank QR code')}</div>
      <div class="way"><label class="tick"><input type="checkbox" name="cash_on" value="1" ${on('cash_on')}><span>Reserve online, pay cash<small>Seats are held for 48 hours.</small></span></label>${text('cash_place', 'Where they pay', 'Completes the sentence “Pay cash at …”')}</div>
      <p class="err" role="alert"></p><p><button class="btn">Save ways to pay</button></p></form>
    <form class="card" method="post" action="/admin/settings/buyers" data-ajax><h2>Buyer details and policies</h2>
      <label class="tick"><input type="checkbox" name="ask_address" value="1" ${on('ask_address')}><span>Ask buyers for their address<small>Only if you really need it. The less you collect, the less you have to protect.</small></span></label>${text('address_label', 'What to call the address field')}
      <label for="refund_policy">Refund policy <span class="opt">optional</span></label><textarea id="refund_policy" name="refund_policy" rows="4" maxlength="3000" placeholder="For example: when buyers can ask for a refund, and what happens if the concert is moved or cancelled.">${s.refund_policy}</textarea>
      <label for="privacy_notice">Privacy notice</label><textarea id="privacy_notice" name="privacy_notice" rows="8" maxlength="6000" placeholder="${privacyText()}">${s.privacy_notice}</textarea><small class="hint">If blank, the grey text is used. It describes what this site does; have whoever handles legal matters for you check it.</small>
      <p class="err" role="alert"></p><p><button class="btn">Save policies</button></p></form>
    <form class="card" method="post" action="/admin/settings/signs" data-ajax><h2>Signatures on the printed report</h2><div class="row">${text('sign_prepared', 'Prepared by', 'Name and position')}${text('sign_reviewed', 'Reviewed by')}${text('sign_approved', 'Approved by')}</div><p class="err" role="alert"></p><p><button class="btn">Save signatures</button></p></form>
    <section class="card" id="backup"><h2>Backup</h2><p>One file with every order, payment, picture and record. Keep it somewhere safe outside this website, because it has buyers’ personal details.</p><p class="sub">${last ? `Last downloaded ${fmtDateTime(last)}.` : 'Never downloaded.'} The site also keeps a daily copy for up to a week, on the same disk.</p><p><a class="btn" href="/admin/backup">${icon('download', 18)} Download backup</a></p></section>
    <section class="card"><h2>Emails to buyers</h2><p>${email.enabled() ? html`${badge('paid', 'On')} Buyers who give an email address get their tickets by email.` : html`${badge('cancelled', 'Off')} The site doesn’t ask for email addresses. To turn this on, add <code>RESEND_API_KEY</code> and <code>EMAIL_FROM</code> in your hosting settings (see HOSTING.md).`}</p></section>`, { active: 'setup', tab: '/admin/settings' });
});
const tick = (b, k) => (b[k] === '1' ? '1' : '0');
router.post('/admin/settings/names', need('setup'), (req, res) => {
  const b = req.body, name = clean(b.site_name, 60);
  if (!name) throw new UserError('Enter a name for the site.');
  settings.save({ site_name: name, org_name: clean(b.org_name, 100), contact: clean(b.contact, 100), logo_id: pickedPicture(b, 'logo_id', 'logo') || '' }, req.user);
  settings.markStep('names');
  res.done('/admin/settings', 'ok', 'Names saved.');
});
router.post('/admin/settings/pay', need('setup'), (req, res) => {
  const b = req.body, v = { transfer_on: tick(b, 'transfer_on'), transfer_details: cleanLines(b.transfer_details, 500), transfer_qr_id: pickedPicture(b, 'transfer_qr_id', 'payqr') || '', cash_on: tick(b, 'cash_on'), cash_place: clean(b.cash_place, 100) };
  if (v.transfer_on === '1' && !v.transfer_details && !v.transfer_qr_id) throw new UserError('Add your GCash or bank account details, or your QR code.');
  if (v.cash_on === '1' && !v.cash_place) throw new UserError('Say where buyers can pay cash.');
  if (v.cash_on === '0' && v.transfer_on === '0' && !PM.enabled()) throw new UserError('Keep at least one way to pay.');
  settings.save(v, req.user);
  settings.markStep('pay');
  res.done('/admin/settings#pay', 'ok', 'Ways to pay saved.');
});
router.post('/admin/settings/buyers', need('setup'), (req, res) => {
  const b = req.body;
  settings.save({ ask_address: tick(b, 'ask_address'), address_label: clean(b.address_label, 100) || 'Address', refund_policy: cleanLines(b.refund_policy, 3000), privacy_notice: cleanLines(b.privacy_notice, 6000) }, req.user);
  res.done('/admin/settings', 'ok', 'Policies saved.');
});
router.post('/admin/settings/signs', need('setup'), (req, res) => {
  settings.save(Object.fromEntries(['sign_prepared', 'sign_reviewed', 'sign_approved'].map((k) => [k, clean(req.body[k], 100)])), req.user);
  res.done('/admin/settings', 'ok', 'Signatures saved.');
});

router.get('/admin/backup', need('setup'), (req, res, next) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cats-backup-')), file = path.join(dir, 'backup.db');
  const cleanUp = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    backupTo(file);
    log(req.user, 'backup', 'Downloaded a backup');
    settings.put('backup_downloaded', now());
  } catch (e) { cleanUp(); throw e; }
  res.download(file, `concert-tickets-backup-${C.today()}.db`, (e) => { cleanUp(); if (e && !res.headersSent) next(e); });
});

module.exports = { router };
