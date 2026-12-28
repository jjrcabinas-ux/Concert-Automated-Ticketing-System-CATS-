// Settings that come from the host or the .env file.
// Wording, payment details and everything else the organiser can change lives in lib/settings.js instead.
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* no .env file */ }
const env = process.env;

const PUBLIC_URL = (env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
const HOSTED = !!PUBLIC_URL || env.NODE_ENV === 'production';

module.exports = {
  ROOT, PUBLIC_URL, HOSTED,
  HTTPS: PUBLIC_URL.startsWith('https:'),
  PORT: env.PORT || 3000,
  DATA_DIR: env.DATA_DIR || path.join(ROOT, 'data'),
  ADMIN_PASSWORD: (env.ADMIN_PASSWORD || '').trim(),
  // The demo payment button hands out free tickets, so it only exists on a local test copy, never on the hosted site.
  DEMO_OK: env.ALLOW_DEMO_PAYMENTS === '1' || !HOSTED,
  // Which visitor address to believe (used only to slow down password guessing and mass reservations).
  // Railway replaces X-Real-IP itself, so visitors cannot fake it. Elsewhere we trust the nearest proxy only.
  ON_RAILWAY: !!(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID),
  PROXIES: Number(env.TRUST_PROXY ?? (HOSTED ? 1 : 0)),
  // Optional e-ticket emails (resend.com). Without a key the site simply doesn't ask for an email address.
  RESEND_API_KEY: (env.RESEND_API_KEY || '').trim(),
  EMAIL_FROM: (env.EMAIL_FROM || '').trim(),
  RESEND_API_URL: env.RESEND_API_URL || 'https://api.resend.com',
};
