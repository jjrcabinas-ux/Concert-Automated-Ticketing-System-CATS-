// Starts the website: shared rules for every request, then the pages in routes/.
const path = require('node:path');
const express = require('express');
const config = require('./lib/config');
const { db, q, now, UserError, dailyBackup } = require('./lib/db');
const auth = require('./lib/auth');
const C = require('./lib/catalog');
const O = require('./lib/orders');
const PM = require('./lib/paymongo');
const { tidyUp } = require('./lib/checkout');
const { dropUnused } = require('./lib/files');
const { layout } = require('./views/layout');
const { html } = require('./views/html');
const payments = require('./routes/payments');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.PROXIES);

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
    // Only our own scripts may run, so nothing a visitor types can ever act as code.
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://*.paymongo.com",
  });
  if (config.HTTPS) res.set('Strict-Transport-Security', 'max-age=15552000');
  next();
});
app.get('/healthz', (req, res) => { db.prepare('SELECT 1').get(); res.send('ok'); });     // for the host's uptime check
app.use(payments.webhook);                                                                  // before form parsing: it needs the raw body
app.use('/vendor/jsQR.js', express.static(require.resolve('jsqr'), { maxAge: '7d' }));
app.use(express.static(path.join(config.ROOT, 'public'), { maxAge: 0 }));

// ---------- helpers every page uses ----------
const cookiesOf = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i), c.slice(i + 1)]; }));
function readFlash(v) {
  try { const [type, text] = JSON.parse(decodeURIComponent(v)); return { type: type === 'error' ? 'error' : 'ok', text: String(text) }; } catch { return null; }
}
const ownPath = (url) => { try { const u = new URL(url, 'http://x'); return u.pathname.startsWith('//') ? '/' : u.pathname + u.search; } catch { return '/'; } };

app.use((req, res, next) => {
  // Forms on other websites may not act here on a logged-in person's behalf.
  if (req.method === 'POST' && ['cross-site', 'same-site'].includes(req.get('Sec-Fetch-Site'))) return res.sendStatus(403);
  req.cookies = cookiesOf(req);
  req.user = auth.sessionUser(req.cookies.sid);
  req.wantsJson = req.get('X-Requested-With') === 'fetch';
  const flash = req.cookies.flash && !req.wantsJson ? readFlash(req.cookies.flash) : null;
  const secure = config.HTTPS ? '; Secure' : '';

  // A one-time message for the next page. It travels in a private cookie, so a link can't make the site say things it didn't.
  res.flash = (type, text) => res.append('Set-Cookie', `flash=${encodeURIComponent(JSON.stringify([type, String(text).slice(0, 400)]))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=60${secure}`);
  res.page = (title, body, opts = {}) => {
    if (flash) res.append('Set-Cookie', `flash=; Path=/; HttpOnly; Max-Age=0${secure}`);
    if (opts.personal) res.set('Cache-Control', 'private, no-store');
    const event = req.event, badges = req.user && event && auth.can(req.user, 'verify') ? { '/admin/payments': O.toCheck(event.id).length } : {};
    res.type('html').send(layout({ title, body, flash, user: req.user, staff: opts.active !== undefined || req.path.startsWith('/admin'), events: req.path.startsWith('/admin') && req.user ? C.listEvents() : [], event, badges, ...opts }));
  };
  res.notFound = (title, text) => { res.status(404); res.page(title, html`<div class="card empty"><h1>${title}</h1>${text ? html`<p>${text}</p>` : ''}<p><a class="btn ghost" href="/">Go to the concerts</a></p></div>`, { narrow: true }); };
  // After a form: go to the next page, with an optional message. Forms sent in the background get the address as JSON.
  res.done = (url, type, text) => { if (text) res.flash(type, text); return req.wantsJson ? res.json({ redirect: url }) : res.redirect(303, url); };
  res.back = () => res.redirect(303, req.get('referer') ? ownPath(req.get('referer')) : '/admin');
  next();
});
app.use(express.urlencoded({ extended: false, limit: '100kb' }), express.json({ limit: '300kb' }), (req, res, next) => { req.body ??= {}; next(); });

// On a weak connection a form can arrive while its answer gets lost, so people press the button again.
// Each filled-in form carries its own key (public/app.js). The same key at the same address just gets the first answer again.
app.use((req, res, next) => {
  const key = req.method === 'POST' && /^[\w-]{16,64}$/.test(req.body.once || '') ? `${req.path} ${req.body.once}` : null;
  if (!key) return next();
  const before = q('SELECT redirect FROM sent_forms WHERE key = ?').get(key);
  if (before) return res.done(before.redirect);
  const done = res.done;
  res.done = (url, type, text) => { q('INSERT OR IGNORE INTO sent_forms (key, redirect, at) VALUES (?,?,?)').run(key, url, now()); return done(url, type, text); };
  next();
});

// ---------- pages ----------
app.use(require('./routes/public').router, payments.router, require('./routes/staff').router, require('./routes/sales').router, require('./routes/gate').router,
  require('./routes/money').router, require('./routes/report').router, require('./routes/setup').router);

app.use((req, res) => res.notFound('Page not found', 'The address may be wrong, or the page has moved.'));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const tooBig = err.type === 'entity.too.large', forPeople = err instanceof UserError || err.gateway || tooBig;
  const message = tooBig ? 'That picture is too large. Use one under 4 MB.' : forPeople ? err.message : 'Something went wrong. Please try again.';
  if (!forPeople) console.error(err);
  if (req.wantsJson || req.is('json') || req.is('image/*')) return res.status(forPeople ? 400 : 500).json({ error: message });
  if (forPeople) { res.flash('error', message); return res.redirect(303, req.get('referer') ? ownPath(req.get('referer')) : '/'); }
  res.status(500);
  res.page?.('Something went wrong', html`<div class="card empty"><h1>Something went wrong</h1><p>Please go back and try again.</p></div>`, { narrow: true });
});

// ---------- things that happen by themselves ----------
const safely = (fn) => async () => { try { await fn(); } catch (e) { console.error(e); } };
const everyMinute = safely(tidyUp), everyHour = safely(() => { dailyBackup(); dropUnused(); q('DELETE FROM sent_forms WHERE at < ?').run(new Date(Date.now() - 2 * 86400e3).toISOString()); });
setInterval(everyMinute, 60e3).unref();
setInterval(everyHour, 3600e3).unref();
O.checkCutOffRefunds(); everyMinute(); everyHour();

const server = app.listen(config.PORT, () => {
  const url = config.PUBLIC_URL || `http://localhost:${config.PORT}`;
  const online = PM.enabled() ? 'PayMongo ' + PM.mode() : config.DEMO_OK ? 'demo button' : 'off';
  console.log(`Concert ticketing is running (online payments: ${online})\n  Buyers: ${url}\n  Staff:  ${url}/admin`);
});
// Finish what is in progress when the host restarts or updates the site.
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
  server.close(() => { db.close(); process.exit(0); });
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 5000).unref();
});
