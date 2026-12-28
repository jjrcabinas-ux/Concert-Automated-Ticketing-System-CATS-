// Activity log: who did what, and when. The database itself refuses to change or delete these rows.
const { q, now } = require('./db');

const SYSTEM = { username: 'System', role: '' };
const BUYER = { username: 'Buyer', role: '' };

function log(who, action, text, { eventId = null, entity = null, id = null, before, after } = {}) {
  const detail = before || after ? JSON.stringify({ before, after }) : null;
  q(`INSERT INTO audit_log (at, username, role, action, event_id, entity, entity_id, summary, detail) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(now(), who.username, who.role || '', action, eventId, entity, id, text, detail);
}

const PER_PAGE = 60;
function listLog({ eventId, who, search, page = 1 } = {}) {
  const where = [], args = [];
  if (eventId) { where.push('(event_id = ? OR event_id IS NULL)'); args.push(eventId); }
  if (who) { where.push('username = ?'); args.push(who); }
  if (search) { where.push(`(summary LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\')`); const s = like(search); args.push(s, s); }
  const cond = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = q(`SELECT COUNT(*) n FROM audit_log ${cond}`).get(...args).n;
  const rows = q(`SELECT * FROM audit_log ${cond} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, PER_PAGE, (page - 1) * PER_PAGE);
  return { rows, total, pages: Math.max(1, Math.ceil(total / PER_PAGE)) };
}
const history = (entity, id) => q('SELECT * FROM audit_log WHERE entity = ? AND entity_id = ? ORDER BY id').all(entity, id);
const logNames = () => q('SELECT DISTINCT username FROM audit_log ORDER BY username').all().map((r) => r.username);

// Turns typed text into a safe "contains" search (so % and _ are treated as ordinary characters).
const like = (s) => '%' + String(s).replace(/[\\%_]/g, '\\$&') + '%';

module.exports = { log, listLog, history, logNames, like, SYSTEM, BUYER };
