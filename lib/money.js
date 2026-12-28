// Money other than ticket sales: donations and sponsors, expenses with approval, the budget, and closing the books.
const { q, tx, now, UserError } = require('./db');
const { log } = require('./audit');
const { assertBooksOpen, getEvent, today } = require('./catalog');
const { toCheck, flagged, pesos } = require('./orders');

const CATEGORIES = ['Talent / performers', 'Sound & lights', 'Stage & venue', 'Security & marshals', 'Permits & fees', 'Marketing & printing', 'Food & refreshments', 'Other'];
const INCOME_TYPES = ['Sponsorship', 'Donation', 'Love offering', 'Food & merchandise', 'Other income'];
const RECEIVED_VIA = ['Cash', 'GCash / bank', 'Cheque'];

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !Number.isNaN(Date.parse(s));
const pick = (list, v) => list.includes(v) ? v : list[list.length - 1];
function checkDate(s, what) {
  if (!isDate(s)) throw new UserError(`Enter the date ${what}.`);
  if (s > today()) throw new UserError(`The date ${what} can’t be in the future.`);
}

// ---------- other income ----------
const listIncome = (eventId) => q('SELECT * FROM income WHERE event_id = ? ORDER BY received_on DESC, id DESC').all(eventId);
function addIncome(i, by) {
  tx(() => {
    assertBooksOpen(i.eventId);
    if (!(i.amount > 0)) throw new UserError('Enter the amount received.');
    if (!i.source) throw new UserError('Enter who gave it, or “Anonymous”.');
    checkDate(i.receivedOn, 'it was received');
    const type = INCOME_TYPES.includes(i.type) ? i.type : 'Other income';
    const r = q(`INSERT INTO income (event_id, received_on, type, source, notes, amount, received_via, or_no, file_id, recorded_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(i.eventId, i.receivedOn, type, i.source, i.notes || '', i.amount, RECEIVED_VIA.includes(i.via) ? i.via : 'Cash', i.orNo || '', i.fileId || null, by.username, now());
    log(by, 'income', `Recorded ${pesos(i.amount)} ${type.toLowerCase()} from ${i.source}`, { eventId: i.eventId, entity: 'income', id: r.lastInsertRowid });
  });
}
function voidIncome(id, reason, by) {
  tx(() => {
    const i = q('SELECT * FROM income WHERE id = ?').get(id);
    if (!i || i.status === 'void') throw new UserError('This entry was already removed.');
    assertBooksOpen(i.event_id);
    if (!reason) throw new UserError('Write why this entry is being removed.');
    q(`UPDATE income SET status = 'void', closed_note = ? WHERE id = ?`).run(`${reason} (${by.name || by.username})`, id);
    log(by, 'income', `Removed ${pesos(i.amount)} from ${i.source}: ${reason}`, { eventId: i.event_id, entity: 'income', id });
  });
}

// ---------- expenses ----------
// Recorded -> approved by an admin who isn't the one who recorded it -> paid. Only paid expenses reduce the proceeds.
// If the site has a single admin, that admin may approve their own entries, and the report says so.
const otherAdmins = (by) => q(`SELECT COUNT(*) n FROM users WHERE active = 1 AND role = 'admin' AND username <> ?`).get(by.username).n > 0;
const listExpenses = (eventId) => q('SELECT * FROM expenses WHERE event_id = ? ORDER BY spent_on DESC, id DESC').all(eventId);
function expense(id) {
  const e = q('SELECT * FROM expenses WHERE id = ?').get(id);
  if (!e) throw new UserError('That expense no longer exists.');
  assertBooksOpen(e.event_id);
  return e;
}
const about = (e) => `${pesos(e.amount)} for ${e.description}${e.payee ? ` (${e.payee})` : ''}`;
const trace = (e) => ({ eventId: e.event_id, entity: 'expense', id: e.id });

function addExpense(x, by) {
  return tx(() => {
    assertBooksOpen(x.eventId);
    if (!(x.amount > 0)) throw new UserError('Enter the amount.');
    if (!x.description) throw new UserError('Write what the expense is for.');
    if (!isDate(x.spentOn)) throw new UserError('Enter the date of the expense.');
    if (x.paid) checkDate(x.spentOn, 'it was paid');
    const id = Number(q(`INSERT INTO expenses (event_id, spent_on, category, description, payee, or_no, file_id, amount, status, paid_on, recorded_by, created_at)
      VALUES (?,?,?,?,?,?,?,?,'submitted',?,?,?)`).run(x.eventId, x.spentOn, pick(CATEGORIES, x.category), x.description, x.payee || '', x.orNo || '', x.fileId || null, x.amount, x.paid ? x.spentOn : null, by.username, now()).lastInsertRowid);
    const e = q('SELECT * FROM expenses WHERE id = ?').get(id);
    log(by, 'expense', `Recorded ${about(e)}`, trace(e));
    if (by.role === 'admin' && !otherAdmins(by)) approveExpense(id, by);
    return q('SELECT status FROM expenses WHERE id = ?').get(id).status;
  });
}
function approveExpense(id, by) {
  tx(() => {
    const e = expense(id);
    if (e.status !== 'submitted') throw new UserError('This expense was already dealt with.');
    const own = e.recorded_by === by.username;
    if (own && otherAdmins(by)) throw new UserError('You recorded this expense, so another admin has to approve it.');
    q('UPDATE expenses SET status = ?, approved_by = ?, approved_at = ?, self_approved = ? WHERE id = ?').run(e.paid_on ? 'paid' : 'approved', by.username, now(), own ? 1 : 0, id);
    log(by, 'expense', `Approved ${about(e)}${own ? ' (own entry: the only admin)' : ''}`, trace(e));
  });
}
function rejectExpense(id, reason, by) {
  tx(() => {
    const e = expense(id);
    if (e.status !== 'submitted') throw new UserError('This expense was already dealt with.');
    if (!reason) throw new UserError('Write why it is not approved.');
    q(`UPDATE expenses SET status = 'rejected', closed_note = ? WHERE id = ?`).run(`${reason} (${by.name || by.username})`, id);
    log(by, 'expense', `Did not approve ${about(e)}: ${reason}`, trace(e));
  });
}
function payExpense(id, { paidOn, orNo, fileId }, by) {
  tx(() => {
    const e = expense(id);
    if (e.status !== 'approved') throw new UserError(e.status === 'submitted' ? 'This expense has to be approved before it is paid.' : 'This expense was already dealt with.');
    checkDate(paidOn, 'it was paid');
    q(`UPDATE expenses SET status = 'paid', paid_on = ?, or_no = COALESCE(NULLIF(?, ''), or_no), file_id = COALESCE(?, file_id) WHERE id = ?`).run(paidOn, orNo || '', fileId || null, id);
    log(by, 'expense', `Paid ${about(e)}`, trace(e));
  });
}
function addReceipt(id, { orNo, fileId }, by) {
  tx(() => {
    const e = expense(id);
    if (!orNo && !fileId) throw new UserError('Add the receipt number or a photo of the receipt.');
    q(`UPDATE expenses SET or_no = COALESCE(NULLIF(?, ''), or_no), file_id = COALESCE(?, file_id) WHERE id = ?`).run(orNo || '', fileId || null, id);
    log(by, 'expense', `Added the receipt for ${about(e)}`, trace(e));
  });
}
function voidExpense(id, reason, by) {
  tx(() => {
    const e = expense(id);
    if (['void', 'rejected'].includes(e.status)) throw new UserError('This expense was already removed.');
    if (by.role !== 'admin' && !(e.status === 'submitted' && e.recorded_by === by.username)) throw new UserError('Only an admin can remove this expense.');
    if (!reason) throw new UserError('Write why this expense is being removed.');
    q(`UPDATE expenses SET status = 'void', closed_note = ? WHERE id = ?`).run(`${reason} (${by.name || by.username})`, id);
    log(by, 'expense', `Removed ${about(e)}: ${reason}`, trace(e));
  });
}

// ---------- budget ----------
const getBudget = (eventId) => Object.fromEntries(q('SELECT category, amount FROM budgets WHERE event_id = ?').all(eventId).map((r) => [r.category, r.amount]));
function saveBudget(eventId, amounts, goal, by) {
  tx(() => {
    const ev = assertBooksOpen(eventId), before = { ...getBudget(eventId), goal: ev.income_goal };
    for (const c of CATEGORIES) {
      if (!(amounts[c] > 0)) q('DELETE FROM budgets WHERE event_id = ? AND category = ?').run(eventId, c);
      else q('INSERT INTO budgets VALUES (?,?,?) ON CONFLICT(event_id, category) DO UPDATE SET amount = excluded.amount').run(eventId, c, amounts[c]);
    }
    q('UPDATE events SET income_goal = ? WHERE id = ?').run(goal, eventId);
    const after = { ...getBudget(eventId), goal };
    if (JSON.stringify(before) !== JSON.stringify(after)) log(by, 'budget', 'Changed the budget', { eventId, entity: 'event', id: eventId, before, after });
  });
}

// ---------- closing the books ----------
// Anything unfinished would be stuck forever once the books are closed, so it has to be dealt with first.
function unfinished(eventId) {
  const n = (sql) => q(sql).get(eventId).n, list = [];
  const add = (count, one, many, href) => { if (count) list.push({ text: `${count} ${count === 1 ? one : many}`, href }); };
  add(toCheck(eventId).length, 'GCash or bank payment to check', 'GCash or bank payments to check', '/admin/payments');
  add(flagged(eventId).length, 'payment problem to sort out', 'payment problems to sort out', '/admin');
  add(n(`SELECT COUNT(*) n FROM orders WHERE event_id = ? AND status = 'pending' AND COALESCE(proof_status, '') <> 'submitted'`), 'unpaid reservation still open', 'unpaid reservations still open', '/admin/orders?status=pending');
  add(n('SELECT COUNT(*) n FROM shifts WHERE event_id = ? AND closed_at IS NULL'), 'cash box not counted yet', 'cash boxes not counted yet', '/admin/cash');
  add(n('SELECT COUNT(*) n FROM shifts WHERE event_id = ? AND closed_at IS NOT NULL AND confirmed_by IS NULL'), 'cash count to receive', 'cash counts to receive', '/admin/cash');
  add(n(`SELECT COUNT(*) n FROM expenses WHERE event_id = ? AND status = 'submitted'`), 'expense waiting for approval', 'expenses waiting for approval', '/admin/expenses');
  add(n(`SELECT COUNT(*) n FROM expenses WHERE event_id = ? AND status = 'approved'`), 'approved expense not marked as paid', 'approved expenses not marked as paid', '/admin/expenses');
  return list;
}
function closeBooks(eventId, by) {
  tx(() => {
    const ev = assertBooksOpen(eventId);
    const left = unfinished(eventId);
    if (left.length) throw new UserError('Finish these first: ' + left.map((l) => l.text).join(', ') + '.');
    q('UPDATE events SET locked_at = ?, locked_by = ?, on_sale = 0 WHERE id = ?').run(now(), by.username, eventId);
    log(by, 'books', `Closed the books of “${ev.name}”`, { eventId, entity: 'event', id: eventId });
  });
}
function reopenBooks(eventId, reason, by) {
  tx(() => {
    const ev = getEvent(eventId);
    if (!ev || !ev.locked_at) throw new UserError('The books are already open.');
    if (!reason) throw new UserError('Write why the books are being reopened.');
    q('UPDATE events SET locked_at = NULL, locked_by = NULL WHERE id = ?').run(eventId);
    log(by, 'books', `Reopened the books of “${ev.name}”: ${reason}`, { eventId, entity: 'event', id: eventId });
  });
}

module.exports = { CATEGORIES, INCOME_TYPES, RECEIVED_VIA, isDate, listIncome, addIncome, voidIncome,
  listExpenses, addExpense, approveExpense, rejectExpense, payExpense, addReceipt, voidExpense, otherAdmins,
  getBudget, saveBudget, unfinished, closeBooks, reopenBooks };
