// The financial report. Always worked out from the actual orders, income and expenses, never typed in.
const { q } = require('./db');
const { getEvent, ticketTypes } = require('./catalog');
const { expireOrders, toCheck, pesos } = require('./orders');
const { listShifts, uncounted } = require('./shifts');
const { getBudget, CATEGORIES, INCOME_TYPES } = require('./money');
const gate = require('./gate');

const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);
const count = (n, one, many) => `${n.toLocaleString('en-PH')} ${n === 1 ? one : many}`;

function financeReport(eventId) {
  expireOrders();
  const ev = getEvent(eventId);
  const one = (sql) => q(sql).get(eventId), many = (sql) => q(sql).all(eventId);

  // ---- ticket sales ----
  const paid = one(`SELECT COUNT(*) n, COALESCE(SUM(total), 0) amt FROM orders WHERE event_id = ? AND status = 'paid' AND payment_method <> 'comp'`);
  const refunded = one(`SELECT COUNT(*) n, COALESCE(SUM(total), 0) amt FROM orders WHERE event_id = ? AND status = 'refunded'`);
  const pending = one(`SELECT COUNT(*) n, COALESCE(SUM(total), 0) amt FROM orders WHERE event_id = ? AND status = 'pending'`);
  const revenue = new Map(many(`SELECT i.ticket_type_id id, SUM(i.qty * i.unit_price) v FROM order_items i JOIN orders o ON o.id = i.order_id
    WHERE o.event_id = ? AND o.status = 'paid' GROUP BY 1`).map((r) => [r.id, r.v]));
  const used = new Map(many(`SELECT k.ticket_type_id id, SUM(k.status = 'used') used, SUM(k.status <> 'void') issued FROM tickets k JOIN orders o ON o.id = k.order_id
    WHERE o.event_id = ? GROUP BY 1`).map((r) => [r.id, r]));
  const types = ticketTypes(eventId).map((t) => ({ ...t, revenue: revenue.get(t.id) || 0, used: used.get(t.id)?.used || 0, issued: used.get(t.id)?.issued || 0 }));
  const byMethod = many(`SELECT payment_method method, COUNT(*) n, SUM(total) amt FROM orders WHERE event_id = ? AND status = 'paid' GROUP BY 1 ORDER BY amt DESC`);
  const daily = many(`SELECT day, SUM(orders) orders, SUM(tickets) tickets, SUM(sales) sales, SUM(refunds) refunds FROM (
      SELECT date(paid_at, '+8 hours') day, 1 orders, (SELECT SUM(qty) FROM order_items WHERE order_id = orders.id) tickets, total sales, 0 refunds
        FROM orders WHERE event_id = ?1 AND status IN ('paid','refunded') AND payment_method <> 'comp'
      UNION ALL SELECT date(COALESCE(closed_at, paid_at), '+8 hours'), 0, 0, 0, total FROM orders WHERE event_id = ?1 AND status = 'refunded')
    WHERE day IS NOT NULL GROUP BY day ORDER BY day`);

  // ---- other income and expenses ----
  const incomeByType = many(`SELECT type, COUNT(*) n, SUM(amount) amt FROM income WHERE event_id = ? AND status = 'recorded' GROUP BY type`)
    .sort((a, b) => INCOME_TYPES.indexOf(a.type) - INCOME_TYPES.indexOf(b.type));
  const otherIncome = sum(incomeByType, (r) => r.amt);
  const expenseByCategory = many(`SELECT category, COUNT(*) n, SUM(amount) amt FROM expenses WHERE event_id = ? AND status = 'paid' GROUP BY category`)
    .sort((a, b) => CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category));
  const expenses = sum(expenseByCategory, (r) => r.amt);
  const status = (s) => q(`SELECT COUNT(*) n, COALESCE(SUM(amount), 0) amt FROM expenses WHERE event_id = ? AND status = ?`).get(eventId, s);
  const toPay = status('approved'), toApprove = status('submitted');
  // PayMongo keeps its fee even when an order is refunded, so every fee counts.
  const fees = one('SELECT COALESCE(SUM(gateway_fee), 0) v FROM orders WHERE event_id = ?').v;

  // ---- cash ----
  const shifts = listShifts(eventId), oldCash = uncounted(eventId);
  const closed = shifts.filter((s) => s.closed_at);
  const overShort = sum(closed, (s) => s.counted - s.expected);

  const receipts = paid.amt + otherIncome, disbursements = expenses + fees;
  const net = receipts - disbursements + overShort;

  // ---- budget ----
  const targets = getBudget(eventId);
  const committed = new Map(many(`SELECT category, SUM(amount) amt FROM expenses WHERE event_id = ? AND status IN ('paid','approved') GROUP BY category`).map((r) => [r.category, r.amt]));
  const budget = CATEGORIES.filter((c) => targets[c] || committed.get(c)).map((c) => ({ category: c, target: targets[c] || 0, actual: committed.get(c) || 0 }));

  const f = {
    event: ev, gross: paid.amt + refunded.amt, refunds: refunded.amt, refundCount: refunded.n, netSales: paid.amt, paidOrders: paid.n, pending,
    types, ticketsSold: sum(types, (t) => t.sold - t.comps), comps: sum(types, (t) => t.comps), capacity: sum(types, (t) => t.capacity),
    byMethod, daily, incomeByType, otherIncome, receipts, expenseByCategory, expenses, fees, disbursements, overShort, net,
    toPay, toApprove, shifts, oldCash, budget, budgetTotal: sum(budget, (b) => b.target), goal: ev.income_goal, gate: gate.counts(eventId),
  };
  f.checks = crossChecks(f, eventId);
  return f;
}

// The questions an auditor would ask, answered automatically. ok: true, false, or null for "fine, but worth knowing".
function crossChecks(f, eventId) {
  const one = (sql) => q(sql).get(eventId), list = [];
  const check = (ok, label, detail) => list.push({ ok, label, detail });

  const t = one(`SELECT COALESCE(SUM((SELECT SUM(qty) FROM order_items WHERE order_id = o.id)), 0) paid,
    COALESCE(SUM((SELECT COUNT(*) FROM tickets WHERE order_id = o.id AND status <> 'void')), 0) issued FROM orders o WHERE event_id = ? AND status = 'paid'`);
  check(t.paid === t.issued, 'Tickets paid for = tickets issued', t.paid === t.issued ? count(t.issued, 'ticket', 'tickets') : `${t.paid} paid for, ${t.issued} issued`);

  const items = f.types.reduce((s, x) => s + x.revenue, 0);
  check(items === f.netSales, 'Tickets × price = ticket sales', items === f.netSales ? pesos(items) : `${pesos(items)} by ticket, ${pesos(f.netSales)} by order`);

  const wait = toCheck(eventId), bad = one(`SELECT COUNT(*) n FROM orders WHERE event_id = ? AND payment_method = 'transfer' AND status = 'paid' AND proof_status = 'rejected'`).n;
  const done = one(`SELECT COUNT(*) n FROM orders WHERE event_id = ? AND payment_method = 'transfer' AND status = 'paid' AND proof_status = 'confirmed'`).n;
  check(!wait.length && !bad, 'GCash and bank payments were found in the account',
    wait.length || bad ? [wait.length && `${wait.length} to check`, bad && `${bad} not found`].filter(Boolean).join(', ') : done ? count(done, 'payment matched', 'payments matched') : 'None so far');

  const demo = one(`SELECT COUNT(*) n, COALESCE(SUM(total), 0) amt FROM orders WHERE event_id = ? AND status = 'paid' AND payment_ref LIKE 'DEMO-%'`);
  const pm = one(`SELECT COUNT(*) n FROM orders WHERE event_id = ? AND status = 'paid' AND payment_method = 'online' AND payment_ref LIKE 'pay_%'`).n;
  check(!demo.n, 'Online payments were confirmed by PayMongo', demo.n ? `${count(demo.n, 'payment', 'payments')} made with the demo button (${pesos(demo.amt)}, no real money)` : pm ? count(pm, 'payment', 'payments') : 'None so far');

  const open = f.shifts.filter((s) => !s.closed_at && s.cash), unreceived = f.shifts.filter((s) => s.closed_at && !s.confirmed_by);
  const old = f.oldCash.reduce((s, x) => s + x.cash, 0);
  const cashOk = !open.length && !unreceived.length && !old;
  check(cashOk, 'All cash was counted and turned over', cashOk ? (f.shifts.length ? count(f.shifts.filter((s) => s.confirmed_by).length, 'cash count', 'cash counts') : 'No cash so far')
    : [open.length && `${open.length} still open`, unreceived.length && `${unreceived.length} not yet received by finance`, old && `${pesos(old)} from before cash counts existed`].filter(Boolean).join(', '));
  check(f.overShort === 0 ? true : null, 'Cash counted = cash sales', f.overShort === 0 ? 'No difference' : `${pesos(Math.abs(f.overShort))} ${f.overShort > 0 ? 'over' : 'short'} in total, explained in the cash counts`);

  const own = one(`SELECT COUNT(*) n FROM expenses WHERE event_id = ? AND status IN ('approved','paid') AND self_approved = 1`).n;
  check(f.toApprove.n ? false : own ? null : true, 'Expenses were approved by a second person',
    f.toApprove.n ? `${f.toApprove.n} waiting for approval` : own ? `${count(own, 'expense was', 'expenses were')} approved by the person who recorded ${own === 1 ? 'it' : 'them'}` : f.expenses ? 'All of them' : 'None so far');
  const bare = one(`SELECT COUNT(*) n FROM expenses WHERE event_id = ? AND status = 'paid' AND or_no = '' AND file_id IS NULL`).n;
  check(bare ? null : true, 'Paid expenses have a receipt', bare ? `${bare} without a receipt number or photo` : f.expenses ? 'All of them' : 'None so far');

  const twice = one(`SELECT COUNT(*) n FROM audit_log WHERE event_id = ? AND action = 'gate problem'`).n;
  check(!twice, 'Each ticket let in one person, once', twice ? `${count(twice, 'problem', 'problems')} at the gate, see the activity log` : f.gate.used ? count(f.gate.used, 'guest', 'guests') + ' checked in' : 'Nobody checked in yet');
  return list;
}

module.exports = { financeReport };
