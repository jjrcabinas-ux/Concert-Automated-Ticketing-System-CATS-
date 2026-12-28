const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { startSite, evening } = require('./helpers');

describe('buying tickets', () => {
  let s;
  before(async () => { s = await startSite({ env: { PUBLIC_URL: 'https://tickets.example.ph' } }); s.run('UPDATE events SET on_sale = 1'); });
  after(() => s.stop());
  const held = (type) => s.one(`SELECT COALESCE(SUM(i.qty), 0) n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.ticket_type_id = ? AND o.status IN ('pending','paid')`, type).n;

  test('100 people going for the last 10 seats: exactly 10 are sold', async () => {
    s.run(`INSERT INTO ticket_types (id, event_id, name, price, capacity) VALUES (50, 1, 'Last seats', 10000, 10)`);
    const r = await Promise.all(Array.from({ length: 100 }, (_, i) => s.person().send('/event/1/order', { buyer_name: 'Buyer ' + i, mobile: '0918' + String(2000000 + i), payment_method: 'cash', qty_50: 1 }, { 'X-Forwarded-For': '10.1.0.' + i })));
    assert.equal(r.filter((x) => x.redirect).length, 10);
    assert.equal(held(50), 10);
    assert.match(r.find((x) => x.error).error, /sold out/);
  });

  test('one mobile number can hold at most one full order of unpaid seats', async () => {
    const mobile = '09170000001';
    assert.ok((await s.order({ mobile, qty_2: 10 })).redirect);
    assert.match((await s.order({ mobile, qty_2: 1 })).error, /already has 10 unpaid tickets/);
    assert.match((await s.order({ qty_2: 11 })).error, /up to 10/);
  });

  test('mobile numbers are accepted the way people write them', async () => {
    for (const [typed, saved] of [['0917 555 0001', '09175550001'], ['+63 917 555 0002', '09175550002'], ['9175550003', '09175550003']]) assert.equal((await s.order({ mobile: typed })).order.mobile, saved);
    assert.match((await s.order({ mobile: '032 255 1234' })).error, /11-digit/);
  });

  test('"Find my tickets" works however the numbers are typed', async () => {
    const { order } = await s.order({ mobile: '09175550009' });
    for (const [ref, mobile] of [[order.ref, '0917 555 0009'], [order.ref.toLowerCase(), '+639175550009'], [order.ref.slice(3), '0917-555-0009']]) assert.equal((await s.person().send('/find', { ref, mobile })).redirect, '/order/' + order.token);
    assert.match((await s.person().send('/find', { ref: order.ref, mobile: '09170000000' })).error, /No order matches/);
  });

  test('a reservation never holds seats past the start of the concert', async () => {
    const soon = new Date(Date.now() + 8 * 3600e3 + 5 * 3600e3).toISOString().slice(0, 16), was = s.one('SELECT event_date d FROM events WHERE id = 1').d;
    s.run('UPDATE events SET event_date = ? WHERE id = 1', soon);
    const { order } = await s.order();
    assert.equal(order.expires_at, new Date(soon + ':00+08:00').toISOString());
    s.run('UPDATE events SET event_date = ? WHERE id = 1', was);
  });

  test('sales stop when the concert starts, and at the time the organiser sets', async () => {
    const was = s.one('SELECT event_date d FROM events WHERE id = 1').d, local = (h) => new Date(Date.now() + (8 + h) * 3600e3).toISOString().slice(0, 16);
    s.run('UPDATE events SET event_date = ? WHERE id = 1', local(-1));
    assert.match((await s.order()).error, /closed/);
    s.run('UPDATE events SET event_date = ? WHERE id = 1', local(-30));
    assert.match((await s.order()).error, /over/);
    assert.match((await s.person().open('/event/1')).text, /This concert is over/);
    s.run('UPDATE events SET event_date = ?, sales_open = ? WHERE id = 1', was, local(2));
    assert.match((await s.order()).error, /not opened yet/);
    s.run('UPDATE events SET sales_open = NULL, sales_close = ? WHERE id = 1', local(-2));
    assert.match((await s.order()).error, /closed/);
    s.run('UPDATE events SET sales_close = NULL WHERE id = 1');
  });

  test('free tickets are given out right away, with nothing to pay', async () => {
    s.run(`INSERT INTO ticket_types (id, event_id, name, price, capacity) VALUES (51, 1, 'Free seats', 0, 20)`);
    const { order } = await s.order({ qty_2: 0, qty_51: 2, payment_method: 'online' });
    assert.equal(order.status, 'paid');
    assert.equal(s.one('SELECT COUNT(*) n FROM tickets WHERE order_id = ?', order.id).n, 2);
  });

  test('unpaid seats go back on sale, but not while a sent payment is being checked', async () => {
    await s.admin.send('/admin/settings/pay', { transfer_on: '1', transfer_details: 'GCash 0917', cash_on: '1', cash_place: 'the office' });
    const a = (await s.order({ qty_2: 0, qty_1: 2 })).order, b = await s.order({ qty_2: 0, qty_1: 3, payment_method: 'transfer' });
    await b.who.send(`/order/${b.order.token}/transfer`, { ref: '5012 345 678' });
    s.run(`UPDATE orders SET expires_at = '2020-01-01T00:00:00Z' WHERE id IN (?, ?)`, a.id, b.order.id);
    await s.person().open('/event/1');
    assert.equal(s.one('SELECT status FROM orders WHERE id = ?', a.id).status, 'cancelled');
    assert.equal(s.one('SELECT status FROM orders WHERE id = ?', b.order.id).status, 'pending');
  });

  test('a concert that is not on sale yet is private', async () => {
    await s.admin.send('/admin/events', { name: 'Surprise concert', event_date: evening(150), venue: 'Plaza' });
    const id = s.one(`SELECT id FROM events WHERE name = 'Surprise concert'`).id;
    const stranger = await s.person().open('/event/' + id);
    assert.equal(stranger.status, 404);
    assert.doesNotMatch(stranger.text, /Surprise concert/);
    assert.equal((await s.admin.open('/event/' + id)).status, 200);
  });

  test('a link cannot make the site show a message of its own', async () => {
    for (const p of ['/event/1?msg=Send+GCash+to+0999', '/event/1?err=Send+GCash+to+0999', '/find?msg=Send+GCash+to+0999']) assert.doesNotMatch((await s.person().open(p)).text, /Send GCash to 0999/);
  });

  test('typed text never becomes code', async () => {
    const typed = `<img src=x onerror=alert(1)>"'&`, safe = '&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;';
    const { order } = await s.order({ buyer_name: typed });
    await s.admin.send(`/admin/orders/${order.id}/cash`);
    await s.admin.open('/admin/pick?event=1');
    const inAddress = encodeURIComponent('/admin?' + typed);
    for (const [who, p] of [[s.person(), '/order/' + order.token], [s.admin, '/admin'], [s.admin, '/admin/orders'], [s.admin, '/admin/orders/' + order.id], [s.admin, '/admin/gate/list'], [s.admin, '/admin/log'],
      [s.admin, '/admin/orders?q=' + encodeURIComponent(typed)], [s.person(), '/admin/login?next=' + inAddress]]) {
      const { text } = await who.open(p);
      assert.ok(text.includes(safe), p + ' shows the text');
      assert.equal(text.split('onerror=alert(1)').length, text.split(safe).length, p + ' escapes every copy of it');
    }
    assert.match((await s.person().open('/event/1')).headers.get('content-security-policy'), /script-src 'self'/);
  });

  test('a buyer can change how they pay, or cancel an unpaid order', async () => {
    const { order, who } = await s.order();
    assert.ok((await who.send(`/order/${order.token}/method`, { method: 'transfer' })).redirect);
    assert.equal(s.one('SELECT payment_method m FROM orders WHERE id = ?', order.id).m, 'transfer');
    assert.ok((await who.send(`/order/${order.token}/cancel`)).redirect);
    assert.equal(s.one('SELECT status FROM orders WHERE id = ?', order.id).status, 'cancelled');
  });

  test('the demo payment button does not exist on a hosted site', async () => {
    assert.equal((await s.order({ payment_method: 'online' })).order.payment_method, 'transfer');       // online isn't offered, so the first real way is used
    const { order } = await s.order();
    assert.equal((await s.person().send('/pay/' + order.token)).status, 404);
  });
});
