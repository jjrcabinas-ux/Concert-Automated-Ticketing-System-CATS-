const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { startSite, tempDir } = require('./helpers');

describe('the site itself', () => {
  let s;
  before(async () => { s = await startSite(); });
  after(() => s.stop());

  test('a downloaded backup has every order, including the newest', async () => {
    for (let i = 0; i < 5; i++) await s.order();
    const r = await s.admin.open('/admin/backup'), file = path.join(tempDir(), 'copy.db');
    fs.writeFileSync(file, r.buffer);
    const copy = new DatabaseSync(file);
    assert.equal(copy.prepare('SELECT COUNT(*) n FROM orders').get().n, s.one('SELECT COUNT(*) n FROM orders').n);
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    copy.close();
    assert.ok(fs.readdirSync(path.join(s.dir, 'backups')).some((f) => f.startsWith('daily-')), 'the site keeps its own daily copy too');
  });

  test('every link on every staff page works', async () => {
    const seen = new Set(['/admin/logout']), queue = ['/admin', '/', '/find'], broken = [];
    while (queue.length) {
      const p = queue.shift();
      if (seen.has(p)) continue;
      seen.add(p);
      const r = await s.admin.open(p);
      if (r.status >= 400) broken.push(`${p} ${r.status}`);
      if (r.location) queue.push(new URL(r.location, s.url).pathname);
      if (r.type.includes('html')) {
        assert.doesNotMatch(r.text, /undefined|\[object Object\]|\bNaN\b/, p);
        for (const m of r.text.matchAll(/(?:href|src)="(\/[^"#]*)/g)) queue.push(m[1].replace(/&amp;/g, '&'));
      }
    }
    assert.deepEqual(broken, []);
    assert.ok(seen.size > 40);
  });

  test('a new hosted site does not sell tickets to the sample concert', async () => {
    const h = await startSite({ env: { PUBLIC_URL: 'https://tickets.example.ph' }, date: null });
    try { assert.match((await h.order()).error, /closed/); assert.match((await h.person().open('/')).text, /No concerts are on sale/); } finally { await h.stop(); }
  });
});

test('e-ticket emails: asked for only when set up, and sent when the payment is confirmed', async () => {
  const mails = [], srv = http.createServer(async (req, res) => { let b = ''; for await (const c of req) b += c; mails.push({ auth: req.headers.authorization, ...JSON.parse(b) }); res.end('{"id":"1"}'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const s = await startSite({ env: { RESEND_API_KEY: 're_x', EMAIL_FROM: 'Tickets <t@example.ph>', RESEND_API_URL: `http://127.0.0.1:${srv.address().port}` } });
  try {
    assert.match((await s.person().open('/event/1')).text, /name="email"/);
    const { order } = await s.order({ email: 'ana@example.ph' });
    assert.equal(mails.length, 0);
    await s.admin.send(`/admin/orders/${order.id}/cash`);
    for (let i = 0; i < 40 && !mails.length; i++) await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual([mails[0].auth, mails[0].to, mails[0].from], ['Bearer re_x', ['ana@example.ph'], 'Tickets <t@example.ph>']);
    assert.ok(mails[0].html.includes('/order/' + order.token));
  } finally { await s.stop(); srv.close(); }
  const plain = await startSite();
  try { assert.doesNotMatch((await plain.person().open('/event/1')).text, /name="email"/); } finally { await plain.stop(); }
});
