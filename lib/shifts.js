// Cash counts. Every peso a cashier takes belongs to that cashier's open cash box until it is counted and turned over.
const { q, tx, now, UserError } = require('./db');
const { log } = require('./audit');
const { assertBooksOpen } = require('./catalog');

const PIECES = [100000, 50000, 20000, 10000, 5000, 2000, 1000, 500, 100, 25];   // bills and coins, in centavos
const pesos = (c) => (c < 0 ? '−₱' : '₱') + (Math.abs(c) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const openShift = (eventId, username) => q('SELECT * FROM shifts WHERE event_id = ? AND username = ? AND closed_at IS NULL').get(eventId, username);
const getShift = (id) => q('SELECT * FROM shifts WHERE id = ?').get(id);

// Cash taken into this box. A refund later is a separate payment out, so it does not change what the cashier collected.
function collected(shiftId) {
  return q(`SELECT COUNT(*) orders, COALESCE(SUM(total), 0) cash FROM orders WHERE shift_id = ? AND payment_method = 'cash' AND status IN ('paid','refunded')`).get(shiftId);
}
const withTotals = (s) => { const c = collected(s.id); return { ...s, orders: c.orders, cash: c.cash, due: s.opening_float + c.cash, pieces: s.pieces ? JSON.parse(s.pieces) : null }; };

function startShift(eventId, float, by) {
  return tx(() => {
    assertBooksOpen(eventId);
    if (openShift(eventId, by.username)) throw new UserError('Your cash box is already open.');
    const id = Number(q('INSERT INTO shifts (event_id, username, opened_at, opening_float) VALUES (?,?,?,?)').run(eventId, by.username, now(), float).lastInsertRowid);
    log(by, 'cash count', `Opened a cash box with ${pesos(float)} change money`, { eventId, entity: 'shift', id });
    return getShift(id);
  });
}
// Taking cash without opening a box first just opens one, so nobody is stopped at the booth.
const shiftFor = (eventId, by) => openShift(eventId, by.username) || startShift(eventId, 0, by);

function setFloat(eventId, float, by) {
  tx(() => {
    const s = openShift(eventId, by.username);
    if (!s) return startShift(eventId, float, by);
    if (s.opening_float === float) return;
    q('UPDATE shifts SET opening_float = ? WHERE id = ?').run(float, s.id);
    log(by, 'cash count', `Changed the change money from ${pesos(s.opening_float)} to ${pesos(float)}`, { eventId, entity: 'shift', id: s.id });
  });
}

function closeShift(eventId, { pieces, explanation }, by) {
  return tx(() => {
    assertBooksOpen(eventId);
    const s = openShift(eventId, by.username);
    if (!s) throw new UserError('You don’t have an open cash box.');
    const { due } = withTotals(s);
    const counted = PIECES.reduce((sum, p) => sum + p * (pieces[p] || 0), 0), diff = counted - due;
    if (diff && !explanation) throw new UserError(`The cash is ${pesos(Math.abs(diff))} ${diff > 0 ? 'over' : 'short'}. Count again, or write what happened.`);
    q('UPDATE shifts SET closed_at = ?, pieces = ?, expected = ?, counted = ?, explanation = ? WHERE id = ?').run(now(), JSON.stringify(pieces), due, counted, explanation || '', s.id);
    log(by, 'cash count', `Counted ${pesos(counted)}${diff ? `, ${pesos(Math.abs(diff))} ${diff > 0 ? 'over' : 'short'}: ${explanation}` : ', exactly right'}`, { eventId, entity: 'shift', id: s.id });
    return { id: s.id, diff, counted };
  });
}

function confirmShift(id, by) {
  tx(() => {
    const s = getShift(id);
    if (!s || !s.closed_at) throw new UserError('This cash count is not finished yet.');
    if (s.confirmed_by) throw new UserError('This cash was already received.');
    assertBooksOpen(s.event_id);
    const others = q(`SELECT COUNT(*) n FROM users WHERE active = 1 AND role IN ('admin','finance') AND username <> ?`).get(by.username).n;
    if (s.username === by.username && others) throw new UserError('Someone else has to receive the cash you collected.');
    q('UPDATE shifts SET confirmed_by = ?, confirmed_at = ? WHERE id = ?').run(by.username, now(), id);
    log(by, 'cash count', `Received ${pesos(s.counted)} from ${s.username}`, { eventId: s.event_id, entity: 'shift', id });
  });
}

const listShifts = (eventId) => q(`SELECT s.*, COALESCE(NULLIF(u.name, ''), s.username) AS cashier FROM shifts s LEFT JOIN users u ON u.username = s.username
  WHERE s.event_id = ? ORDER BY s.closed_at IS NOT NULL, s.id DESC`).all(eventId).map(withTotals);
// Cash recorded by the first version of the site, before cash counts existed.
const uncounted = (eventId) => q(`SELECT COALESCE(received_by, '(unknown)') AS username, COUNT(*) orders, SUM(total) cash FROM orders
  WHERE event_id = ? AND payment_method = 'cash' AND status IN ('paid','refunded') AND shift_id IS NULL GROUP BY received_by`).all(eventId);

module.exports = { PIECES, openShift, getShift, shiftFor, startShift, setFloat, closeShift, confirmShift, listShifts, withTotals, uncounted };
