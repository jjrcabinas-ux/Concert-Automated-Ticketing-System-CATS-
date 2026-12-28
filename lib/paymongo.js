// PayMongo: checkout pages, payment notices (webhooks) and refunds. Amounts are in centavos, same as our database.
// Docs: https://docs.paymongo.com/docs/payment-channels-hosted-checkout
const crypto = require('node:crypto');

const API = () => process.env.PAYMONGO_API_URL || 'https://api.paymongo.com/v1';
const key = () => (process.env.PAYMONGO_SECRET_KEY || '').trim();
const enabled = () => !!key();
const mode = () => !enabled() ? 'demo' : key().startsWith('sk_live') ? 'live' : 'test';
const methods = () => (process.env.PAYMONGO_METHODS || 'gcash,paymaya').split(',').map((s) => s.trim()).filter(Boolean);

// `gateway` marks messages that may be shown to people. `refused` means PayMongo clearly said no (so nothing happened);
// without it the outcome is unknown, for example after a timeout.
const problem = (message, more) => Object.assign(new Error(message), { gateway: true }, more);

async function call(method, path, attributes, onceKey) {
  let res, body;
  try {
    res = await fetch(API() + path, {
      method,
      headers: {
        Authorization: 'Basic ' + Buffer.from(key() + ':').toString('base64'), 'Content-Type': 'application/json', Accept: 'application/json',
        // Sending the same request twice with the same key makes PayMongo repeat its first answer instead of acting again.
        ...(onceKey ? { 'Idempotency-Key': onceKey } : {}),
      },
      body: attributes ? JSON.stringify({ data: { attributes } }) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    body = await res.json().catch(() => ({}));
  } catch {
    throw problem('We could not reach the payment provider. Please try again in a minute.');
  }
  if (!res.ok) {
    const detail = body.errors?.map((e) => e.detail).filter(Boolean).join(' ') || `HTTP ${res.status}`;
    console.error('PayMongo error', method, path, res.status, JSON.stringify(body));
    throw problem('The payment provider could not process this. Please try again in a minute, or choose another way to pay.', { refused: res.status >= 400 && res.status < 500, detail });
  }
  return body.data;
}

// Creates the hosted checkout page for an order. Returns the session ({ id, attributes.checkout_url }).
function createCheckout(order, baseUrl) {
  return call('POST', '/checkout_sessions', {
    line_items: order.items.filter((i) => i.unit_price > 0).map((i) => ({ name: i.name, amount: i.unit_price, currency: 'PHP', quantity: i.qty })),
    payment_method_types: methods(),
    success_url: `${baseUrl}/pay/${order.token}/return`,
    cancel_url: `${baseUrl}/order/${order.token}`,
    reference_number: order.ref,
    description: `${order.event_name}, order ${order.ref}`,
    billing: { name: order.buyer_name, phone: order.mobile, ...(order.email ? { email: order.email } : {}) },
    send_email_receipt: false,
  }, `checkout-${order.token}`);
}
const getCheckout = (id) => call('GET', '/checkout_sessions/' + encodeURIComponent(id));
const expireCheckout = (id) => call('POST', `/checkout_sessions/${encodeURIComponent(id)}/expire`);
const refund = (paymentId, amount) => call('POST', '/refunds', { amount, payment_id: paymentId, reason: 'requested_by_customer' }, `refund-${paymentId}`);
const createWebhook = (url) => call('POST', '/webhooks', { url, events: ['checkout_session.payment.paid'] });

// The one successful payment of a checkout session, or undefined if it has not been paid.
const paidPayment = (session) => (session?.attributes?.payments || []).find((p) => p.attributes?.status === 'paid');

// Payment notices come in two layouts in PayMongo's documentation, depending on the page:
//   { data: { type: 'event', attributes: { type: 'checkout_session.payment.paid', data: {session} } } }
//   { data: { type: 'checkout_session.payment.paid', data: {session} } }
function readNotice(body) {
  const d = body?.data || {};
  const n = d.attributes?.type && d.attributes?.data ? { type: d.attributes.type, session: d.attributes.data } : { type: d.type, session: d.data };
  return n.type === 'checkout_session.payment.paid' && n.session?.id ? n.session : null;
}

// Paymongo-Signature: "t=<timestamp>,te=<test signature>,li=<live signature>", each HMAC-SHA256(t + "." + raw body, webhook secret).
function verifyWebhook(rawBody, header) {
  const secret = (process.env.PAYMONGO_WEBHOOK_SECRET || '').trim();
  if (!secret || !header || !Buffer.isBuffer(rawBody)) return false;
  const parts = Object.fromEntries(String(header).split(',').map((p) => { const i = p.indexOf('='); return [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }));
  if (!parts.t) return false;
  const expected = crypto.createHmac('sha256', secret).update(parts.t + '.').update(rawBody).digest('hex');
  return [parts.te, parts.li].some((sig) => sig && sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)));
}

module.exports = { enabled, mode, methods, createCheckout, getCheckout, expireCheckout, refund, createWebhook, paidPayment, readNotice, verifyWebhook };
