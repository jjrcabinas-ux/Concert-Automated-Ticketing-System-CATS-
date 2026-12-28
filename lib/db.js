// Database connection, table layout and backups. Money is always stored in centavos (whole numbers).
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR } = require('./config');

const BACKUP_DIR = path.join(DATA_DIR, 'backups');
fs.mkdirSync(BACKUP_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'tickets.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

const now = () => new Date().toISOString();
const manilaNow = () => new Date(Date.now() + 8 * 3600e3).toISOString();      // for the dates in backup file names

const prepared = new Map();
function q(sql) {
  if (!prepared.has(sql)) prepared.set(sql, db.prepare(sql));
  return prepared.get(sql);
}

// Runs fn as one all-or-nothing change. Calls inside another tx simply join it.
let depth = 0;
function tx(fn) {
  if (depth) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth = 1;
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  finally { depth = 0; }
}

// An error whose message is meant for the person using the site.
class UserError extends Error {}

// ---------- table layout ----------
// Each step runs once, in order; the database remembers how far it got (PRAGMA user_version).
// To change the layout later, add a new step at the end. Never edit a step that has already gone live.
const addColumns = (table, cols) => {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const col of cols) if (!have.has(col.split(' ')[0])) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
};

const STEPS = [
  // 1. The first version of CATS, unchanged, so its databases open as they are.
  () => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, event_date TEXT NOT NULL, venue TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', on_sale INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ticket_types (
      id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id),
      name TEXT NOT NULL, price INTEGER NOT NULL, capacity INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY, ref TEXT NOT NULL UNIQUE, token TEXT NOT NULL UNIQUE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      buyer_name TEXT NOT NULL, mobile TEXT NOT NULL, address TEXT NOT NULL DEFAULT '',
      payment_method TEXT NOT NULL,            -- 'online' | 'transfer' | 'cash' | 'free' | 'comp'
      payment_ref TEXT, received_by TEXT,
      status TEXT NOT NULL,                    -- 'pending' | 'paid' | 'cancelled' | 'refunded'
      total INTEGER NOT NULL,
      created_at TEXT NOT NULL, expires_at TEXT, paid_at TEXT, closed_at TEXT, note TEXT
    );
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id),
      ticket_type_id INTEGER NOT NULL REFERENCES ticket_types(id),
      qty INTEGER NOT NULL, unit_price INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      ticket_type_id INTEGER NOT NULL REFERENCES ticket_types(id),
      status TEXT NOT NULL DEFAULT 'valid',    -- 'valid' | 'used' | 'void'
      checked_in_at TEXT, checked_in_by TEXT
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id),
      spent_on TEXT NOT NULL, category TEXT NOT NULL, description TEXT NOT NULL,
      amount INTEGER NOT NULL, recorded_by TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, username TEXT NOT NULL, expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_event ON orders(event_id, status);
    CREATE INDEX IF NOT EXISTS idx_tickets_order ON tickets(order_id);`);
    addColumns('orders', ['gateway_id TEXT', 'gateway_url TEXT', 'gateway_open INTEGER NOT NULL DEFAULT 0', 'gateway_fee INTEGER NOT NULL DEFAULT 0']);
  },

  // 2. Staff roles, GCash/bank transfers, cash counts, other income, approvals, budget, book lock, activity log.
  () => {
    const upgraded = !!db.prepare('SELECT 1 FROM events').get();
    addColumns('users', [`name TEXT NOT NULL DEFAULT ''`,
      `role TEXT NOT NULL DEFAULT 'admin'`,          // accounts from the first version could do everything
      'active INTEGER NOT NULL DEFAULT 1', 'created_at TEXT', 'last_login_at TEXT']);
    addColumns('events', [`purpose TEXT NOT NULL DEFAULT ''`, 'sales_open TEXT', 'sales_close TEXT',
      'income_goal INTEGER NOT NULL DEFAULT 0', 'poster_id INTEGER', 'locked_at TEXT', 'locked_by TEXT']);
    addColumns('ticket_types', ['active INTEGER NOT NULL DEFAULT 1']);
    addColumns('orders', [`email TEXT NOT NULL DEFAULT ''`,
      `channel TEXT NOT NULL DEFAULT 'web'`,         // 'web' | 'door' | 'comp'
      'proof_status TEXT',                           // GCash/bank transfer: 'submitted' | 'rejected' | 'confirmed'
      'proof_file INTEGER', 'proof_at TEXT', 'proof_note TEXT', 'verified_by TEXT', 'verified_at TEXT',
      'shift_id INTEGER',                            // the cash count this cash belongs to
      'refund_via TEXT', 'refund_reason TEXT',
      'refund_state TEXT',                           // PayMongo refunds: 'sending' | 'sent' | 'check'
      'flag TEXT']);                                 // a payment problem someone must look at
    addColumns('tickets', ['scan_id TEXT']);         // lets a gate phone safely re-send a scan
    addColumns('expenses', [`payee TEXT NOT NULL DEFAULT ''`, `or_no TEXT NOT NULL DEFAULT ''`, 'file_id INTEGER',
      `status TEXT NOT NULL DEFAULT 'paid'`,         // 'submitted' | 'approved' | 'paid' | 'rejected' | 'void'
      'paid_on TEXT', 'approved_by TEXT', 'approved_at TEXT', 'self_approved INTEGER NOT NULL DEFAULT 0', 'closed_note TEXT']);
    db.exec(`
    UPDATE expenses SET paid_on = spent_on WHERE paid_on IS NULL;
    CREATE TABLE income (
      id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id),
      received_on TEXT NOT NULL, type TEXT NOT NULL, source TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
      amount INTEGER NOT NULL CHECK (amount > 0), received_via TEXT NOT NULL, or_no TEXT NOT NULL DEFAULT '', file_id INTEGER,
      status TEXT NOT NULL DEFAULT 'recorded',       -- 'recorded' | 'void'
      closed_note TEXT, recorded_by TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE budgets (
      event_id INTEGER NOT NULL REFERENCES events(id), category TEXT NOT NULL, amount INTEGER NOT NULL,
      PRIMARY KEY (event_id, category)
    );
    CREATE TABLE shifts (
      id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id), username TEXT NOT NULL,
      opened_at TEXT NOT NULL, opening_float INTEGER NOT NULL DEFAULT 0,
      closed_at TEXT, pieces TEXT, expected INTEGER, counted INTEGER, explanation TEXT NOT NULL DEFAULT '',
      confirmed_by TEXT, confirmed_at TEXT
    );
    CREATE UNIQUE INDEX one_open_shift ON shifts(event_id, username) WHERE closed_at IS NULL;
    CREATE TABLE files (
      id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,   -- 'poster' | 'logo' | 'payqr' | 'proof' | 'receipt'
      mime TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sent_forms (key TEXT PRIMARY KEY, redirect TEXT NOT NULL, at TEXT NOT NULL);   -- so a form sent twice acts once
    CREATE TABLE gateway_payments (                  -- every PayMongo payment we have acted on, so none is handled twice
      payment_id TEXT PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), amount INTEGER NOT NULL, outcome TEXT NOT NULL, at TEXT NOT NULL,
      refund TEXT                                    -- money that has to go back by itself: 'sending' | 'sent' | 'check'
    );
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, username TEXT NOT NULL, role TEXT NOT NULL, action TEXT NOT NULL,
      event_id INTEGER, entity TEXT, entity_id INTEGER, summary TEXT NOT NULL, detail TEXT
    );
    CREATE TRIGGER audit_no_edit BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'The activity log cannot be changed'); END;
    CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'The activity log cannot be changed'); END;
    CREATE INDEX idx_audit_entity ON audit_log(entity, entity_id);
    CREATE INDEX idx_audit_event ON audit_log(event_id, id);
    CREATE INDEX idx_items_order ON order_items(order_id);
    CREATE INDEX idx_items_type ON order_items(ticket_type_id);
    CREATE INDEX idx_orders_mobile ON orders(mobile);
    CREATE UNIQUE INDEX one_use_per_reference ON orders(payment_ref)
      WHERE payment_method = 'transfer' AND payment_ref IS NOT NULL AND status <> 'cancelled';`);
    // A site that is already running keeps the words it shows today; new sites start neutral.
    if (upgraded) {
      const put = db.prepare('INSERT INTO settings VALUES (?,?)');
      put.run('site_name', 'Barangay Concert Tickets');
      put.run('cash_place', 'the Barangay Hall');
      put.run('ask_address', '1');
      put.run('address_label', 'Purok / street address in the barangay');
    }
  },
];

function upgrade() {
  let v = db.prepare('PRAGMA user_version').get().user_version;
  if (v >= STEPS.length) return;
  const hasData = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'`).get();
  if (hasData) backupTo(path.join(BACKUP_DIR, `before-upgrade-${manilaNow().slice(0, 19).replace(/[:T]/g, '-')}.db`));
  for (; v < STEPS.length; v++) tx(() => { STEPS[v](); db.exec(`PRAGMA user_version = ${v + 1}`); });
}

// ---------- backups ----------
// A complete copy in one file. (Copying tickets.db by hand can miss the newest orders, which sit in tickets.db-wal.)
function backupTo(file) {
  fs.rmSync(file, { force: true });
  db.prepare('VACUUM INTO ?').run(file);
  return file;
}

// One copy a day, for up to a week. Copies may never crowd out the live records on a small disk,
// so together they use at most a quarter of it, and none is made when space is short.
const KEEP_DAILY = 7;
function dailyBackup() {
  const file = path.join(BACKUP_DIR, `daily-${manilaNow().slice(0, 10)}.db`);
  if (fs.existsSync(file)) return false;
  const disk = fs.statfsSync(DATA_DIR), size = (f) => fs.statSync(path.join(BACKUP_DIR, f)).size, live = fs.statSync(path.join(DATA_DIR, 'tickets.db')).size;
  if (disk.bavail * disk.bsize < live * 3) { console.error('Not enough disk space for the daily backup.'); return false; }
  backupTo(file);
  const copies = fs.readdirSync(BACKUP_DIR).filter((f) => f.startsWith('daily-')).sort().reverse(), room = (disk.blocks * disk.bsize) / 4;
  let used = 0;
  copies.forEach((f, i) => { used += size(f); if (i >= KEEP_DAILY || (i && used > room)) fs.rmSync(path.join(BACKUP_DIR, f), { force: true }); });
  return true;
}

upgrade();

module.exports = { db, q, tx, now, UserError, BACKUP_DIR, backupTo, dailyBackup };
