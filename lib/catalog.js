// Concerts and their ticket types: what is on sale, until when, and how many seats are left.
const { q, tx, now, UserError } = require('./db');
const { log } = require('./audit');
const { HOSTED } = require('./config');

// Concert times are typed as local Manila time ("2027-02-14T19:00"), so plain text comparison works.
const manila = (local) => new Date(local + ':00+08:00');
const localNow = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 16);
const today = () => localNow().slice(0, 10);

const listEvents = () => q('SELECT * FROM events ORDER BY event_date').all();
const getEvent = (id) => (id ? q('SELECT * FROM events WHERE id = ?').get(id) : undefined);
const isOver = (ev) => localNow(Date.now() - 6 * 3600e3) > ev.event_date;      // six hours after the start

// The concert staff pages open on: the next one coming up, or else the latest.
function currentEvent() {
  const events = listEvents();
  return events.find((e) => !isOver(e)) || events[events.length - 1];
}

// Can the public buy right now? { state: 'open' | 'soon' | 'closed' | 'finished' | 'off', until }
function salesState(ev) {
  const t = localNow(), until = ev.sales_close && ev.sales_close < ev.event_date ? ev.sales_close : ev.event_date;
  if (isOver(ev)) return { state: 'finished' };
  if (!ev.on_sale) return { state: 'off' };
  if (ev.sales_open && t < ev.sales_open) return { state: 'soon', from: ev.sales_open };
  if (t >= until) return { state: 'closed' };
  return { state: 'open', until };
}
const onSaleNow = () => listEvents().filter((e) => ['open', 'soon'].includes(salesState(e).state));

function assertBooksOpen(eventId) {
  const ev = getEvent(eventId);
  if (!ev) throw new UserError('That concert no longer exists.');
  if (ev.locked_at) throw new UserError('The books for this concert are closed. An admin has to reopen them before anything can change.');
  return ev;
}

// Ticket types with live availability. Unpaid reservations hold their seats until they expire.
function ticketTypes(eventId) {
  return q(`
    SELECT t.*,
      COALESCE(SUM(CASE WHEN o.status = 'paid' THEN i.qty END), 0) AS sold,
      COALESCE(SUM(CASE WHEN o.status = 'paid' AND o.payment_method = 'comp' THEN i.qty END), 0) AS comps,
      COALESCE(SUM(CASE WHEN o.status = 'pending' THEN i.qty END), 0) AS held,
      COUNT(o.id) AS orders
    FROM ticket_types t
    LEFT JOIN order_items i ON i.ticket_type_id = t.id
    LEFT JOIN orders o ON o.id = i.order_id
    WHERE t.event_id = ? GROUP BY t.id ORDER BY t.price DESC, t.id`).all(eventId)
    .map((t) => ({ ...t, available: Math.max(0, t.capacity - t.sold - t.held) }));
}
const typesOnSale = (eventId) => ticketTypes(eventId).filter((t) => t.active);

// ---------- set-up ----------
function saveEvent(id, e, by) {
  return tx(() => {
    if (!id) {
      const r = q(`INSERT INTO events (name, event_date, venue, description, purpose, sales_open, sales_close, on_sale, created_at)
                   VALUES (?,?,?,?,?,?,?,0,?)`).run(e.name, e.event_date, e.venue, e.description, e.purpose, e.sales_open, e.sales_close, now());
      log(by, 'concert', `Created the concert “${e.name}”`, { eventId: r.lastInsertRowid, entity: 'event', id: r.lastInsertRowid });
      return r.lastInsertRowid;
    }
    const cur = getEvent(id);
    if (!cur) throw new UserError('That concert no longer exists.');
    const next = { ...e, poster_id: e.poster_id === undefined ? cur.poster_id : e.poster_id };
    const changed = Object.keys(next).filter((k) => (next[k] ?? null) !== (cur[k] ?? null));
    if (!changed.length) return id;
    q(`UPDATE events SET name=?, event_date=?, venue=?, description=?, purpose=?, sales_open=?, sales_close=?, on_sale=?, poster_id=? WHERE id=?`)
      .run(next.name, next.event_date, next.venue, next.description, next.purpose, next.sales_open, next.sales_close, next.on_sale, next.poster_id, id);
    const words = { event_date: 'date', on_sale: next.on_sale ? 'opened ticket sales' : 'closed ticket sales', sales_open: 'sales start', sales_close: 'sales end', poster_id: 'poster' };
    log(by, 'concert', `Changed the concert: ${changed.map((k) => words[k] || k).join(', ')}`, { eventId: id, entity: 'event', id,
      before: Object.fromEntries(changed.map((k) => [k, cur[k]])), after: Object.fromEntries(changed.map((k) => [k, next[k]])) });
    return id;
  });
}

function saveType(eventId, id, t, by) {
  return tx(() => {
    assertBooksOpen(eventId);
    if (!id) {
      const r = q('INSERT INTO ticket_types (event_id, name, price, capacity) VALUES (?,?,?,?)').run(eventId, t.name, t.price, t.capacity);
      log(by, 'concert', `Added the ticket type “${t.name}” (₱${(t.price / 100).toFixed(2)}, ${t.capacity} seats)`, { eventId, entity: 'type', id: r.lastInsertRowid });
      return;
    }
    const cur = ticketTypes(eventId).find((x) => x.id === Number(id));
    if (!cur) throw new UserError('That ticket type no longer exists.');
    const taken = cur.sold + cur.held;
    if (t.capacity < taken) throw new UserError(`“${cur.name}” already has ${taken} tickets sold or reserved, so its capacity can’t go below ${taken}.`);
    if (t.name === cur.name && t.price === cur.price && t.capacity === cur.capacity && t.active === cur.active) return;
    q('UPDATE ticket_types SET name=?, price=?, capacity=?, active=? WHERE id=?').run(t.name, t.price, t.capacity, t.active, id);
    log(by, 'concert', `Changed the ticket type “${cur.name}”`, { eventId, entity: 'type', id,
      before: { name: cur.name, price: cur.price, capacity: cur.capacity, active: cur.active }, after: t });
  });
}
function removeType(eventId, id, by) {
  tx(() => {
    assertBooksOpen(eventId);
    const cur = ticketTypes(eventId).find((x) => x.id === Number(id));
    if (!cur) throw new UserError('That ticket type no longer exists.');
    if (cur.orders) throw new UserError(`“${cur.name}” already has orders, so it can’t be removed. Untick “On sale” to stop selling it.`);
    q('DELETE FROM ticket_types WHERE id = ?').run(id);
    log(by, 'concert', `Removed the ticket type “${cur.name}”`, { eventId, entity: 'type', id });
  });
}

// ---------- a sample concert on first run, so there is something to look at ----------
const SAMPLE_NAME = 'Sample Fundraising Concert';
(function seed() {
  if (q('SELECT 1 FROM events').get()) return;
  const d = new Date(Date.now() + 45 * 86400e3);
  d.setUTCDate(d.getUTCDate() + ((6 - d.getUTCDay() + 7) % 7));                 // the following Saturday
  // Not on sale on a hosted site, so nobody can reserve seats for a concert that doesn't exist.
  const r = q(`INSERT INTO events (name, event_date, venue, description, purpose, on_sale, created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(SAMPLE_NAME, d.toISOString().slice(0, 10) + 'T19:00', 'Parish Hall', 'A night of live music from local choirs and bands. Gates open at 5:30 PM.',
      '', HOSTED ? 0 : 1, now());
  const add = q('INSERT INTO ticket_types (event_id, name, price, capacity) VALUES (?,?,?,?)');
  add.run(r.lastInsertRowid, 'VIP', 50000, 50);
  add.run(r.lastInsertRowid, 'Regular', 20000, 300);
  add.run(r.lastInsertRowid, 'Student', 10000, 100);
})();

module.exports = { manila, localNow, today, listEvents, getEvent, currentEvent, isOver, salesState, onSaleNow, assertBooksOpen,
  ticketTypes, typesOnSale, saveEvent, saveType, removeType, SAMPLE_NAME };
