// Orders, payments, tickets and refunds. A ticket is only ever created together with its confirmed payment.
const crypto = require('node:crypto');
const { q, tx, now, UserError } = require('./db');
const { log, like, SYSTEM, BUYER } = require('./audit');
const { getEvent, salesState, typesOnSale, ticketTypes, assertBooksOpen, manila } = require('./catalog');
const { shiftFor } = require('./shifts');
const settings = require('./settings');
const PM = require('./paymongo');
const { DEMO_OK } = require('./config');

const MAX_PER_ORDER = 10;
const MAX_AT_DOOR = 50;
const HOLD_MINUTES = { online: 20, transfer: 48 * 60, cash: 48 * 60 };   // how long an unpaid order keeps its seats

const randCode = (n) => {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';                        // no 0/O/1/I, easy to read aloud
  return Array.from(crypto.randomBytes(n), (b) => abc[b % abc.length]).join('');
};
const pesos = (c) => '₱' + (c / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Accepts 0917 123 4567, +63 917 123 4567, 639171234567 or 9171234567. Returns 09171234567, or '' if it isn't a mobile number.
function cleanMobile(s) {
  let d = String(s || '').replace(/\D/g, '');
  if (d.startsWith('63') && d.length === 12) d = '0' + d.slice(2);
  else if (d.startsWith('9') && d.length === 10) d = '0' + d;
  return /^09\d{9}$/.test(d) ? d : '';
}
const cleanRef = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40);

// Ways to pay the site offers right now, in the order buyers see them.
const onlineOn = () => PM.enabled() || DEMO_OK;
const transferOn = () => settings.isOn('transfer_on') && !!(settings.get('transfer_details').trim() || settings.get('transfer_qr_id'));
function waysToPay() {
  const ways = [];
  if (onlineOn()) ways.push('online');
  if (transferOn()) ways.push('transfer');
  if (settings.isOn('cash_on') || !ways.length) ways.push('cash');
  return ways;
}

// ---------- reading ----------
const getOrder = (id) => q('SELECT * FROM orders WHERE id = ?').get(id);
function orderDetail(where, value) {
  const o = q(`SELECT o.*, e.name AS event_name, e.event_date, e.venue, e.locked_at FROM orders o
               JOIN events e ON e.id = o.event_id WHERE o.${where} = ?`).get(value);
  if (!o) return null;
  o.items = q(`SELECT i.*, t.name FROM order_items i JOIN ticket_types t ON t.id = i.ticket_type_id WHERE i.order_id = ? ORDER BY i.id`).all(o.id);
  o.tickets = q(`SELECT k.*, t.name FROM tickets k JOIN ticket_types t ON t.id = k.ticket_type_id WHERE k.order_id = ? ORDER BY k.id`).all(o.id);
  o.qty = o.items.reduce((s, i) => s + i.qty, 0);
  return o;
}
const byToken = (token) => orderDetail('token', token);
const byId = (id) => orderDetail('id', id);
function findOrder(ref, mobile) {
  const m = cleanMobile(mobile);
  let r = cleanRef(ref);
  if (r.length === 6) r = 'BC' + r;                                          // typed without the "BC-"
  return m && r ? q(`SELECT token FROM orders WHERE REPLACE(ref, '-', '') = ? AND mobile = ?`).get(r, m) : undefined;
}
function ticketByCode(code) {
  return q(`SELECT k.*, t.name AS type_name, o.buyer_name, o.ref, o.token AS order_token, o.event_id, e.name AS event_name, e.event_date, e.venue,
              (SELECT COUNT(*) FROM tickets x WHERE x.order_id = k.order_id AND x.id <= k.id) AS nth, (SELECT COUNT(*) FROM tickets x WHERE x.order_id = k.order_id) AS of
            FROM tickets k JOIN ticket_types t ON t.id = k.ticket_type_id JOIN orders o ON o.id = k.order_id JOIN events e ON e.id = o.event_id
            WHERE k.code = ?`).get(code);
}

const PER_PAGE = 50;
const FILTERS = {
  check: `o.payment_method = 'transfer' AND o.proof_status = 'submitted' AND o.status IN ('pending','paid')`,
  pending: `o.status = 'pending'`, paid: `o.status = 'paid'`, refunded: `o.status = 'refunded'`, cancelled: `o.status = 'cancelled'`,
};
function listOrders(eventId, { status, search, page = 1, limit = PER_PAGE } = {}) {
  let where = 'o.event_id = ?';
  const args = [eventId];
  if (FILTERS[status]) where += ' AND ' + FILTERS[status];
  if (search) {
    const s = like(search), digits = search.replace(/\D/g, '');
    where += ` AND (o.ref LIKE ? ESCAPE '\\' OR o.buyer_name LIKE ? ESCAPE '\\' OR o.payment_ref LIKE ? ESCAPE '\\' OR (? <> '' AND o.mobile LIKE ?))`;
    args.push(s, s, s, digits.length >= 4 ? digits : '', '%' + digits.replace(/^63/, '0') + '%');
  }
  const total = q(`SELECT COUNT(*) n FROM orders o WHERE ${where}`).get(...args).n;
  const rows = q(`SELECT o.*, (SELECT SUM(qty) FROM order_items WHERE order_id = o.id) AS qty FROM orders o
                  WHERE ${where} ORDER BY o.id DESC LIMIT ? OFFSET ?`).all(...args, limit, (page - 1) * limit);
  return { rows, total, pages: Math.max(1, Math.ceil(total / limit)) };
}
function countByStatus(eventId) {
  const r = { all: 0, pending: 0, paid: 0, refunded: 0, cancelled: 0 };
  for (const x of q('SELECT status, COUNT(*) n FROM orders WHERE event_id = ? GROUP BY status').all(eventId)) { r[x.status] = x.n; r.all += x.n; }
  r.check = q(`SELECT COUNT(*) n FROM orders o WHERE event_id = ? AND ${FILTERS.check}`).get(eventId).n;
  return r;
}
// GCash / bank payments finance still has to match with the account: from buyers, and from the ticket booth.
const toCheck = (eventId) => q(`SELECT o.*, (SELECT SUM(qty) FROM order_items WHERE order_id = o.id) AS qty FROM orders o
  WHERE o.event_id = ? AND ${FILTERS.check} ORDER BY o.proof_at`).all(eventId);

// ---------- reserving ----------
// Seats held by unpaid orders go back on sale when their time is up.
// A buyer who already sent a GCash/bank payment keeps the seats until finance has checked it.
function expireOrders() {
  const t = now();
  return q(`UPDATE orders SET status = 'cancelled', closed_at = ?, note = 'Not paid in time'
            WHERE status = 'pending' AND expires_at < ? AND COALESCE(proof_status, '') <> 'submitted'`).run(t, t).changes;
}

// Never hold seats past the start of the concert.
function holdUntil(ev, method, from = Date.now()) {
  const end = from + HOLD_MINUTES[method] * 60e3;
  return new Date(method === 'online' ? end : Math.min(end, manila(ev.event_date).getTime())).toISOString();
}

function pickSeats(eventId, quantities) {
  const lines = [];
  for (const t of typesOnSale(eventId)) {
    const qty = quantities[t.id] || 0;
    if (!qty) continue;
    if (qty > t.available) throw new UserError(t.available ? `Only ${t.available} “${t.name}” ${t.available === 1 ? 'ticket is' : 'tickets are'} left.` : `“${t.name}” is sold out.`);
    lines.push({ id: t.id, qty, price: t.price });
  }
  if (!lines.length) throw new UserError('Please choose at least one ticket.');
  return { lines, count: lines.reduce((s, l) => s + l.qty, 0), total: lines.reduce((s, l) => s + l.qty * l.price, 0) };
}
function insertOrder(o, lines) {
  const token = crypto.randomBytes(16).toString('hex'), ref = 'BC-' + randCode(6);
  const r = q(`INSERT INTO orders (ref, token, event_id, buyer_name, mobile, email, address, payment_method, channel, status, total, created_at, expires_at, note)
               VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`)
    .run(ref, token, o.eventId, o.buyerName, o.mobile || '', o.email || '', o.address || '', o.method, o.channel || 'web', o.total, now(), o.expiresAt || null, o.note || null);
  const add = q('INSERT INTO order_items (order_id, ticket_type_id, qty, unit_price) VALUES (?,?,?,?)');
  for (const l of lines) add.run(r.lastInsertRowid, l.id, l.qty, l.price);
  return { id: Number(r.lastInsertRowid), token, ref };
}

function createOrder({ eventId, buyerName, mobile, email, address, method, quantities }) {
  return tx(() => {
    expireOrders();
    const ev = getEvent(eventId);
    const sale = ev ? salesState(ev).state : 'off';
    if (sale !== 'open') throw new UserError(sale === 'finished' ? 'This concert is over.' : sale === 'soon' ? 'Ticket sales have not opened yet.' : 'Online ticket sales for this concert are closed.');
    const { lines, count, total } = pickSeats(ev.id, quantities);
    if (count > MAX_PER_ORDER) throw new UserError(`You can order up to ${MAX_PER_ORDER} tickets at a time.`);
    // One number can't quietly lock up the venue: at most one full order may be waiting for payment.
    const waiting = q(`SELECT COALESCE(SUM(i.qty), 0) n FROM orders o JOIN order_items i ON i.order_id = o.id
                       WHERE o.event_id = ? AND o.mobile = ? AND o.status = 'pending'`).get(ev.id, mobile).n;
    if (waiting + count > MAX_PER_ORDER) throw new UserError(`This mobile number already has ${waiting} unpaid ${waiting === 1 ? 'ticket' : 'tickets'} reserved. Pay for that order first, or open it with “Find my tickets” and cancel it.`);
    if (total && !waysToPay().includes(method)) method = waysToPay()[0];
    if (!total) method = 'free';
    const o = insertOrder({ eventId: ev.id, buyerName, mobile, email, address, method, total, expiresAt: total ? holdUntil(ev, method) : null }, lines);
    if (!total) { issue(o.id); log(BUYER, 'order', `${buyerName} got ${count} free ${count === 1 ? 'ticket' : 'tickets'} (${o.ref})`, { eventId: ev.id, entity: 'order', id: o.id }); }
    return { ...o, method, total };
  });
}

// ---------- payment confirmed -> tickets ----------
function issue(orderId, { paymentRef = null, receivedBy = null, verifiedBy = null, fee = 0, shiftId = null } = {}) {
  q(`UPDATE orders SET status = 'paid', paid_at = ?, payment_ref = COALESCE(?, payment_ref), received_by = ?, verified_by = ?, verified_at = ?,
       gateway_fee = ?, gateway_open = 0, shift_id = ?, closed_at = NULL WHERE id = ?`)
    .run(now(), paymentRef, receivedBy, verifiedBy, verifiedBy ? now() : null, fee, shiftId, orderId);
  const add = q('INSERT INTO tickets (code, order_id, ticket_type_id) VALUES (?,?,?)');
  for (const it of q('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(orderId))
    for (let n = 0; n < it.qty; n++) add.run(randCode(10), orderId, it.ticket_type_id);
}
function pendingOrder(id) {
  const o = getOrder(id);
  if (!o) throw new UserError('Order not found.');
  if (o.status === 'paid') throw new UserError(`Order ${o.ref} is already paid.`);
  if (o.status !== 'pending') throw new UserError(`Order ${o.ref} is ${o.status}, so it can no longer be paid. Make a new order instead.`);
  assertBooksOpen(o.event_id);
  return o;
}

// Cash for a reservation, handed to a cashier. Also covers a buyer who chose another way to pay but turned up with cash.
function receiveCash(id, by) {
  return tx(() => {
    const o = pendingOrder(id);
    if (o.proof_status === 'submitted') throw new UserError('This buyer already sent a GCash or bank payment. Finance has to check it first.');
    const shift = shiftFor(o.event_id, by);
    q(`UPDATE orders SET payment_method = 'cash' WHERE id = ?`).run(id);
    issue(id, { receivedBy: by.username, shiftId: shift.id });
    log(by, 'cash', `Received ${pesos(o.total)} cash for ${o.ref} (${o.buyer_name})`, { eventId: o.event_id, entity: 'order', id });
    return o;
  });
}

// Demo payment button (local test copies only).
function payDemo(id) {
  return tx(() => {
    const o = pendingOrder(id);
    issue(id, { paymentRef: 'DEMO-' + Date.now() });
    log(BUYER, 'payment', `Demo payment for ${o.ref}`, { eventId: o.event_id, entity: 'order', id });
  });
}

// ---------- GCash / bank transfer: buyer sends, finance checks ----------
function claimTransfer(id, { ref, fileId }) {
  return tx(() => {
    const o = pendingOrder(id);
    if (o.payment_method !== 'transfer') throw new UserError('This order is not set to be paid by GCash or bank transfer.');
    if (o.proof_status === 'submitted') throw new UserError('You already sent a reference number for this order. We are checking it.');
    const r = cleanRef(ref);
    if (r.length < 6) throw new UserError('Enter the reference number exactly as it appears on your receipt.');
    assertNewReference(r, id);
    q(`UPDATE orders SET payment_ref = ?, proof_file = COALESCE(?, proof_file), proof_status = 'submitted', proof_at = ?, proof_note = NULL WHERE id = ?`).run(r, fileId || null, now(), id);
    log(BUYER, 'payment', `${o.buyer_name} sent a payment for ${o.ref}: ${pesos(o.total)}, reference ${r}`, { eventId: o.event_id, entity: 'order', id });
  });
}
function assertNewReference(ref, orderId) {
  const other = q(`SELECT ref FROM orders WHERE payment_method = 'transfer' AND payment_ref = ? AND status <> 'cancelled' AND id <> ?`).get(ref, orderId || 0);
  if (other) throw new UserError('That reference number was already used for another order. Check the number, or contact us if you think this is a mistake.');
}

// The checker proves they looked at the account itself by typing the end of the reference number found there.
function confirmTransfer(id, { last4 }, by) {
  return tx(() => {
    const o = getOrder(id);
    if (!o || o.payment_method !== 'transfer' || o.proof_status !== 'submitted') throw new UserError('This payment has already been dealt with.');
    assertBooksOpen(o.event_id);
    if (o.received_by === by.username && otherCheckers(by)) throw new UserError('You made this sale, so someone else has to confirm the payment.');
    if (cleanRef(last4) !== o.payment_ref.slice(-4)) throw new UserError(`Those digits don’t match the reference number for ${o.ref}. Look it up in your GCash or bank record and type its last 4 characters.`);
    if (o.status === 'pending') issue(id, { verifiedBy: by.username });
    else if (o.status === 'paid') q('UPDATE orders SET verified_by = ?, verified_at = ?, flag = NULL WHERE id = ?').run(by.username, now(), id);
    else throw new UserError(`Order ${o.ref} is ${o.status}.`);
    q(`UPDATE orders SET proof_status = 'confirmed' WHERE id = ?`).run(id);
    log(by, 'payment', `Confirmed ${pesos(o.total)} for ${o.ref}, reference ${o.payment_ref}`, { eventId: o.event_id, entity: 'order', id });
    return o;
  });
}
const otherCheckers = (by) => q(`SELECT COUNT(*) n FROM users WHERE active = 1 AND role IN ('admin','finance') AND username <> ?`).get(by.username).n > 0;

function rejectTransfer(id, reason, by) {
  return tx(() => {
    const o = getOrder(id);
    if (!o || o.payment_method !== 'transfer' || o.proof_status !== 'submitted') throw new UserError('This payment has already been dealt with.');
    assertBooksOpen(o.event_id);
    if (!reason) throw new UserError('Say what was wrong, so the buyer knows what to do.');
    if (o.status === 'pending') {
      // Give the buyer at least a day to fix it, but never past the concert.
      const ev = getEvent(o.event_id);
      const until = new Date(Math.min(Math.max(Date.now() + 24 * 3600e3, Date.parse(o.expires_at) || 0), manila(ev.event_date).getTime())).toISOString();
      q(`UPDATE orders SET proof_status = 'rejected', proof_note = ?, payment_ref = NULL, expires_at = ? WHERE id = ?`).run(reason, until, id);
    } else {
      q(`UPDATE orders SET proof_status = 'rejected', proof_note = ?, flag = ? WHERE id = ?`)
        .run(reason, `The ${pesos(o.total)} GCash/bank payment taken at the ticket booth was not found in the account`, id);
    }
    log(by, 'payment', `Could not confirm the payment for ${o.ref} (reference ${o.payment_ref}): ${reason}`, { eventId: o.event_id, entity: 'order', id });
    return o;
  });
}

// The buyer changes their mind about how to pay.
function changeMethod(id, method) {
  return tx(() => {
    const o = pendingOrder(id);
    if (o.proof_status === 'submitted') throw new UserError('We are already checking the payment you sent.');
    if (!waysToPay().includes(method)) throw new UserError('That way of paying isn’t available.');
    if (o.payment_method === method) return;
    const ev = getEvent(o.event_id);
    const until = holdUntil(ev, method, Date.parse(o.created_at));          // counted from the original order, so this can't stretch a hold
    q('UPDATE orders SET payment_method = ?, expires_at = ?, proof_status = NULL, proof_note = NULL, payment_ref = NULL WHERE id = ?')
      .run(method, until > o.expires_at ? until : o.expires_at, id);
  });
}

// ---------- PayMongo ----------
const setGateway = (id, sessionId, url) => q('UPDATE orders SET gateway_id = ?, gateway_url = ?, gateway_open = 1 WHERE id = ?').run(sessionId, url, id);
const closeGateway = (id) => q('UPDATE orders SET gateway_open = 0 WHERE id = ?').run(id);
const orderByGateway = (sessionId, ref) => q('SELECT id FROM orders WHERE gateway_id = ?').get(sessionId) || (ref ? q('SELECT id FROM orders WHERE ref = ?').get(ref) : undefined);
// Checkout pages still open at PayMongo for orders that ran out of time or were cancelled.
const staleGatewayOrders = () => q(`SELECT id FROM orders WHERE gateway_open = 1 AND (status = 'cancelled' OR (status = 'pending' AND expires_at < ?))`).all(now());
const flagOrder = (id, text) => q('UPDATE orders SET flag = ? WHERE id = ?').run(text, id);

// Records a payment PayMongo has confirmed. Each payment is handled exactly once, however often we are told about it.
// Returns { ok } or { refund: true } when the money has to go back to the buyer.
function settlePayment(id, { paymentId, amount, fee }) {
  return tx(() => {
    const o = getOrder(id);
    if (o.payment_ref === paymentId) return { ok: o.status === 'paid' };
    if (q('SELECT 1 FROM gateway_payments WHERE payment_id = ?').get(paymentId)) return { ok: o.status === 'paid' };
    const note = (outcome, refund = null) => q('INSERT INTO gateway_payments (payment_id, order_id, amount, outcome, refund, at) VALUES (?,?,?,?,?,?)').run(paymentId, id, amount, outcome, refund, now());
    const say = (text) => log(SYSTEM, 'payment', text, { eventId: o.event_id, entity: 'order', id });

    if (amount !== o.total) {
      note('wrong amount');
      flagOrder(id, `PayMongo payment ${paymentId} was ${pesos(amount)} but the order is ${pesos(o.total)}`);
      say(`PayMongo payment for ${o.ref} has the wrong amount: ${pesos(amount)} instead of ${pesos(o.total)}`);
      return { ok: false };
    }
    if (o.status === 'paid' || o.status === 'refunded') {
      note('paid twice', 'sending');
      say(`${o.ref} was paid a second time (${paymentId}); sending the extra ${pesos(amount)} back`);
      return { ok: o.status === 'paid', refund: true, why: 'paid twice' };
    }
    if (o.status === 'cancelled') {                                          // the money arrived after the hold ran out
      const types = ticketTypes(o.event_id);
      const fits = !getEvent(o.event_id).locked_at && q('SELECT * FROM order_items WHERE order_id = ?').all(id)
        .every((i) => types.find((t) => t.id === i.ticket_type_id).available >= i.qty);
      if (!fits) {
        note('too late', 'sending');
        q('UPDATE orders SET gateway_open = 0, gateway_fee = ?, note = ? WHERE id = ?').run(fee, 'Paid after the time limit, when the seats were already gone', id);
        say(`${o.ref} was paid after its time limit and the seats were gone; sending ${pesos(amount)} back`);
        return { ok: false, refund: true, why: 'too late' };
      }
      q('UPDATE orders SET note = ? WHERE id = ?').run('Paid just after the time limit; seats were still free', id);
    }
    note('applied');
    q(`UPDATE orders SET payment_method = 'online', proof_status = NULL WHERE id = ?`).run(id);
    issue(id, { paymentRef: paymentId, fee });
    say(`PayMongo confirmed ${pesos(amount)} for ${o.ref}`);
    return { ok: true };
  });
}

const extraRefund = (paymentId, state) => q('UPDATE gateway_payments SET refund = ? WHERE payment_id = ?').run(state, paymentId);

// ---------- cancelling and refunding ----------
function cancelOrder(id, by) {
  return tx(() => {
    const o = getOrder(id);
    if (!o || o.status !== 'pending') throw new UserError('Only unpaid orders can be cancelled.');
    if (o.proof_status === 'submitted') throw new UserError('The buyer already sent a payment for this order. Check it first.');
    const who = by === BUYER ? 'the buyer' : by.name || by.username;
    q(`UPDATE orders SET status = 'cancelled', closed_at = ?, note = ? WHERE id = ?`).run(now(), `Cancelled by ${who}`, id);
    log(by, 'order', `Cancelled the unpaid order ${o.ref} (${o.buyer_name})`, { eventId: o.event_id, entity: 'order', id });
    return o;
  });
}

function voidTickets(o) {
  const used = q(`SELECT COUNT(*) n FROM tickets WHERE order_id = ? AND status = 'used'`).get(o.id).n;
  if (used) throw new UserError(`${used === 1 ? 'A ticket' : used + ' tickets'} from ${o.ref} already went through the gate, so this order can’t be undone.`);
  q(`UPDATE tickets SET status = 'void' WHERE order_id = ?`).run(o.id);
}

// Tickets are cancelled BEFORE any money moves, so nobody can get in on a ticket that is being refunded.
function startRefund(id, { reason, via }, by) {
  return tx(() => {
    const o = getOrder(id);
    if (!o || o.status !== 'paid') throw new UserError('Only paid orders can be refunded.');
    assertBooksOpen(o.event_id);
    if (!reason) throw new UserError('Write the reason for the refund.');
    const viaGateway = o.payment_method === 'online' && /^pay_/.test(o.payment_ref || '') && PM.enabled();
    voidTickets(o);
    // Nothing was collected for free tickets, or for a booth sale whose GCash payment never arrived: undo the sale instead.
    const noMoney = !o.total || (o.payment_method === 'transfer' && o.proof_status === 'rejected');
    q(`UPDATE orders SET status = ?, closed_at = ?, refund_reason = ?, refund_via = ?, refund_state = ?, flag = NULL, note = ? WHERE id = ?`)
      .run(noMoney ? 'cancelled' : 'refunded', now(), reason, noMoney ? null : viaGateway ? 'PayMongo' : via === 'transfer' ? 'GCash / bank' : 'Cash',
        !noMoney && viaGateway ? 'sending' : null, `${noMoney ? 'Cancelled' : 'Refunded'} by ${by.name || by.username}: ${reason}`, id);
    log(by, 'refund', noMoney ? `Cancelled ${o.ref} (${o.buyer_name}), no money to return: ${reason}` : `Refunded ${pesos(o.total)} for ${o.ref} (${o.buyer_name}): ${reason}`,
      { eventId: o.event_id, entity: 'order', id });
    return { ...o, viaGateway: viaGateway && !noMoney, noMoney };
  });
}
const refundSent = (id) => q(`UPDATE orders SET refund_state = 'sent' WHERE id = ?`).run(id);
// PayMongo said no: nothing was sent, so the sale and its tickets stand.
function undoRefund(id, why) {
  tx(() => {
    const o = getOrder(id);
    if (o.refund_state !== 'sending') return;
    q(`UPDATE orders SET status = 'paid', closed_at = NULL, refund_reason = NULL, refund_via = NULL, refund_state = NULL, note = NULL WHERE id = ?`).run(id);
    q(`UPDATE tickets SET status = 'valid' WHERE order_id = ? AND status = 'void'`).run(id);
    log(SYSTEM, 'refund', `PayMongo refused the refund for ${o.ref}, so the order stays paid: ${why}`, { eventId: o.event_id, entity: 'order', id });
  });
}
// No clear answer from PayMongo: keep the tickets cancelled and ask a person to look.
function refundUnsure(id) {
  tx(() => {
    const o = getOrder(id);
    q(`UPDATE orders SET refund_state = 'check', flag = ? WHERE id = ?`).run(`Check in PayMongo that the ${pesos(o.total)} refund for ${o.ref} went out`, id);
    log(SYSTEM, 'refund', `No answer from PayMongo about the refund for ${o.ref}; someone has to check it`, { eventId: o.event_id, entity: 'order', id });
  });
}

// Runs when the site starts. A refund still marked "sending" was cut off by a restart, so only PayMongo knows whether it went out.
function checkCutOffRefunds() {
  for (const { id } of q(`SELECT id FROM orders WHERE refund_state = 'sending'`).all()) refundUnsure(id);
  for (const p of q(`SELECT g.*, o.ref, o.buyer_name, o.event_id FROM gateway_payments g JOIN orders o ON o.id = g.order_id WHERE g.refund = 'sending'`).all()) tx(() => {
    extraRefund(p.payment_id, 'check');
    flagOrder(p.order_id, `Check in PayMongo that ${pesos(p.amount)} went back to ${p.buyer_name} (payment ${p.payment_id}, ${p.outcome})`);
    log(SYSTEM, 'refund', `The site restarted while sending ${pesos(p.amount)} back for ${p.ref}; someone has to check it`, { eventId: p.event_id, entity: 'order', id: p.order_id });
  });
}

const flagged = (eventId) => q('SELECT * FROM orders WHERE event_id = ? AND flag IS NOT NULL ORDER BY id').all(eventId);
function clearFlag(id, note, by) {
  tx(() => {
    const o = getOrder(id);
    if (!o || !o.flag) throw new UserError('This has already been sorted out.');
    if (!note) throw new UserError('Write what you did about it.');
    q(`UPDATE orders SET flag = NULL, refund_state = CASE refund_state WHEN 'check' THEN 'sent' ELSE refund_state END WHERE id = ?`).run(id);
    log(by, 'payment', `Sorted out ${o.ref} (“${o.flag}”): ${note}`, { eventId: o.event_id, entity: 'order', id });
  });
}

// ---------- selling at the door ----------
function sellAtDoor({ eventId, quantities, buyerName, mobile, method, ref, reason, admit }, by) {
  return tx(() => {
    expireOrders();
    const ev = assertBooksOpen(eventId);
    if (!['cash', 'transfer', 'comp'].includes(method)) throw new UserError('Choose how the buyer is paying.');
    if (method === 'comp' && by.role !== 'admin') throw new UserError('Only an admin can give complimentary tickets.');
    if (method === 'comp' && !reason) throw new UserError('Write who the complimentary tickets are for, or why.');
    const { lines, count, total } = pickSeats(ev.id, quantities);
    if (count > MAX_AT_DOOR) throw new UserError(`Up to ${MAX_AT_DOOR} tickets per sale. Split a bigger group into two sales.`);
    const comp = method === 'comp', free = !comp && total === 0;
    let r = null;
    if (method === 'transfer' && !free) {
      r = cleanRef(ref);
      if (r.length < 6) throw new UserError('Enter the reference number shown on the buyer’s GCash or bank receipt.');
      assertNewReference(r);
    }
    const o = insertOrder({ eventId: ev.id, buyerName: buyerName || (comp ? 'Guest' : 'Walk-in'), mobile, method: free ? 'free' : method, channel: comp ? 'comp' : 'door',
      total: comp ? 0 : total, note: comp ? reason : null }, comp ? lines.map((l) => ({ ...l, price: 0 })) : lines);
    const shift = method === 'cash' && !free ? shiftFor(ev.id, by) : null;
    if (r) q(`UPDATE orders SET payment_ref = ?, proof_status = 'submitted', proof_at = ? WHERE id = ?`).run(r, now(), o.id);
    issue(o.id, { receivedBy: by.username, shiftId: shift?.id });
    if (admit) q(`UPDATE tickets SET status = 'used', checked_in_at = ?, checked_in_by = ? WHERE order_id = ?`).run(now(), by.username, o.id);
    const n = `${count} ${count === 1 ? 'ticket' : 'tickets'}`;
    log(by, comp ? 'complimentary' : 'sale', comp ? `Gave ${n} free (${o.ref}): ${reason}` : `Sold ${n} for ${pesos(total)} (${o.ref}), ${method === 'cash' ? 'cash' : 'GCash/bank ' + r}${admit ? ', let in right away' : ''}`,
      { eventId: ev.id, entity: 'order', id: o.id });
    return o;
  });
}

module.exports = { MAX_PER_ORDER, MAX_AT_DOOR, HOLD_MINUTES, pesos, cleanMobile, cleanRef, waysToPay, onlineOn, transferOn,
  getOrder, byToken, byId, findOrder, ticketByCode, listOrders, countByStatus, toCheck, FILTERS,
  expireOrders, createOrder, receiveCash, payDemo, claimTransfer, confirmTransfer, rejectTransfer, changeMethod,
  setGateway, closeGateway, orderByGateway, staleGatewayOrders, settlePayment, extraRefund, checkCutOffRefunds, flagOrder, flagged, clearFlag,
  cancelOrder, startRefund, refundSent, undoRefund, refundUnsure, sellAtDoor, otherCheckers };
