const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { startSite } = require('./helpers');

// Reads the sheets back out of an .xlsx file.
function unzip(buf) {
  const out = {};
  for (let at = 0; buf.readUInt32LE(at) === 0x04034b50;) { const size = buf.readUInt32LE(at + 18), n = buf.readUInt16LE(at + 26), name = buf.toString('utf8', at + 30, at + 30 + n); out[name] = zlib.inflateRawSync(buf.subarray(at + 30 + n, at + 30 + n + size)).toString('utf8'); at += 30 + n + size; }
  return out;
}

describe('the money', () => {
  let s, finance, cashier;
  before(async () => { s = await startSite(); finance = await s.staff('finance', 'Liza'); cashier = await s.staff('cashier', 'Mark'); });
  after(() => s.stop());
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const expense = (who, form) => who.send('/admin/expenses', { event: 1, description: 'Sound system', amount: '1000', category: 'Sound & lights', spent_on: today, ...form });
  const lastExpense = () => s.one('SELECT * FROM expenses ORDER BY id DESC LIMIT 1');

  test('cash count: change money and sales add up, a difference needs a reason, someone else receives it', async () => {
    await cashier.send('/admin/cash/open', { event: 1, float: '500' });
    await cashier.send('/admin/sell', { event: 1, qty_2: 2, method: 'cash', given: '1000' });             // ₱400
    assert.match(cashier.message, /₱600\.00 change/);
    const { order } = await s.order({ qty_2: 1 });
    await cashier.send(`/admin/orders/${order.id}/cash`);                                                 // ₱200
    assert.match((await cashier.open('/admin/cash')).text, /₱1,100\.00/);
    assert.match((await cashier.send('/admin/cash/close', { event: 1, p100000: 1, p5000: 1 })).error, /₱50\.00 short/);
    await cashier.send('/admin/cash/close', { event: 1, p100000: 1, p5000: 1, explanation: 'Wrong change given' });
    const shift = s.one('SELECT * FROM shifts');
    assert.deepEqual([shift.expected, shift.counted], [110000, 105000]);
    assert.match((await cashier.send(`/admin/cash/${shift.id}/receive`)).error, /can’t do this/);
    assert.ok((await finance.send(`/admin/cash/${shift.id}/receive`)).redirect);
  });

  test('an expense is approved by someone else before it can be paid', async () => {
    await expense(finance, {});
    const e = lastExpense();
    assert.equal(e.status, 'submitted');
    assert.match((await finance.send(`/admin/expenses/${e.id}/pay`, { paid_on: today })).error, /approved before it is paid/);
    assert.match((await finance.send(`/admin/expenses/${e.id}/approve`)).error, /can’t do this/);
    await s.admin.send(`/admin/expenses/${e.id}/approve`);
    await finance.send(`/admin/expenses/${e.id}/pay`, { paid_on: today, or_no: 'OR 1' });
    assert.equal(lastExpense().status, 'paid');
  });

  test('a single admin may approve their own expense, and it is marked; with two admins they may not', async () => {
    await expense(s.admin, { paid: '1', amount: '300' });
    assert.deepEqual([lastExpense().status, lastExpense().self_approved], ['paid', 1]);
    const second = await s.staff('admin', 'Second');
    await expense(s.admin, { paid: '1', amount: '250' });
    const e = lastExpense();
    assert.equal(e.status, 'submitted');
    assert.match((await s.admin.send(`/admin/expenses/${e.id}/approve`)).error, /another admin/);
    assert.ok((await second.send(`/admin/expenses/${e.id}/approve`)).redirect);
  });

  test('entries are never deleted, only removed with a reason', async () => {
    await expense(finance, { amount: '99' });
    const e = lastExpense();
    assert.match((await s.admin.send(`/admin/expenses/${e.id}/remove`, {})).error, /why/i);
    await s.admin.send(`/admin/expenses/${e.id}/remove`, { reason: 'Entered twice' });
    assert.equal(s.one('SELECT status FROM expenses WHERE id = ?', e.id).status, 'void');
    assert.ok(s.one(`SELECT 1 FROM audit_log WHERE entity = 'expense' AND entity_id = ? AND summary LIKE '%Entered twice%'`, e.id));
  });

  test('amounts that are not amounts are refused', async () => {
    for (const amount of ['', '-5', 'abc', '1e9', '12.345']) assert.ok((await expense(finance, { amount })).error, JSON.stringify(amount));
    await expense(finance, { amount: '₱1,234.50' });
    assert.equal(lastExpense().amount, 123450);
    await s.admin.send(`/admin/expenses/${lastExpense().id}/remove`, { reason: 'Test' });
  });

  test('the report matches figures worked out by hand', async () => {
    await finance.send('/admin/income', { event: 1, type: 'Donation', source: 'Anonymous', amount: '2500', received_on: today, via: 'Cash' });
    await finance.send('/admin/income', { event: 1, type: 'Sponsorship', source: 'Hardware store', amount: '4000.50', received_on: today, via: 'Cheque' });
    await s.admin.send('/admin/sell', { event: 1, qty_1: 3, method: 'comp', reason: 'Guest choir' });
    const r = await s.order({ qty_2: 0, qty_1: 1 });
    await cashier.send(`/admin/orders/${r.order.id}/cash`);                                               // ₱500, then refunded
    await s.admin.send(`/admin/orders/${r.order.id}/refund`, { reason: 'Sick', via: 'cash' });
    // In: tickets 400 + 200 + 500 - 500 refunded = 600, donation 2,500, sponsor 4,000.50. Out: 1,000 + 300 + 250. Cash short: 50.
    const text = (await finance.open('/admin/report')).text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    for (const line of ['Ticket sales, 3 orders ₱1,100.00', 'Less refunds, 1 order −₱500.00', 'Sponsorship ₱4,000.50', 'Donation ₱2,500.00', 'Total money in ₱7,100.50', 'Sound &amp; lights ₱1,550.00', 'Total money out ₱1,550.00', 'Cash short when counted −₱50.00', 'Net proceeds ₱5,500.50']) assert.ok(text.includes(line), line);
    assert.match(text, /Tickets paid for = tickets issued 6 tickets/);
  });

  test('Excel: same net proceeds, and nothing a buyer types can run as a formula', async () => {
    const evil = '=HYPERLINK("http://evil.example","Open")', { order } = await s.order({ buyer_name: evil });
    await s.admin.send(`/admin/orders/${order.id}/cash`);
    const r = await finance.open('/admin/report.xlsx'), sheets = unzip(r.buffer), summary = sheets['xl/worksheets/sheet1.xml'], payments = sheets['xl/worksheets/sheet2.xml'];
    assert.match(summary, /Net proceeds<\/t><\/is><\/c><c [^>]+><f>[^<]+<\/f><v>5700\.5<\/v>/);
    assert.match(payments, /t="inlineStr"><is><t xml:space="preserve">=HYPERLINK\(&quot;/);
    assert.doesNotMatch(payments, /<f>[^<]*HYPERLINK/);
  });

  test('a form sent twice after a lost connection is acted on once', async () => {
    const once = 'a'.repeat(20), sale = { event: 1, qty_2: 2, method: 'cash', once }, n = () => s.one('SELECT COUNT(*) n FROM orders').n, before = n();
    const first = await cashier.send('/admin/sell', sale), again = await cashier.send('/admin/sell', sale);
    assert.equal(first.redirect, again.redirect);
    assert.equal(n(), before + 1);
    await cashier.send('/admin/sell', { ...sale, once: 'c'.repeat(20) });                 // the next guest buys exactly the same
    assert.equal(n(), before + 2);
    const r = { buyer_name: 'Ana', mobile: '09175558888', payment_method: 'cash', qty_2: 1, once: 'b'.repeat(20) };
    assert.equal((await s.person().send('/event/1/order', r)).redirect, (await s.person().send('/event/1/order', r)).redirect);
    assert.equal(n(), before + 3);
    const { id } = s.one(`SELECT id FROM orders WHERE mobile = '09175558888'`);
    await s.admin.send(`/admin/orders/${id}/cancel`, { once: 'b'.repeat(20) });            // the same key on another address is a different form
    assert.equal(s.one('SELECT status FROM orders WHERE id = ?', id).status, 'cancelled');
  });

  test('several unpaid orders can be cancelled at once; paid ones are left alone', async () => {
    const ids = []; for (let i = 0; i < 4; i++) ids.push((await s.order()).order.id);
    await cashier.send(`/admin/orders/${ids[3]}/cash`);
    const r = await finance.open('/admin/orders/cancel', { method: 'POST', body: ids.map((id) => 'id=' + id).join('&'), headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'fetch' } });
    assert.equal(r.status, 200);
    assert.match(finance.message, /3 orders cancelled/);
    assert.deepEqual(ids.map((id) => s.one('SELECT status FROM orders WHERE id = ?', id).status), ['cancelled', 'cancelled', 'cancelled', 'paid']);
    assert.match((await cashier.send('/admin/orders/cancel', { id: ids[3] })).error, /can’t do this/);
  });

  test('the orders list shows every order, page by page', async () => {
    const add = s.db.prepare(`INSERT INTO orders (ref, token, event_id, buyer_name, mobile, payment_method, status, total, created_at) VALUES (?, ?, 1, 'Many', '0900', 'cash', 'cancelled', 0, '2026-12-01T00:00:00Z')`);
    s.db.exec('BEGIN'); for (let i = 0; i < 520; i++) add.run('M' + i, 'many' + i); s.db.exec('COMMIT');
    const seen = new Set();
    for (let page = 1; page <= 11; page++) for (const m of (await finance.open('/admin/orders?status=cancelled&page=' + page)).text.matchAll(/<b>(M\d+)<\/b>/g)) seen.add(m[1]);
    assert.equal(seen.size, 520);
  });

  test('closed books: unfinished work comes first, then nothing can change until an admin reopens them', async () => {
    const open = (await s.order()).order;
    assert.match((await s.admin.send('/admin/report/close', { event: 1 })).error, /Finish these first: .*unpaid reservation.*cash boxes not counted/);
    await s.admin.send(`/admin/orders/${open.id}/cancel`);
    for (const who of [s.admin, cashier]) {
      const due = s.one(`SELECT opening_float + (SELECT COALESCE(SUM(total), 0) FROM orders WHERE shift_id = shifts.id) d FROM shifts WHERE closed_at IS NULL AND username = ?`, who === s.admin ? 'admin' : 'mark');
      if (due) await who.send('/admin/cash/close', { event: 1, p10000: due.d / 10000 });
    }
    for (const { id } of s.all('SELECT id FROM shifts WHERE confirmed_by IS NULL')) await finance.send(`/admin/cash/${id}/receive`);
    assert.ok((await s.admin.send('/admin/report/close', { event: 1 })).redirect, 'closes when everything is settled');

    const paid = s.one(`SELECT id FROM orders WHERE status = 'paid' LIMIT 1`).id;
    const blocked = [[cashier, '/admin/sell', { event: 1, qty_2: 1, method: 'cash' }], [finance, '/admin/income', { event: 1, type: 'Donation', source: 'Late', amount: 5, received_on: today }], [finance, '/admin/expenses', { event: 1, description: 'Late', amount: 5, spent_on: today }],
      [s.admin, `/admin/orders/${paid}/refund`, { reason: 'Late' }], [s.admin, '/admin/budget', { event: 1, goal: 1 }], [s.admin, '/admin/events/1/types', { name: 'Late', price: 1, capacity: 1 }], [s.admin, '/admin/income/1/remove', { reason: 'Late' }], [s.admin, '/admin/expenses/1/remove', { reason: 'Late' }]];
    for (const [who, url, form] of blocked) assert.match((await who.send(url, form)).error || '', /books for this concert are closed/, url);
    assert.match((await s.order()).error, /closed/);
    assert.match((await s.admin.send('/admin/report/reopen', { event: 1 })).error, /why/i);
    await s.admin.send('/admin/report/reopen', { event: 1, reason: 'Missed a donation' });
    assert.ok((await finance.send('/admin/income', { event: 1, type: 'Donation', source: 'Late', amount: 5, received_on: today })).redirect);
  });
});
