// Slows down password guessing and mass reservations. Many buyers can share one address (church Wi-Fi, mobile data),
// so the limits are set well above what real people do.
const { UserError } = require('./db');
const { ON_RAILWAY } = require('./config');

const visitor = (req) => (ON_RAILWAY && req.get('x-real-ip')) || req.ip || 'unknown';

const counters = new Map();
function hit(name, max, minutes, cost = 1) {
  const t = Date.now(), c = counters.get(name);
  if (!c || t > c.until) { counters.set(name, { n: cost, until: t + minutes * 60e3 }); return cost <= max; }
  c.n += cost;
  return c.n <= max;
}
const over = (name, max) => { const c = counters.get(name); return !!c && Date.now() < c.until && c.n >= max; };
const reset = (name) => counters.delete(name);
setInterval(() => { const t = Date.now(); for (const [k, c] of counters) if (t > c.until) counters.delete(k); }, 5 * 60e3).unref();

// Route guard: at most `max` requests per visitor in `minutes`.
const limit = (name, max, minutes, message = 'Too many tries. Please wait a few minutes and try again.') => (req, res, next) => {
  if (!hit(`${name}|${visitor(req)}`, max, minutes)) throw new UserError(message);
  next();
};

module.exports = { visitor, hit, over, reset, limit };
