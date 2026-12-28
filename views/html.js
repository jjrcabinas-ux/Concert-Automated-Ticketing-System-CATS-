// HTML building blocks. html`...` escapes every value on its own, so text typed by a buyer can never turn into code.
class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const show = (v) => (v === null || v === undefined || v === false || v === true ? '' : v instanceof Safe ? v.s : Array.isArray(v) ? v.map(show).join('') : esc(v));
const html = (parts, ...vals) => new Safe(parts.reduce((out, p, i) => out + p + (i < vals.length ? show(vals[i]) : ''), ''));
const raw = (s) => new Safe(String(s));

const TZ = 'Asia/Manila';
const num = (n) => Number(n || 0).toLocaleString('en-PH');
const peso = (c) => (c < 0 ? '−₱' : '₱') + (Math.abs(c || 0) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Short form for headline figures: ₱12,500 instead of ₱12,500.00 when there are no centavos.
const pesoShort = (c) => peso(c).replace(/\.00$/, '');
const plural = (n, one, many = one + 's') => `${num(n)} ${n === 1 ? one : many}`;

const fmt = (opts) => { const f = new Intl.DateTimeFormat('en-PH', { timeZone: TZ, ...opts }); return (v) => (v ? f.format(new Date(v)) : ''); };
const fmtDateTime = fmt({ month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtDay = fmt({ month: 'short', day: 'numeric', year: 'numeric' });
const fmtShortDay = fmt({ month: 'short', day: 'numeric' });
const fmtTime = fmt({ hour: 'numeric', minute: '2-digit' });
const fmtFull = fmt({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtWhen = fmt({ weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const noAt = (s) => s.replace(/ at /, ', ');
// Concert times are typed as local Manila time ("2027-02-14T19:00").
const fmtEventDate = (local) => noAt(fmtFull(local + ':00+08:00'));
const fmtLocalWhen = (local) => noAt(fmtWhen(local + ':00+08:00'));

const METHOD = { online: 'Paid online', transfer: 'GCash or bank transfer', cash: 'Cash', free: 'Free ticket', comp: 'Complimentary' };
const STATUS = { pending: 'Unpaid', paid: 'Paid', cancelled: 'Cancelled', refunded: 'Refunded', valid: 'Valid', used: 'Used', void: 'Cancelled',
  check: 'To check', submitted: 'For approval', approved: 'To pay', rejected: 'Not approved', open: 'Open', recorded: 'Recorded' };
const badge = (status, label) => html`<span class="badge ${status}">${label || STATUS[status] || status}</span>`;
const orderBadge = (o) => (o.proof_status !== 'submitted' ? badge(o.status) : o.status === 'pending' ? badge('check') : o.status === 'paid' ? badge('check', 'Paid, to check') : badge(o.status));

// Reading form fields.
const clean = (s, max = 120) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanLines = (s, max = 2000) => String(s ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
function centavos(s) {
  const t = String(s ?? '').replace(/[₱,\s]/g, '');
  return /^\d+(\.\d{1,2})?$/.test(t) ? Math.round(parseFloat(t) * 100) : NaN;
}
const amountField = (c) => (c ? (c / 100).toFixed(2).replace(/\.00$/, '') : '');

module.exports = { html, raw, esc, show, num, peso, pesoShort, plural, fmtDateTime, fmtDay, fmtShortDay, fmtTime, fmtEventDate, fmtLocalWhen, noAt,
  METHOD, STATUS, badge, orderBadge, clean, cleanLines, centavos, amountField };
