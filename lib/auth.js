// Staff accounts, roles and sign-in.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { q, tx, now, UserError } = require('./db');
const { log, SYSTEM } = require('./audit');
const { ADMIN_PASSWORD, DATA_DIR } = require('./config');

// ---------- roles ----------
// Kept apart on purpose: the person who takes the money is not the person who confirms or reports it.
const ROLES = {
  admin: { label: 'Admin', home: '/admin', does: 'Everything: concert set-up, staff, approvals, refunds and closing the books' },
  finance: { label: 'Finance', home: '/admin', does: 'Checks GCash and bank payments, records income and expenses, confirms cash counts, sees the reports' },
  cashier: { label: 'Cashier', home: '/admin/sell', does: 'Sells tickets, receives cash for reservations, counts own cash' },
  gate: { label: 'Gate', home: '/admin/checkin', does: 'Scans tickets at the entrance' },
};
const CAN = {
  dashboard: ['admin', 'finance'],
  sell: ['admin', 'cashier'],
  cash: ['admin', 'cashier'],
  orders: ['admin', 'finance', 'cashier'],
  cancel: ['admin', 'finance'],      // release an unpaid reservation
  verify: ['admin', 'finance'],      // confirm GCash / bank transfers
  refund: ['admin'],
  gate: ['admin', 'gate'],
  money: ['admin', 'finance'],
  approve: ['admin'],
  report: ['admin', 'finance'],
  log: ['admin', 'finance'],
  setup: ['admin'],
};
const can = (user, thing) => !!user && CAN[thing].includes(user.role);

// ---------- passwords ----------
const hashPassword = (pw, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
function passwordMatches(pw, stored) {
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(pw, salt, 32), Buffer.from(hash, 'hex'));
}
const NOBODY = hashPassword(crypto.randomBytes(12).toString('hex'));   // so an unknown username takes as long as a known one

const WORDS = ('mango river candle guitar lantern coral harvest melody bamboo sunrise pepper island garden velvet copper breeze '
  + 'maple window basket silver planet ribbon thunder marble cotton walnut pocket summer pebble tulip rocket jasmine '
  + 'violin cinnamon harbor meadow orchid saddle tambourine umbrella valley willow anchor banner cactus dolphin ember falcon '
  + 'ginger hammock indigo jungle kettle lemon magnet nutmeg olive parade quartz raisin sparrow teapot').split(' ');
// Easy to read out to a volunteer, e.g. "mango-river-4821".
const easyPassword = () => `${WORDS[crypto.randomInt(WORDS.length)]}-${WORDS[crypto.randomInt(WORDS.length)]}-${crypto.randomInt(1000, 10000)}`;

// ---------- sign-in ----------
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const SESSION_HOURS = 16;            // long enough for a full event day

function checkLogin(username, pw) {
  const u = q('SELECT * FROM users WHERE username = ?').get(String(username || '').trim().toLowerCase());
  const ok = passwordMatches(String(pw || '').trim(), u ? u.pass_hash : NOBODY);
  return ok && u && u.active ? u : null;
}
function createSession(user) {
  const token = crypto.randomBytes(24).toString('hex');
  q('DELETE FROM sessions WHERE expires_at < ?').run(now());
  q('INSERT INTO sessions (token, username, expires_at) VALUES (?,?,?)').run(tokenHash(token), user.username, new Date(Date.now() + SESSION_HOURS * 3600e3).toISOString());
  q('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), user.id);
  return token;
}
function sessionUser(token) {
  if (!token) return null;
  const u = q(`SELECT u.id, u.username, u.name, u.role FROM sessions s JOIN users u ON u.username = s.username
               WHERE s.token = ? AND s.expires_at > ? AND u.active = 1`).get(tokenHash(token), now());
  return u ? { ...u, name: u.name || u.username } : null;
}
const endSession = (token) => q('DELETE FROM sessions WHERE token = ?').run(tokenHash(token));
const endAllSessions = (username) => q('DELETE FROM sessions WHERE username = ?').run(username);

// ---------- accounts ----------
const listUsers = () => q('SELECT id, username, name, role, active, last_login_at FROM users ORDER BY active DESC, role, name').all();
// The name to show for a username kept in the records.
const nameOf = (username) => (username && q('SELECT name FROM users WHERE username = ?').get(username)?.name) || username || '';
const getUser = (id) => q('SELECT * FROM users WHERE id = ?').get(id);
const activeAdmins = () => q(`SELECT COUNT(*) n FROM users WHERE role = 'admin' AND active = 1`).get().n;
// The hosting setting ADMIN_PASSWORD decides this one, so changing it here would not last.
const passwordFromHost = (u) => u.username === 'admin' && !!ADMIN_PASSWORD;

function addUser({ name, username, role }, by) {
  if (!name) throw new UserError('Enter the person’s name.');
  if (!/^[a-z0-9][a-z0-9._-]{2,29}$/.test(username)) throw new UserError('Usernames need 3 to 30 letters or numbers, without spaces.');
  if (!ROLES[role]) throw new UserError('Choose what this person will do.');
  if (q('SELECT 1 FROM users WHERE username = ?').get(username)) throw new UserError(`The username “${username}” is already taken.`);
  const password = easyPassword();
  tx(() => {
    const r = q('INSERT INTO users (username, pass_hash, name, role, active, created_at) VALUES (?,?,?,?,1,?)').run(username, hashPassword(password), name, role, now());
    log(by, 'staff', `Added ${name} (${username}) as ${ROLES[role].label}`, { entity: 'user', id: r.lastInsertRowid });
  });
  return password;
}
function updateUser(id, { name, role, active }, by) {
  const u = getUser(id);
  if (!u) throw new UserError('That account no longer exists.');
  if (!ROLES[role]) throw new UserError('Choose what this person will do.');
  if (u.role === 'admin' && u.active && (role !== 'admin' || !active) && activeAdmins() <= 1)
    throw new UserError('This is the only admin. Give someone else the Admin role first.');
  tx(() => {
    q('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?').run(name || u.name, role, active ? 1 : 0, id);
    if (!active || role !== u.role) endAllSessions(u.username);
    log(by, 'staff', `${active ? 'Updated' : 'Switched off'} the account of ${name || u.name || u.username}`, { entity: 'user', id,
      before: { name: u.name, role: u.role, active: !!u.active }, after: { name, role, active: !!active } });
  });
}
function resetPassword(id, by) {
  const u = getUser(id);
  if (!u) throw new UserError('That account no longer exists.');
  if (passwordFromHost(u)) throw new UserError('This password comes from ADMIN_PASSWORD in your hosting settings. Change it there.');
  const password = easyPassword();
  tx(() => {
    q('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(password), id);
    endAllSessions(u.username);
    log(by, 'staff', `Gave ${u.name || u.username} a new password`, { entity: 'user', id });
  });
  return { user: u, password };
}
function changeOwnPassword(user, current, next) {
  const u = getUser(user.id);
  if (passwordFromHost(u)) throw new UserError('This password comes from ADMIN_PASSWORD in your hosting settings. Change it there.');
  if (!passwordMatches(String(current || '').trim(), u.pass_hash)) throw new UserError('Your current password is not right.');
  if (String(next || '').trim().length < 10) throw new UserError('Use at least 10 characters for the new password.');
  tx(() => {
    q('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(String(next).trim()), u.id);
    endAllSessions(u.username);
    log(user, 'staff', 'Changed own password', { entity: 'user', id: u.id });
  });
}

// ---------- first admin ----------
function setUpAdmin() {
  const admin = q(`SELECT * FROM users WHERE username = 'admin'`).get();
  const create = (pw) => q(`INSERT INTO users (username, pass_hash, name, role, active, created_at) VALUES ('admin', ?, 'Admin', 'admin', 1, ?)`).run(hashPassword(pw), now());
  if (ADMIN_PASSWORD) {
    // Hosted setup: the password comes from the ADMIN_PASSWORD setting and is re-applied on every start,
    // so changing that setting and restarting is how the password is changed or recovered.
    if (ADMIN_PASSWORD.length < 10) throw new Error('ADMIN_PASSWORD must be at least 10 characters.');
    if (!admin) { create(ADMIN_PASSWORD); console.log('Admin account created with the password from ADMIN_PASSWORD.'); }
    else if (!passwordMatches(ADMIN_PASSWORD, admin.pass_hash)) {
      q(`UPDATE users SET pass_hash = ?, role = 'admin', active = 1 WHERE username = 'admin'`).run(hashPassword(ADMIN_PASSWORD));
      endAllSessions('admin');
      log(SYSTEM, 'staff', 'Admin password changed from the hosting settings');
      console.log('Admin password updated from ADMIN_PASSWORD.');
    } else if (!admin.active || admin.role !== 'admin') q(`UPDATE users SET role = 'admin', active = 1 WHERE username = 'admin'`).run();
  } else if (!q('SELECT 1 FROM users').get()) {
    const pw = easyPassword();
    create(pw);
    fs.writeFileSync(path.join(DATA_DIR, 'admin-credentials.txt'), `Admin login for /admin\nusername: admin\npassword: ${pw}\n`, { mode: 0o600 });
    console.log('Admin account created. Credentials saved to data/admin-credentials.txt');
  }
}
setUpAdmin();

module.exports = { ROLES, can, checkLogin, createSession, sessionUser, endSession, SESSION_HOURS,
  listUsers, getUser, nameOf, addUser, updateUser, resetPassword, changeOwnPassword, passwordFromHost, activeAdmins };
