// A database made by the first version of the site must open with every order, ticket and peso intact.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { startSite, tempDir, evening } = require('./helpers');

function firstVersion(dir) {
  const db = new DatabaseSync(path.join(dir, 'tickets.db'));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE events (id INTEGER PRIMARY KEY, name TEXT NOT NULL, event_date TEXT NOT NULL, venue TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', on_sale INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
    CREATE TABLE ticket_types (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id), name TEXT NOT NULL, price INTEGER NOT NULL, capacity INTEGER NOT NULL);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, ref TEXT NOT NULL UNIQUE, token TEXT NOT NULL UNIQUE, event_id INTEGER NOT NULL REFERENCES events(id), buyer_name TEXT NOT NULL, mobile TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', payment_method TEXT NOT NULL, payment_ref TEXT, received_by TEXT, status TEXT NOT NULL, total INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT, paid_at TEXT, closed_at TEXT, note TEXT);
    CREATE TABLE order_items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), ticket_type_id INTEGER NOT NULL REFERENCES ticket_types(id), qty INTEGER NOT NULL, unit_price INTEGER NOT NULL);
    CREATE TABLE tickets (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, order_id INTEGER NOT NULL REFERENCES orders(id), ticket_type_id INTEGER NOT NULL REFERENCES ticket_types(id), status TEXT NOT NULL DEFAULT 'valid', checked_in_at TEXT, checked_in_by TEXT);
    CREATE TABLE expenses (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id), spent_on TEXT NOT NULL, category TEXT NOT NULL, description TEXT NOT NULL, amount INTEGER NOT NULL, recorded_by TEXT, created_at TEXT NOT NULL);
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL);
    CREATE TABLE sessions (token TEXT PRIMARY KEY, username TEXT NOT NULL, expires_at TEXT NOT NULL);
    ALTER TABLE orders ADD COLUMN gateway_id TEXT; ALTER TABLE orders ADD COLUMN gateway_url TEXT; ALTER TABLE orders ADD COLUMN gateway_open INTEGER NOT NULL DEFAULT 0; ALTER TABLE orders ADD COLUMN gateway_fee INTEGER NOT NULL DEFAULT 0;
    INSERT INTO events VALUES (1, 'Fiesta Concert', '${evening(45)}', 'Covered Court', 'Live music', 1, '2026-11-11T00:00:00Z');
    INSERT INTO ticket_types VALUES (1, 1, 'VIP', 50000, 50), (2, 1, 'Regular', 20000, 300);
    INSERT INTO orders (id, ref, token, event_id, buyer_name, mobile, address, payment_method, payment_ref, received_by, status, total, created_at, paid_at, gateway_fee) VALUES
      (1, 'BC-AAAAAA', 'tok1', 1, 'Maria', '09171234567', 'Purok 1', 'cash', NULL, 'admin', 'paid', 100000, '2026-11-12T00:00:00Z', '2026-11-12T01:00:00Z', 0),
      (2, 'BC-BBBBBB', 'tok2', 1, 'Jose', '09171234568', 'Purok 2', 'online', 'pay_old', NULL, 'paid', 20000, '2026-11-12T00:00:00Z', '2026-11-12T01:00:00Z', 500),
      (3, 'BC-CCCCCC', 'tok3', 1, 'Ana', '09171234569', 'Purok 3', 'cash', NULL, 'admin', 'refunded', 20000, '2026-11-12T00:00:00Z', '2026-11-12T01:00:00Z', 0);
    INSERT INTO order_items VALUES (1, 1, 1, 2, 50000), (2, 2, 2, 1, 20000), (3, 3, 2, 1, 20000);
    INSERT INTO tickets VALUES (1, 'OLDTICKETA', 1, 1, 'valid', NULL, NULL), (2, 'OLDTICKETB', 1, 1, 'used', '2026-11-13T00:00:00Z', 'admin'), (3, 'OLDTICKETC', 2, 2, 'valid', NULL, NULL), (4, 'OLDTICKETD', 3, 2, 'void', NULL, NULL);
    INSERT INTO expenses VALUES (1, 1, '2026-11-12', 'Sound & lights', 'Deposit', 30000, 'admin', '2026-11-12T00:00:00Z');`);
  const salt = 'ab'.repeat(16), hash = (pw) => salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
  db.prepare('INSERT INTO users (username, pass_hash) VALUES (?, ?)').run('treasurer', hash('old-staff-password'));
  db.close();
}

describe('upgrading from the first version', () => {
  test('orders, tickets, totals, logins and wording all carry over', async () => {
    const dir = tempDir();
    firstVersion(dir);
    const s = await startSite({ dir, date: null });
    try {
      const text = (await s.admin.open('/admin/report')).text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      for (const line of ['Ticket sales, 3 orders ₱1,400.00', 'Less refunds, 1 order −₱200.00', 'Sound &amp; lights ₱300.00', 'Online payment fees (PayMongo) ₱5.00', 'Net proceeds ₱895.00', '₱1,200.00 from before cash counts existed']) assert.ok(text.includes(line), line);
      const page = (await s.person().open('/event/1')).text;
      for (const words of ['Barangay Concert Tickets', 'Pay cash at the Barangay Hall', 'Purok / street address in the barangay']) assert.ok(page.includes(words), words);
      assert.match((await s.person().open('/order/tok1')).text, /OLDTICKETA/);
      assert.equal((await s.admin.json('/admin/gate/admit', { event: 1, code: 'https://x.ph/admin/checkin?code=OLDTICKETA' })).ok, true);
      assert.equal((await s.admin.json('/admin/gate/admit', { event: 1, code: 'OLDTICKETB' })).why, 'used');
      const old = s.person();
      assert.equal((await old.login('treasurer', 'old-staff-password')).redirect, '/admin', 'old accounts stay admins');
      assert.ok(fs.readdirSync(path.join(dir, 'backups')).some((f) => f.startsWith('before-upgrade-')), 'a copy was kept before upgrading');
    } finally { await s.stop(); }
  });

  test('starting again does not upgrade twice', async () => {
    const dir = tempDir();
    firstVersion(dir);
    const { cpSync } = fs, copy = tempDir();
    const a = await startSite({ dir, date: null });
    a.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    cpSync(dir, copy, { recursive: true });
    await a.stop();
    const b = await startSite({ dir: copy, date: null });
    try { assert.equal(b.one('SELECT COUNT(*) n FROM orders').n, 3); assert.equal(fs.readdirSync(path.join(copy, 'backups')).filter((f) => f.startsWith('before-upgrade-')).length, 1); } finally { await b.stop(); }
  });
});
