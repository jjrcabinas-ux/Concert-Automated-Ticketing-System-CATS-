const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { startSite, evening } = require('./helpers');

describe('the gate', () => {
  let s, gate;
  before(async () => { s = await startSite(); gate = await s.staff('gate', 'Ben'); });
  after(() => s.stop());
  async function ticket(n = 1) {
    const { order } = await s.order({ qty_2: n });
    await s.admin.send(`/admin/orders/${order.id}/cash`);
    return s.all('SELECT * FROM tickets WHERE order_id = ? ORDER BY id', order.id);
  }
  const admit = (body, who = gate) => who.json('/admin/gate/admit', { event: 1, ...body });

  test('one ticket lets one person in, once', async () => {
    const [t] = await ticket(), twoGates = await Promise.all([admit({ code: t.code, scan: 'a' }), admit({ code: t.code, scan: 'b' })]);
    assert.deepEqual(twoGates.map((r) => r.ok).sort(), [false, true]);
    assert.equal(twoGates.find((r) => !r.ok).title, 'Already used');
  });

  test('a scan sent twice because of a bad connection is not a second guest', async () => {
    const [t] = await ticket();
    assert.equal((await admit({ code: t.code, scan: 'same' })).ok, true);
    assert.equal((await admit({ code: t.code, scan: 'same' })).ok, true);
  });

  test('it reads new ticket links, old QR codes and typed codes', async () => {
    const [a, b, c] = await ticket(3);
    assert.equal((await admit({ code: 'https://tickets.example.ph/t/' + a.code })).ok, true);
    assert.equal((await admit({ code: 'https://old.example.ph/admin/checkin?code=' + b.code })).ok, true);
    assert.equal((await admit({ code: ` ${c.code.toLowerCase().slice(0, 5)} ${c.code.slice(5)} ` })).ok, true);
    assert.equal((await admit({ code: 'NOTATICKET' })).why, 'unknown');
  });

  test('tickets for another concert, and refunded tickets, are refused', async () => {
    const [t] = await ticket(), [r] = await ticket();
    await s.admin.send('/admin/events', { name: 'Other concert', event_date: evening(90), venue: 'Plaza' });
    const other = s.one(`SELECT id FROM events WHERE name = 'Other concert'`).id, wrong = await gate.json('/admin/gate/admit', { event: other, code: t.code });
    assert.equal(wrong.why, 'other');
    assert.equal(s.one('SELECT status FROM tickets WHERE id = ?', t.id).status, 'valid');
    await s.admin.send(`/admin/orders/${r.order_id}/refund`, { reason: 'Sick', via: 'cash' });
    assert.equal((await admit({ code: r.code })).why, 'void');
  });

  test('scans made offline are sent later; a ticket let in twice is reported', async () => {
    const [a, b] = await ticket(2), at = new Date(Date.now() - 600e3).toISOString();
    await admit({ code: a.code, scan: 'online' });
    const r = await gate.json('/admin/gate/sync', { event: 1, scans: [{ code: a.code, scan: 'x1', at }, { code: b.code, scan: 'x2', at }] });
    assert.deepEqual(r.done.map((d) => d.ok), [false, true]);
    assert.equal(s.one('SELECT checked_in_at t FROM tickets WHERE id = ?', b.id).t, at);
    assert.deepEqual((await gate.json('/admin/gate/sync', { event: 1, scans: [{ code: b.code, scan: 'x2', at }] })).done.map((d) => d.ok), [true]);
    await s.admin.open('/admin/pick?event=1');
    assert.match((await s.admin.open('/admin/report')).text, /1 problem at the gate/);
  });

  test('the guest list kept on a gate phone holds no usable ticket codes', async () => {
    const [t] = await ticket(), text = (await gate.open('/admin/gate/data?event=1')).text;
    assert.ok(text.includes('Ana Cruz'));
    for (const { code } of s.all('SELECT code FROM tickets')) assert.ok(!text.includes(code));
    assert.ok(t);
  });

  test('gate staff can undo their own scan, not someone else’s', async () => {
    const [mine, theirs] = await ticket(2);
    await admit({ code: mine.code }); await admit({ code: theirs.code }, s.admin);
    assert.equal((await gate.json('/admin/gate/undo', { event: 1, ticket: mine.id })).ticket.status, 'valid');
    assert.match((await gate.json('/admin/gate/undo', { event: 1, ticket: theirs.id })).error, /Only an admin/);
    assert.equal((await admit({ code: mine.code })).ok, true);
  });

  test('an order cannot be refunded after someone came in on it', async () => {
    const [t] = await ticket(2);
    await admit({ code: t.code });
    assert.match((await s.admin.send(`/admin/orders/${t.order_id}/refund`, { reason: 'Sick' })).error, /already went through the gate/);
  });

  test('a ticket page shows staff a check-in button, and buyers just the ticket', async () => {
    const [t] = await ticket();
    assert.match((await gate.open('/t/' + t.code)).text, /Let them in/);
    assert.doesNotMatch((await s.person().open('/t/' + t.code)).text, /Let them in/);
    assert.equal(s.one('SELECT status FROM tickets WHERE id = ?', t.id).status, 'valid', 'opening the page does not use the ticket');
    // the button on that page, and then a refresh of the green screen
    const form = async () => Object.fromEntries([...(await gate.open('/t/' + t.code)).text.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const sent = await form(), post = async (f) => (await gate.open('/admin/checkin', { method: 'POST', body: new URLSearchParams(f).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).text;
    assert.match(await post(sent), /result ok/);
    const again = await post(sent);
    assert.match(again, /result ok/);
    assert.match(again, /Same check-in as at/);
    assert.match(await post({ event: 1, code: t.code, scan: 'another-page' }), /result bad.*Already used/s);
  });
});
