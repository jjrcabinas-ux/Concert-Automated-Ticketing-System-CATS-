// Runs a real copy of the site on an empty, temporary database, with a stand-in for PayMongo.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const ADMIN_PASSWORD = 'test-admin-password';
// A concert evening some days from now, so the tests don't go stale.
const evening = (days) => new Date(Date.now() + days * 86400e3).toISOString().slice(0, 10) + 'T19:00';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cats-test-'));
const freePort = () => new Promise((r) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

// A person's browser: keeps cookies, sends forms the way public/app.js does, and gets { status, redirect | error }.
class Person {
  constructor(url) { this.url = url; this.cookies = {}; }
  async open(p, { method = 'GET', body, headers = {} } = {}) {
    const cookie = Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(new URL(p, this.url), { method, body, redirect: 'manual', headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) } });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';'), i = pair.indexOf('='), k = pair.slice(0, i), v = pair.slice(i + 1);
      if (!v || /Max-Age=0/i.test(c)) delete this.cookies[k]; else this.cookies[k] = v;
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    return { status: res.status, location: res.headers.get('location'), type: res.headers.get('content-type') || '', headers: res.headers, buffer, text: buffer.toString('utf8') };
  }
  async send(p, form = {}, headers = {}) {
    const r = await this.open(p, { method: 'POST', body: new URLSearchParams(form).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'fetch', ...headers } });
    let data = {};
    try { data = JSON.parse(r.text); } catch { /* a full page came back */ }
    return { ...r, ...data };
  }
  async json(p, data) {
    const r = await this.open(p, data ? { method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' } } : { headers: { 'X-Requested-With': 'fetch' } });
    return { status: r.status, ...JSON.parse(r.text) };
  }
  login(username, password) { return this.send('/admin/login', { username, password }); }
  // The one-time message waiting for the next page.
  get message() { return this.cookies.flash ? JSON.parse(decodeURIComponent(this.cookies.flash))[1] : ''; }
}

async function startSite({ env = {}, dir = tempDir(), date = evening(45) } = {}) {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env: { PATH: process.env.PATH, DATA_DIR: dir, PORT: String(port), ADMIN_PASSWORD, ...env } });
  let output = '';
  proc.stdout.on('data', (d) => { output += d; }); proc.stderr.on('data', (d) => { output += d; });
  for (let i = 0; ; i++) {
    try { if ((await fetch(url + '/healthz')).ok) break; } catch { /* not up yet */ }
    if (i > 200 || proc.exitCode !== null) throw new Error('The site did not start:\n' + output);
    await wait(50);
  }
  const db = new DatabaseSync(path.join(dir, 'tickets.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  const all = (sql, ...a) => db.prepare(sql).all(...a), one = (sql, ...a) => db.prepare(sql).get(...a), run = (sql, ...a) => db.prepare(sql).run(...a);
  if (date) run('UPDATE events SET event_date = ?', date);
  const person = () => new Person(url);
  const admin = person();
  await admin.login('admin', ADMIN_PASSWORD);
  let phone = 1000000;
  return {
    url, dir, db, all, one, run, person, admin, output: () => output,
    // Places an order the way the ticket form does.
    async order(form = {}, who = person()) {
      const r = await who.send(`/event/${form.event || 1}/order`, { buyer_name: 'Ana Cruz', mobile: '0917' + String(phone++), payment_method: 'cash', qty_2: 1, ...form });
      return { ...r, who, order: r.redirect ? one('SELECT * FROM orders WHERE token = ?', r.redirect.split('/').pop()) : null };
    },
    async staff(role, name = role) {
      const r = await admin.send('/admin/staff', { name, username: name.toLowerCase(), role }), password = />([a-z]+-[a-z]+-\d{4})</.exec(r.text)[1], p = person();
      await p.login(name.toLowerCase(), password);
      p.password = password;
      return p;
    },
    // Like a crash or a power cut: no time to finish anything. The records stay.
    kill: () => new Promise((r) => { db.close(); proc.once('exit', r); proc.kill('SIGKILL'); }),
    stop: () => new Promise((r) => { db.close(); proc.once('exit', () => { fs.rmSync(dir, { recursive: true, force: true }); r(); }); proc.kill('SIGTERM'); }),
  };
}

// Stand-in for PayMongo's API. `state` makes it slow, down, or refuse refunds. It repeats an answer for a repeated
// Idempotency-Key only when asked to, so the tests prove that the site itself never does anything twice.
async function startPayMongo() {
  const sessions = new Map(), refunds = [], answered = new Map(), keys = [];
  const state = { down: false, refuseRefunds: false, silentRefunds: false, honourKeys: false, delay: 0 };
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (state.down) return send(503, { errors: [{ detail: 'maintenance' }] });
    await wait(state.delay);
    const once = req.headers['idempotency-key'];
    if (once) keys.push(once);
    if (once && state.honourKeys && answered.has(once)) return send(200, answered.get(once));
    const reply = (data) => { if (once) answered.set(once, { data }); send(200, { data }); };
    const attributes = body ? JSON.parse(body).data?.attributes : null;
    if (req.method === 'POST' && req.url === '/checkout_sessions') {
      const id = 'cs_' + crypto.randomBytes(6).toString('hex'), total = attributes.line_items.reduce((s, l) => s + l.amount * l.quantity, 0);
      if (total < 100) return send(400, { errors: [{ detail: 'amount is below the minimum' }] });
      const s = { id, type: 'checkout_session', attributes: { ...attributes, checkout_url: `https://checkout.paymongo.com/${id}`, payments: [], status: 'active', total } };
      sessions.set(id, s);
      return reply(s);
    }
    const [, id, expire] = /^\/checkout_sessions\/([^/]+)(\/expire)?$/.exec(req.url) || [];
    if (id && sessions.has(id)) { if (expire) sessions.get(id).attributes.status = 'expired'; return send(200, { data: sessions.get(id) }); }
    if (req.url === '/refunds') {
      if (state.silentRefunds) return req.socket.destroy();
      if (state.refuseRefunds) return send(400, { errors: [{ detail: 'insufficient balance' }] });
      refunds.push(attributes);
      return reply({ id: 'ref_' + refunds.length, attributes });
    }
    send(404, { errors: [{ detail: 'not found' }] });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const secret = 'whsk_test';
  return {
    sessions, refunds, state, keys,
    env: { PAYMONGO_SECRET_KEY: 'sk_test_x', PAYMONGO_WEBHOOK_SECRET: secret, PAYMONGO_API_URL: `http://127.0.0.1:${srv.address().port}` },
    // The buyer pays on PayMongo's page.
    pay(id, { amount, fee = 500 } = {}) {
      const s = sessions.get(id);
      s.attributes.payments.push({ id: 'pay_' + crypto.randomBytes(5).toString('hex'), type: 'payment', attributes: { amount: amount ?? s.attributes.total, fee, status: 'paid' } });
      return s;
    },
    // PayMongo tells the site. Their documentation shows two layouts for this message.
    notify(url, session, { layout = 'event', key = secret } = {}) {
      const body = JSON.stringify(layout === 'event' ? { data: { id: 'evt_1', type: 'event', attributes: { type: 'checkout_session.payment.paid', livemode: false, data: session } } }
        : { event_type: 'send.webhook', data: { type: 'checkout_session.payment.paid', resource: 'checkout_session', livemode: false, data: session } });
      const t = Math.floor(Date.now() / 1000), sig = crypto.createHmac('sha256', key).update(`${t}.${body}`).digest('hex');
      return fetch(url + '/webhooks/paymongo', { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'Paymongo-Signature': `t=${t},te=${sig},li=` } });
    },
    stop: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }),
  };
}

module.exports = { startSite, startPayMongo, tempDir, evening, wait, ADMIN_PASSWORD, ROOT };
