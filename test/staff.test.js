const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { startSite, ADMIN_PASSWORD } = require('./helpers');

describe('staff accounts', () => {
  let s;
  before(async () => { s = await startSite({ env: { PUBLIC_URL: 'https://tickets.example.ph' } }); s.run('UPDATE events SET on_sale = 1'); });
  after(() => s.stop());

  test('each role opens only its own pages', async () => {
    const pages = ['/admin', '/admin/sell', '/admin/orders', '/admin/payments', '/admin/checkin', '/admin/income', '/admin/expenses', '/admin/budget', '/admin/cash', '/admin/report', '/admin/report.xlsx', '/admin/log', '/admin/events', '/admin/staff', '/admin/settings', '/admin/backup'];
    const may = { cashier: ['/admin/sell', '/admin/orders', '/admin/cash'], gate: ['/admin/checkin'], finance: ['/admin', '/admin/orders', '/admin/payments', '/admin/income', '/admin/expenses', '/admin/budget', '/admin/cash', '/admin/report', '/admin/report.xlsx', '/admin/log'] };
    for (const [role, list] of Object.entries(may)) {
      const p = await s.staff(role), seen = [];
      for (const page of pages) if ((await p.open(page)).status === 200) seen.push(page);
      assert.deepEqual(seen, list, role);
    }
    for (const page of pages) assert.notEqual((await s.person().open(page)).status, 200, page + ' without logging in');
  });

  test('each role can do only its own work, even by calling the address directly', async () => {
    const { order } = await s.order(), tries = { [`/admin/orders/${order.id}/refund`]: { reason: 'x' }, '/admin/events/1': { name: 'x', event_date: '2027-01-01T10:00', venue: 'x' }, '/admin/staff': { name: 'x', username: 'xyz', role: 'admin' }, '/admin/settings/names': { site_name: 'x' }, '/admin/report/close': { event: 1 }, '/admin/budget': { event: 1, goal: 5 }, '/admin/expenses/1/approve': {} };
    for (const role of ['cashier', 'gate', 'finance']) { const p = await s.staff(role, 'x' + role); for (const [url, form] of Object.entries(tries)) assert.match((await p.send(url, form)).error || '', /account can’t do this/, `${role} ${url}`); }
    const gate = await s.staff('gate', 'gate2'), cashier = await s.staff('cashier', 'cashier2');
    assert.match((await gate.send(`/admin/orders/${order.id}/cash`)).error, /can’t do this/);
    assert.match((await cashier.send('/admin/income', { event: 1, amount: 5 })).error, /can’t do this/);
    assert.match((await cashier.send('/admin/sell', { event: 1, qty_2: 1, method: 'comp', reason: 'friend' })).error, /Only an admin/);
  });

  test('password guessing is stopped, even with a faked address', async () => {
    let last;
    for (let i = 0; i < 12; i++) last = await s.person().send('/admin/login', { username: 'admin', password: 'guess' + i }, { 'X-Forwarded-For': `9.9.9.${i}, 7.7.7.7` });
    assert.match(last.error, /Too many wrong passwords/);
    assert.match((await s.person().send('/admin/login', { username: 'admin', password: ADMIN_PASSWORD }, { 'X-Forwarded-For': '7.7.7.7' })).error, /Too many/);
    assert.ok((await s.person().login('admin', ADMIN_PASSWORD)).redirect, 'other places can still log in');
  });

  test('switching an account off logs that person out at once', async () => {
    const p = await s.staff('finance', 'Leaving'), id = s.one(`SELECT id FROM users WHERE username = 'leaving'`).id;
    assert.equal((await p.open('/admin/report')).status, 200);
    await s.admin.send('/admin/staff/' + id, { name: 'Leaving', role: 'finance' });
    assert.notEqual((await p.open('/admin/report')).status, 200);
    assert.match((await p.login('leaving', p.password)).error, /Wrong username or password/);
  });

  test('the only admin cannot be removed', async () => {
    const id = s.one(`SELECT id FROM users WHERE username = 'admin'`).id;
    assert.match((await s.admin.send('/admin/staff/' + id, { name: 'Admin', role: 'gate', active: '1' })).error, /only admin/);
  });

  test('other websites cannot act for someone who is logged in', async () => {
    assert.equal((await s.admin.send('/admin/settings/names', { site_name: 'Hacked' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  });

  test('saved logins and passwords cannot be read back from the database', async () => {
    assert.ok(!s.all('SELECT token FROM sessions').some((r) => r.token === s.admin.cookies.sid));
    assert.ok(!s.all('SELECT pass_hash FROM users').some((r) => r.pass_hash.includes(ADMIN_PASSWORD)));
  });

  test('nobody can change or delete the activity log', () => {
    assert.ok(s.one('SELECT COUNT(*) n FROM audit_log').n > 0);
    assert.throws(() => s.run('DELETE FROM audit_log'), /cannot be changed/);
    assert.throws(() => s.run(`UPDATE audit_log SET summary = 'x'`), /cannot be changed/);
  });
});
