// Gate check-in. Each ticket lets one person in, once, at its own concert.
const crypto = require('node:crypto');
const { q, tx, now, UserError } = require('./db');
const { log, like } = require('./audit');
const { getEvent } = require('./catalog');

const TICKET = `SELECT k.*, t.name AS type_name, o.buyer_name, o.ref, o.event_id, o.status AS order_status, e.name AS event_name, e.event_date
  FROM tickets k JOIN ticket_types t ON t.id = k.ticket_type_id JOIN orders o ON o.id = k.order_id JOIN events e ON e.id = o.event_id`;

// Pulls the ticket code out of whatever was scanned or typed: a ticket link, an old QR code, or just the code.
function codeFrom(text) {
  const s = String(text || '').trim();
  const m = /(?:\/t\/|[?&]code=)([A-Za-z0-9]{10})/.exec(s);
  return (m ? m[1] : s.replace(/[\s-]/g, '')).toUpperCase();
}
// The scan time a phone reports is only used if it makes sense.
function scanTime(at) {
  const t = Date.parse(at || '');
  return t && t <= Date.now() + 60e3 && t > Date.now() - 24 * 3600e3 ? new Date(t).toISOString() : now();
}
const publicTicket = (t) => t && { id: t.id, code: t.code, type: t.type_name, name: t.buyer_name, ref: t.ref, status: t.status, at: t.checked_in_at, by: t.checked_in_by, concert: t.event_name };

function admit({ code, ticketId, eventId, scanId, at, offline = false }, by) {
  return tx(() => {
    const t = ticketId ? q(`${TICKET} WHERE k.id = ?`).get(ticketId) : q(`${TICKET} WHERE k.code = ?`).get(codeFrom(code));
    if (!t) return { ok: false, why: 'unknown', title: 'Not a valid ticket', text: 'This code isn’t in the system. Check it was typed correctly.' };
    const info = { ticket: publicTicket(t) };
    if (t.event_id !== Number(eventId)) return { ok: false, why: 'other', title: 'Ticket for another concert', text: `This one is for ${t.event_name}.`, ...info };
    if (t.status === 'void') {
      if (offline) log(by, 'gate problem', `Let in on a cancelled ticket while offline: ${t.code} (${t.buyer_name})`, { eventId, entity: 'ticket', id: t.id });
      return { ok: false, why: 'void', title: 'Ticket was cancelled', text: 'It was refunded or cancelled. Send the guest to the ticket booth.', ...info };
    }
    if (t.status === 'used') {
      if (scanId && t.scan_id === scanId) return { ok: true, repeat: true, title: 'Let them in', ...info };         // the same scan, sent again after a bad connection
      if (offline) log(by, 'gate problem', `Same ticket let in twice while offline: ${t.code} (${t.buyer_name})`, { eventId, entity: 'ticket', id: t.id });
      return { ok: false, why: 'used', title: 'Already used', text: 'Someone already came in with this ticket.', ...info };
    }
    q(`UPDATE tickets SET status = 'used', checked_in_at = ?, checked_in_by = ?, scan_id = ? WHERE id = ?`).run(scanTime(at), by.username, scanId || null, t.id);
    if (ticketId) log(by, 'gate', `Let ${t.buyer_name} in by name, without scanning (${t.code})`, { eventId, entity: 'ticket', id: t.id });
    return { ok: true, title: 'Let them in', ticket: publicTicket(q(`${TICKET} WHERE k.id = ?`).get(t.id)) };
  });
}

// For a wrong tap. Gate staff can take back their own recent scan; an admin can take back any.
function undo(ticketId, eventId, by) {
  return tx(() => {
    const t = q(`${TICKET} WHERE k.id = ?`).get(ticketId);
    if (!t || t.event_id !== Number(eventId) || t.status !== 'used') throw new UserError('This ticket isn’t checked in.');
    const recent = Date.now() - Date.parse(t.checked_in_at) < 10 * 60e3;
    if (by.role !== 'admin' && !(t.checked_in_by === by.username && recent)) throw new UserError('Only an admin can undo this check-in.');
    q(`UPDATE tickets SET status = 'valid', checked_in_at = NULL, checked_in_by = NULL, scan_id = NULL WHERE id = ?`).run(ticketId);
    log(by, 'gate', `Undid the check-in of ${t.code} (${t.buyer_name})`, { eventId, entity: 'ticket', id: ticketId });
    return publicTicket({ ...t, status: 'valid', checked_in_at: null, checked_in_by: null });
  });
}

function counts(eventId) {
  return q(`SELECT COALESCE(SUM(k.status = 'used'), 0) used, COALESCE(SUM(k.status <> 'void'), 0) issued
            FROM tickets k JOIN orders o ON o.id = k.order_id WHERE o.event_id = ?`).get(eventId);
}
// What a gate phone keeps so it can go on scanning without internet. Codes are scrambled (hashed), so a lost phone gives away no usable tickets.
const hash = (code) => crypto.createHash('sha256').update('cats:' + code).digest('hex').slice(0, 20);
function offlineList(eventId) {
  const ev = getEvent(eventId);
  return { event: { id: ev.id, name: ev.name }, at: now(), ...counts(eventId),
    tickets: q(`${TICKET} WHERE o.event_id = ?`).all(eventId).map((t) => [hash(t.code), t.type_name, t.buyer_name, t.ref, t.status === 'valid' ? 0 : t.status === 'used' ? 1 : 2, t.checked_in_at || '']) };
}
// For guests who can't show their ticket.
function search(eventId, text) {
  const s = like(text), digits = String(text).replace(/\D/g, '');
  return q(`${TICKET} WHERE o.event_id = ? AND k.status <> 'void' AND (o.buyer_name LIKE ? ESCAPE '\\' OR o.ref LIKE ? ESCAPE '\\' OR k.code LIKE ? ESCAPE '\\' OR (? <> '' AND o.mobile LIKE ?))
            ORDER BY o.buyer_name, k.id LIMIT 30`).all(eventId, s, s, s, digits.length >= 4 ? digits : '', '%' + digits).map(publicTicket);
}
// Printable list, in case both the internet and the phones fail.
const printList = (eventId) => q(`${TICKET} WHERE o.event_id = ? AND k.status <> 'void' ORDER BY o.buyer_name COLLATE NOCASE, k.id`).all(eventId);

module.exports = { codeFrom, admit, undo, counts, offlineList, search, printList, hash };
