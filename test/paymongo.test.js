const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { startSite, startPayMongo, wait } = require('./helpers');

describe('online payments with PayMongo', () => {
  let s, pm;
  before(async () => { pm = await startPayMongo(); s = await startSite({ env: { ...pm.env, PUBLIC_URL: 'https://tickets.example.ph' } }); s.run('UPDATE events SET on_sale = 1'); });
  after(async () => { await s.stop(); await pm.stop(); });
  const row = (id) => s.one('SELECT * FROM orders WHERE id = ?', id);
  const tickets = (id, status = 'valid') => s.one('SELECT COUNT(*) n FROM tickets WHERE order_id = ? AND status = ?', id, status).n;
  // An order with its payment page open.
  async function opened(form) {
    const o = await s.order({ payment_method: 'online', ...form });
    const page = await o.who.open('/pay/' + o.order.token);
    assert.match(page.location, /^https:\/\/checkout\.paymongo\.com/);
    return { ...o, order: row(o.order.id) };
  }
  async function paid(form) { const o = await opened(form); await pm.notify(s.url, pm.pay(o.order.gateway_id)); assert.equal(row(o.order.id).status, 'paid'); return { ...o, order: row(o.order.id) }; }

  test('tapping Pay twice opens one payment page', async () => {
    pm.state.delay = 120;
    const before = pm.sessions.size, { order, who } = await s.order({ payment_method: 'online' });
    const pages = await Promise.all([1, 2, 3].map(() => who.open('/pay/' + order.token)));
    pm.state.delay = 0;
    assert.equal(pm.sessions.size, before + 1);
    assert.equal(new Set(pages.map((p) => p.location)).size, 1);
  });

  test('requests that move money carry a key, so PayMongo never repeats them either', async () => {
    const { order } = await paid();
    await s.admin.send(`/admin/orders/${order.id}/refund`, { reason: 'Cannot come' });
    assert.ok(pm.keys.includes('checkout-' + order.token));
    assert.ok(pm.keys.includes('refund-' + order.payment_ref));
  });

  for (const layout of ['event', 'flat']) test(`a payment notice gives the tickets (${layout} layout), once`, async () => {
    const { order } = await opened({ qty_2: 2 }), session = pm.pay(order.gateway_id);
    for (let i = 0; i < 3; i++) assert.equal((await pm.notify(s.url, session, { layout })).status, 200);
    assert.equal(row(order.id).status, 'paid');
    assert.equal(tickets(order.id), 2);
    assert.equal(row(order.id).gateway_fee, 500);
  });

  test('a notice with a wrong signature is refused', async () => {
    const { order } = await opened();
    assert.equal((await pm.notify(s.url, pm.pay(order.gateway_id), { key: 'someone-else' })).status, 401);
    assert.equal(row(order.id).status, 'pending');
  });

  test('a payment page we lost track of is still matched by order number', async () => {
    const { order } = await opened(), session = pm.pay(order.gateway_id);
    s.run(`UPDATE orders SET gateway_id = 'cs_other' WHERE id = ?`, order.id);
    await pm.notify(s.url, session);
    assert.equal(row(order.id).status, 'paid');
  });

  test('if PayMongo is down, the buyer stays on their order and can try again', async () => {
    const { order, who } = await s.order({ payment_method: 'online' });
    pm.state.down = true;
    assert.equal((await who.open('/pay/' + order.token)).location, '/order/' + order.token);
    assert.match(who.message, /could not process|could not reach/);
    pm.state.down = false;
    assert.match((await who.open('/pay/' + order.token)).location, /checkout\.paymongo\.com/);
  });

  test('money that arrives late: tickets if seats are free, otherwise it goes back, once', async () => {
    const a = (await opened()).order;
    s.run(`UPDATE orders SET status = 'cancelled' WHERE id = ?`, a.id);
    await pm.notify(s.url, pm.pay(a.gateway_id));
    assert.equal(row(a.id).status, 'paid');

    s.run(`INSERT INTO ticket_types (id, event_id, name, price, capacity) VALUES (60, 1, 'One seat', 30000, 1)`);
    const b = (await opened({ qty_2: 0, qty_60: 1 })).order;
    s.run(`UPDATE orders SET status = 'cancelled' WHERE id = ?`, b.id);
    await s.order({ qty_2: 0, qty_60: 1 });                                  // someone else takes the last seat
    const session = pm.pay(b.gateway_id), n = pm.refunds.length;
    for (let i = 0; i < 2; i++) assert.equal((await pm.notify(s.url, session)).status, 200);
    assert.equal(row(b.id).status, 'cancelled');
    assert.equal(pm.refunds.length, n + 1);
    assert.equal(pm.refunds.at(-1).amount, 30000);
  });

  test('an order paid twice: the extra payment goes back', async () => {
    const { order } = await paid(), n = pm.refunds.length;
    await pm.notify(s.url, { id: 'cs_second', attributes: { reference_number: order.ref, payments: [{ id: 'pay_second', attributes: { amount: order.total, fee: 0, status: 'paid' } }] } });
    assert.equal(pm.refunds.length, n + 1);
    assert.equal(pm.refunds.at(-1).payment_id, 'pay_second');
    assert.equal(row(order.id).status, 'paid');
  });

  test('a wrong amount gives no ticket and asks a person to look', async () => {
    const { order } = await opened();
    await pm.notify(s.url, pm.pay(order.gateway_id, { amount: 100 }));
    assert.equal(row(order.id).status, 'pending');
    assert.match(row(order.id).flag, /₱1\.00 but the order is ₱200\.00/);
    assert.match((await s.admin.open('/admin')).text, /Sort it out/);
  });

  test('a ticket cannot be used while its refund is on the way', async () => {
    const { order } = await paid(), code = s.one('SELECT code FROM tickets WHERE order_id = ?', order.id).code;
    pm.state.delay = 300;
    const refund = s.admin.send(`/admin/orders/${order.id}/refund`, { reason: 'Cannot come' });
    await wait(100);
    const gate = await s.admin.json('/admin/gate/admit', { event: 1, code });
    pm.state.delay = 0;
    await refund;
    assert.equal(gate.ok, false);
    assert.equal(gate.why, 'void');
    assert.equal(row(order.id).refund_state, 'sent');
    assert.equal(pm.refunds.at(-1).payment_id, order.payment_ref);
  });

  test('if PayMongo refuses a refund, the sale and its tickets stand', async () => {
    const { order } = await paid();
    pm.state.refuseRefunds = true;
    assert.match((await s.admin.send(`/admin/orders/${order.id}/refund`, { reason: 'Cannot come' })).error, /did not accept/);
    pm.state.refuseRefunds = false;
    assert.equal(row(order.id).status, 'paid');
    assert.equal(tickets(order.id), 1);
  });

  test('if PayMongo does not answer, the tickets stay cancelled and a person is asked to check', async () => {
    const { order } = await paid();
    pm.state.silentRefunds = true;
    await s.admin.send(`/admin/orders/${order.id}/refund`, { reason: 'Cannot come' });
    pm.state.silentRefunds = false;
    assert.equal(row(order.id).status, 'refunded');
    assert.match(row(order.id).flag, /Check in PayMongo/);
    assert.equal(tickets(order.id), 0);
  });

  test('cash is refused for an order that was just paid online', async () => {
    const { order } = await opened();
    pm.pay(order.gateway_id);                                                // paid, but the notice hasn't arrived yet
    assert.match((await s.admin.send(`/admin/orders/${order.id}/cash`)).error, /just paid online/);
    assert.equal(row(order.id).payment_method, 'online');
    assert.equal(row(order.id).status, 'paid');
  });

  test('a refund cut off by a restart is put in front of a person', async () => {
    const a = (await paid()).order, b = (await paid()).order;
    pm.state.delay = 1500;                                                   // PayMongo is slow, and the site goes down while waiting
    const lost = [s.admin.send(`/admin/orders/${a.id}/refund`, { reason: 'Cannot come' }),
      pm.notify(s.url, { id: 'cs_third', attributes: { reference_number: b.ref, payments: [{ id: 'pay_third', attributes: { amount: b.total, fee: 0, status: 'paid' } }] } })].map((p) => p.catch(() => 'cut off'));
    await wait(400);
    await s.kill();
    assert.deepEqual(await Promise.all(lost), ['cut off', 'cut off']);
    pm.state.delay = 0;
    s = await startSite({ env: { ...pm.env, PUBLIC_URL: 'https://tickets.example.ph' }, dir: s.dir });
    assert.match(row(a.id).flag, /Check in PayMongo that the ₱200\.00 refund/);
    assert.match(row(b.id).flag, /Check in PayMongo that ₱200\.00 went back to Ana Cruz \(payment pay_third, paid twice\)/);
    assert.equal(tickets(a.id), 0);
    assert.equal(tickets(b.id), 1);
    assert.match((await s.admin.open('/admin')).text, /pay_third/);
  });
});
