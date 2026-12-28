// The financial report as an Excel workbook. The Summary is made of formulas over the detail sheets,
// so a bookkeeper can click any figure and trace it back to the orders, donations and expenses behind it.
const { q } = require('./db');
const { workbook } = require('./xlsx');
const { financeReport } = require('./report');
const { listIncome, listExpenses } = require('./money');
const { PIECES } = require('./shifts');
const { isOver } = require('./catalog');
const settings = require('./settings');

const METHOD = { online: 'Online (PayMongo)', transfer: 'GCash / bank', cash: 'Cash', free: 'Free ticket', comp: 'Complimentary' };
const peso = (c, s = 'money') => ({ v: (c || 0) / 100, s });
const sums = (f, c, s = 'money') => ({ f, v: (c || 0) / 100, s });
// Headings: ">Amount" is right-aligned over numbers, "|Status" leaves a little room after a number column.
const head = (...cells) => cells.map((c) => (c[0] === '>' ? { v: c.slice(1), s: 'headnum' } : c[0] === '|' ? { v: c.slice(1), s: 'headafter' } : { v: c, s: 'head' }));
const after = (v) => ({ v, s: 'after' }), some = (c) => (c ? peso(c) : null);
const day = (d) => (d ? { v: d, s: 'date' } : null), time = (d) => (d ? { v: d, s: 'datetime' } : null);

function reportWorkbook(eventId) {
  const f = financeReport(eventId), ev = f.event;
  const names = new Map(q('SELECT username, name FROM users').all().map((u) => [u.username, u.name || u.username]));
  const who = (u) => names.get(u) || u || '';
  const title = (t) => [[{ v: t, s: 'title' }], [{ v: ev.name, s: 'muted' }], []];
  const last = (rows) => Math.max(rows, 5);                   // sheets with no entries still give the formulas a valid range

  // ---- detail sheets ----
  const orders = q(`SELECT o.*, (SELECT GROUP_CONCAT(i.qty || ' × ' || t.name, ', ') FROM order_items i JOIN ticket_types t ON t.id = i.ticket_type_id WHERE i.order_id = o.id) items,
      (SELECT SUM(qty) FROM order_items WHERE order_id = o.id) qty FROM orders o WHERE event_id = ? AND status IN ('paid','refunded') ORDER BY paid_at`).all(eventId);
  const payments = { name: 'Payments', head: 4, landscape: true, widths: [21, 13, 26, 30, 9, 19, 26, 14, 14, 13, 20, 21, 30],
    rows: [...title('Payments for tickets'), head('Paid on', 'Order', 'Buyer', 'Tickets', '>Qty', '|Paid by', 'Reference no.', '>Amount', '>Refunded', '>PayMongo fee', '|Received or confirmed by', 'Refunded on', 'Refund details'),
      ...orders.map((o) => [time(o.paid_at), o.ref, o.buyer_name, o.items, { v: o.qty, s: 'int' }, after(METHOD[o.payment_method]), o.payment_ref, peso(o.total), some(o.status === 'refunded' ? o.total : 0), some(o.gateway_fee),
        after(o.verified_by ? who(o.verified_by) : o.received_by ? who(o.received_by) : o.payment_method !== 'online' ? '' : /^DEMO/.test(o.payment_ref) ? 'Demo button' : 'PayMongo'), o.status === 'refunded' ? time(o.closed_at) : null, o.refund_reason ? `${o.refund_reason}${o.refund_via ? ` (${o.refund_via})` : ''}` : ''])] };
  const pn = last(orders.length + 4);

  const inc = listIncome(eventId).filter((i) => i.status === 'recorded').reverse();
  const income = { name: 'Other income', head: 4, landscape: true, widths: [15, 21, 32, 34, 14, 15, 17, 20],
    rows: [...title('Donations, sponsors and other income'), head('Received on', 'Type', 'From', 'Notes', '>Amount', '|Received as', 'Receipt no.', 'Recorded by'),
      ...inc.map((i) => [day(i.received_on), i.type, i.source, i.notes, peso(i.amount), after(i.received_via), i.or_no, who(i.recorded_by)])] };
  const inn = last(inc.length + 4);

  const words = { submitted: 'Waiting for approval', approved: 'Approved, not yet paid', paid: 'Paid', rejected: 'Not approved', void: 'Removed' };
  const exp = listExpenses(eventId).reverse();
  const expenses = { name: 'Expenses', head: 4, landscape: true, widths: [15, 23, 36, 24, 14, 22, 16, 11, 20, 24, 34],
    rows: [...title('Expenses'), head('Date', 'Category', 'What for', 'Paid to', '>Amount', '|Status', 'Receipt no.', 'Photo', 'Recorded by', 'Approved by', 'Notes'),
      ...exp.map((e) => [day(e.paid_on || e.spent_on), e.category, e.description, e.payee, peso(e.amount), after(words[e.status]), e.or_no, e.file_id ? 'Yes' : '', who(e.recorded_by), e.approved_by ? who(e.approved_by) + (e.self_approved ? ' (own entry)' : '') : '', e.closed_note])] };
  const en = last(exp.length + 4);

  const cash = { name: 'Cash counts', head: 4, landscape: true, widths: [22, 21, 21, 14, 14, 14, 14, 14, 34, 22, ...PIECES.map(() => 8)],
    rows: [...title('Cash counts'), head('Cashier', 'Opened', 'Counted', '>Change money', '>Cash sales', '>Should have', '>Counted cash', '>Over / (short)', '|Explanation', 'Received by', ...PIECES.map((p) => '>₱' + p / 100)),
      ...f.shifts.slice().reverse().map((s, i) => [s.cashier, time(s.opened_at), time(s.closed_at), peso(s.opening_float), peso(s.cash), sums(`D${i + 5}+E${i + 5}`, s.due), s.closed_at ? peso(s.counted) : null,
        s.closed_at ? sums(`G${i + 5}-F${i + 5}`, s.counted - s.expected) : null, after(s.closed_at ? s.explanation : 'Still open'), who(s.confirmed_by), ...PIECES.map((p) => (s.pieces?.[p] ? { v: s.pieces[p], s: 'int' } : null))])] };
  const cn = last(f.shifts.length + 4);

  const tn = f.types.length + 4;
  const types = { name: 'Ticket types', head: 4, landscape: true, widths: [30, 13, 11, 11, 15, 13, 15, 13, 12],
    rows: [...title('Sales and attendance by ticket type'), head('Ticket type', '>Price now', '>Seats', '>Sold', '>Complimentary', '>Still free', '>Sales', '>Came in', isOver(ev) ? '>No-shows' : '>Not in yet'),
      ...f.types.map((t, i) => [t.name, peso(t.price), { v: t.capacity, s: 'int' }, { v: t.sold - t.comps, s: 'int' }, { v: t.comps, s: 'int' }, { f: `C${i + 5}-D${i + 5}-E${i + 5}`, v: t.capacity - t.sold, s: 'int' }, peso(t.revenue), { v: t.used, s: 'int' }, { f: `D${i + 5}+E${i + 5}-H${i + 5}`, v: t.sold - t.used, s: 'int' }]),
      [{ v: 'Total', s: 'subtotal' }, { v: '', s: 'subtotal' }, ...['C', 'D', 'E', 'F'].map((c, i) => ({ f: `SUM(${c}5:${c}${tn})`, v: f.types.reduce((s, t) => s + [t.capacity, t.sold - t.comps, t.comps, t.capacity - t.sold][i], 0), s: 'subtotalint' })),
        sums(`SUM(G5:G${tn})`, f.netSales, 'subtotalmoney'), ...['H', 'I'].map((c, i) => ({ f: `SUM(${c}5:${c}${tn})`, v: f.types.reduce((s, t) => s + (i ? t.sold - t.used : t.used), 0), s: 'subtotalint' }))]] };

  const daily = { name: 'Daily sales', head: 4, widths: [16, 11, 11, 15, 15, 15],
    rows: [...title('Ticket sales per day'), head('Date', '>Orders', '>Tickets', '>Sales', '>Refunds', '>Net'),
      ...f.daily.map((d, i) => [day(d.day), { v: d.orders, s: 'int' }, { v: d.tickets, s: 'int' }, peso(d.sales), some(-d.refunds), sums(`D${i + 5}+E${i + 5}`, d.sales - d.refunds)])] };

  const budget = f.budget.length ? { name: 'Budget', head: 4, widths: [30, 16, 18, 16],
    rows: [...title('Budget and actual spending'), head('Category', '>Budget', '>Approved and paid', '>Left'),
      ...f.budget.map((b, i) => [b.category, peso(b.target), sums(`SUMIFS(Expenses!$E$5:$E$${en},Expenses!$B$5:$B$${en},A${i + 5},Expenses!$F$5:$F$${en},"Paid")+SUMIFS(Expenses!$E$5:$E$${en},Expenses!$B$5:$B$${en},A${i + 5},Expenses!$F$5:$F$${en},"Approved, not yet paid")`, b.actual), sums(`B${i + 5}-C${i + 5}`, b.target - b.actual)]),
      [{ v: 'Total', s: 'subtotal' }, ...['B', 'C', 'D'].map((c, i) => sums(`SUM(${c}5:${c}${f.budget.length + 4})`, f.budget.reduce((s, b) => s + [b.target, b.actual, b.target - b.actual][i], 0), 'subtotalmoney'))]] } : null;

  const log = q('SELECT * FROM audit_log WHERE event_id = ? OR event_id IS NULL ORDER BY id').all(eventId);
  const activity = { name: 'Activity log', head: 4, landscape: true, widths: [22, 18, 12, 16, 90], rows: [...title('Who did what, and when'), head('When', 'Who', 'Role', 'About', 'What happened'),
    ...log.map((l) => [time(l.at), who(l.username), l.role, l.action, { v: l.summary, s: 'wrap' }])] };

  // ---- summary ----
  const rows = [[{ v: 'Statement of receipts and disbursements', s: 'title' }], [{ v: ev.name, s: 'bold' }], [{ v: [settings.get('org_name'), ev.venue].filter(Boolean).join(', '), s: 'muted' }],
    ['Date of the concert', time(ev.event_date + ':00+08:00')], ['Report made on', time(new Date().toISOString())], ['Books', ev.locked_at ? 'Closed by ' + who(ev.locked_by) : 'Still open, figures can change'], []];
  const at = () => rows.length + 1, line = (label, cell, style) => { rows.push([style ? { v: label, s: style } : label, cell]); return rows.length; };
  rows.push(head('Money in', '>Amount'));
  const a1 = line('Ticket sales', sums(`SUM(Payments!$H$5:$H$${pn})`, f.gross));
  line('Less refunds', sums(`-SUM(Payments!$I$5:$I$${pn})`, -f.refunds));
  f.incomeByType.forEach((i) => line(i.type, sums(`SUMIFS('Other income'!$E$5:$E$${inn},'Other income'!$B$5:$B$${inn},A${at()})`, i.amt)));
  const inTotal = line('Total money in', sums(`SUM(B${a1}:B${rows.length})`, f.receipts, 'subtotalmoney'), 'subtotal');
  rows.push([], head('Money out', '>Amount'));
  const b1 = at();
  f.expenseByCategory.forEach((e) => line(e.category, sums(`SUMIFS(Expenses!$E$5:$E$${en},Expenses!$B$5:$B$${en},A${at()},Expenses!$F$5:$F$${en},"Paid")`, e.amt)));
  line('Online payment fees (PayMongo)', sums(`SUM(Payments!$J$5:$J$${pn})`, f.fees));
  const outTotal = line('Total money out', sums(`SUM(B${b1}:B${rows.length})`, f.disbursements, 'subtotalmoney'), 'subtotal');
  rows.push([]);
  const os = line('Cash over / (short) when counted', sums(`SUM('Cash counts'!$H$5:$H$${cn})`, f.overShort));
  line('Net proceeds', sums(`B${inTotal}-B${outTotal}+B${os}`, f.net, 'totalmoney'), 'total');
  if (ev.purpose) rows.push([{ v: 'For: ' + ev.purpose, s: 'muted' }]);
  if (f.toPay.n || f.toApprove.n || f.pending.n) {
    rows.push([], [{ v: 'Not included above', s: 'bold' }]);
    if (f.toPay.n) line('Approved expenses still to be paid', peso(f.toPay.amt));
    if (f.toApprove.n) line('Expenses waiting for approval', peso(f.toApprove.amt));
    if (f.pending.n) line('Unpaid ticket reservations', peso(f.pending.amt));
  }
  rows.push([], head('How ticket sales were paid', '>Amount'));
  f.byMethod.filter((m) => m.amt).forEach((m) => line(METHOD[m.method], sums(`SUMIFS(Payments!$H$5:$H$${pn},Payments!$F$5:$F$${pn},A${at()})-SUMIFS(Payments!$I$5:$I$${pn},Payments!$F$5:$F$${pn},A${at()})`, m.amt)));
  rows.push([], head('Cross-checks', 'Result'));
  f.checks.forEach((c) => rows.push([c.label, { v: `${c.ok === true ? 'OK' : c.ok === false ? 'CHECK' : 'NOTE'}: ${c.detail}`, s: c.ok === false ? 'bold' : 'text' }]));
  rows.push([], []);
  for (const [label, key] of [['Prepared by', 'sign_prepared'], ['Reviewed by', 'sign_reviewed'], ['Approved by', 'sign_approved']]) rows.push([{ v: label, s: 'muted' }], [], [{ v: settings.get(key), s: 'sign' }, { v: '', s: 'sign' }], [{ v: 'Name and signature', s: 'muted' }, { v: 'Date', s: 'muted' }], []);

  return workbook([{ name: 'Summary', widths: [46, 40], rows }, payments, types, daily, income, expenses, budget, cash, activity].filter(Boolean));
}

module.exports = { reportWorkbook, METHOD };
