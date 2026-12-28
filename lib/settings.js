// Wording and payment details the organiser can change under Set up > Settings, without touching any code.
const { q, tx } = require('./db');
const { log } = require('./audit');

const DEFAULTS = {
  site_name: 'Concert Tickets',
  org_name: '',
  contact: '',
  logo_id: '',
  cash_on: '1',
  cash_place: 'our office',
  transfer_on: '0',
  transfer_details: '',
  transfer_qr_id: '',
  ask_address: '0',
  address_label: 'Address',
  refund_policy: '',
  privacy_notice: '',
  sign_prepared: '',
  sign_reviewed: '',
  sign_approved: '',
  setup_done: '',          // comma list of finished setup steps, or "hidden"
  backup_downloaded: '',   // when someone last saved a backup
};

let cache;
const all = () => (cache ||= { ...DEFAULTS, ...Object.fromEntries(q('SELECT key, value FROM settings').all().map((r) => [r.key, r.value])) });
const get = (key) => all()[key];
const isOn = (key) => get(key) === '1';

// Quiet write, for things the system keeps track of itself.
function put(key, value) {
  q('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  cache = null;
}

// Saves only what changed, and records the change.
function save(values, by) {
  const before = {}, after = {};
  for (const [k, v] of Object.entries(values)) {
    if (!(k in DEFAULTS) || v === undefined || String(v) === get(k)) continue;
    before[k] = get(k); after[k] = String(v);
  }
  if (!Object.keys(after).length) return false;
  tx(() => {
    for (const [k, v] of Object.entries(after)) put(k, v);
    log(by, 'settings', 'Changed settings: ' + Object.keys(after).map((k) => k.replace(/_/g, ' ').replace(/ id$/, '')).join(', '), { before, after });
  });
  return true;
}

const markStep = (step) => { const s = new Set(get('setup_done').split(',').filter(Boolean)); if (!s.has(step)) { s.add(step); put('setup_done', [...s].join(',')); } };

module.exports = { all, get, isOn, put, save, markStep };
