const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { startSite } = require('./helpers');

describe('GCash and bank transfers', () => {
  let s, finance, cashier;
  before(async () => {
    s = await startSite();
    await s.admin.send('/admin/settings/pay', { transfer_on: '1', transfer_details: 'GCash 0917 555 0142', cash_on: '1', cash_place: 'the office' });
    finance = await s.staff('finance', 'Liza'); cashier = await s.staff('cashier', 'Mark');
  });
  after(() => s.stop());
  const row = (id) => s.one('SELECT * FROM orders WHERE id = ?', id);
  async function sent(ref) {
    const o = await s.order({ payment_method: 'transfer' }), r = await o.who.send(`/order/${o.order.token}/transfer`, { ref });
    return { ...o, r, order: row(o.order.id) };
  }

  test('no ticket until finance has found the payment', async () => {
    const { order } = await sent('5012 345 000001');
    assert.equal(order.status, 'pending');
    assert.equal(s.one('SELECT COUNT(*) n FROM tickets WHERE order_id = ?', order.id).n, 0);
    assert.match((await finance.send(`/admin/payments/${order.id}/confirm`, { last4: '9999' })).error, /don’t match/);
    assert.ok((await finance.send(`/admin/payments/${order.id}/confirm`, { last4: '0001' })).redirect);
    assert.equal(row(order.id).status, 'paid');
    assert.equal(row(order.id).verified_by, 'liza');
    assert.match((await finance.send(`/admin/payments/${order.id}/confirm`, { last4: '0001' })).error, /already been dealt with/);
    assert.equal(s.one('SELECT COUNT(*) n FROM tickets WHERE order_id = ?', order.id).n, 1);
  });

  test('one reference number works for one order only', async () => {
    await sent('5012 345 000002');
    assert.match((await sent('5012-345-000002')).r.error, /already used/);
    assert.match((await cashier.send('/admin/sell', { event: 1, qty_2: 1, method: 'transfer', ref: '5012345000002' })).error, /already used/);
  });

  test('a payment that was not found: the buyer sees why and can send the right number', async () => {
    const { order, who } = await sent('5012 345 000003');
    await finance.send(`/admin/payments/${order.id}/reject`, { reason: 'We received ₱100 instead of ₱200' });
    assert.match((await who.open('/order/' + order.token)).text, /We received ₱100 instead of ₱200/);
    assert.ok((await who.send(`/order/${order.token}/transfer`, { ref: '5012 345 000004' })).redirect);
    assert.equal(row(order.id).proof_status, 'submitted');
  });

  test('a receipt picture is private, and only real pictures are accepted', async () => {
    const { order, who } = await s.order({ payment_method: 'transfer' });
    const up = (body, type) => who.open(`/order/${order.token}/proof`, { method: 'POST', body, headers: { 'Content-Type': type, 'X-Requested-With': 'fetch' } });
    assert.equal((await up('<html>not a picture</html>', 'image/png')).status, 400);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
    const { id } = JSON.parse((await up(png, 'image/png')).text);
    await who.send(`/order/${order.token}/transfer`, { ref: '5012 345 000005', file_id: id });
    assert.equal(row(order.id).proof_file, id);
    assert.equal((await finance.open('/admin/files/' + id)).type, 'image/png');
    assert.notEqual((await cashier.open('/admin/files/' + id)).status, 200);
    assert.equal((await s.person().open('/files/' + s.one('SELECT token FROM files WHERE id = ?', id).token)).status, 404);
  });

  test('GCash at the booth: tickets right away, checked later by someone else', async () => {
    assert.ok((await s.admin.send('/admin/sell', { event: 1, qty_2: 1, method: 'transfer', ref: '7700 000 0001' })).redirect);
    const o = s.one(`SELECT * FROM orders WHERE payment_ref = '77000000001'`);
    assert.equal(o.status, 'paid');
    assert.match((await s.admin.send(`/admin/payments/${o.id}/confirm`, { last4: '0001' })).error, /someone else has to confirm/);
    await finance.send(`/admin/payments/${o.id}/reject`, { reason: 'No such payment' });
    assert.match(row(o.id).flag, /was not found in the account/);
    // The admin undoes the sale. No money came in, so nothing counts as a refund.
    await s.admin.send(`/admin/orders/${o.id}/refund`, { reason: 'Never paid' });
    assert.equal(row(o.id).status, 'cancelled');
    assert.equal(s.one(`SELECT COUNT(*) n FROM tickets WHERE order_id = ? AND status = 'void'`, o.id).n, 1);
  });
});
