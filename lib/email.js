// Optional e-ticket emails through Resend (resend.com). Without RESEND_API_KEY and EMAIL_FROM nothing is sent
// and the site doesn't ask buyers for an email address.
const { RESEND_API_KEY, RESEND_API_URL, EMAIL_FROM } = require('./config');
const { log, SYSTEM } = require('./audit');
const settings = require('./settings');
const O = require('./orders');
const { esc, fmtEventDate } = require('../views/html');

const enabled = () => !!(RESEND_API_KEY && EMAIL_FROM);

async function send(order, subject, lines, button) {
  if (!enabled() || !order.email) return false;
  const site = settings.get('site_name');
  const html = `<div style="font:16px/1.6 Arial,sans-serif;color:#2b3140;max-width:520px;margin:auto">
    ${lines.map((l) => `<p>${esc(l)}</p>`).join('')}
    <p><a href="${esc(button.href)}" style="display:inline-block;background:#c0262d;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">${esc(button.label)}</a></p>
    <p style="color:#5f6878;font-size:13px">Order ${esc(order.ref)}. Sent by ${esc(site)}${settings.get('contact') ? '. Questions? ' + esc(settings.get('contact')) : ''}</p></div>`;
  const text = [...lines, `${button.label}: ${button.href}`, `Order ${order.ref}, ${site}`].join('\n\n');
  try {
    const res = await fetch(RESEND_API_URL + '/emails', {
      method: 'POST', headers: { Authorization: 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: EMAIL_FROM, to: [order.email], subject, html, text }), signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    log(SYSTEM, 'email', `Emailed “${subject}” to the buyer of ${order.ref}`, { eventId: order.event_id, entity: 'order', id: order.id });
    return true;
  } catch (e) {
    console.error('Email failed for', order.ref, e.message);
    log(SYSTEM, 'email', `Could not email the buyer of ${order.ref}`, { eventId: order.event_id, entity: 'order', id: order.id });
    return false;
  }
}

// These never hold up a sale: if an email fails, the tickets are still on the order page.
function ticketsReady(orderId, baseUrl) {
  const o = O.byId(orderId);
  return send(o, `Your tickets for ${o.event_name}`, [`Hi ${o.buyer_name},`, `Your payment is confirmed. Here ${o.qty === 1 ? 'is your ticket' : `are your ${o.qty} tickets`} for ${o.event_name}, ${fmtEventDate(o.event_date)}, at ${o.venue}.`, 'Show each QR code at the gate. One QR code lets one person in.'],
    { href: `${baseUrl}/order/${o.token}`, label: o.qty === 1 ? 'Open my ticket' : 'Open my tickets' });
}
function paymentNotFound(orderId, reason, baseUrl) {
  const o = O.byId(orderId);
  return send(o, `We could not confirm your payment for order ${o.ref}`, [`Hi ${o.buyer_name},`, `We checked the payment you sent for ${o.event_name}, but could not confirm it: ${reason}`, 'Your seats are still held for now. Open your order to send the right reference number.'],
    { href: `${baseUrl}/order/${o.token}`, label: 'Open my order' });
}

module.exports = { enabled, ticketsReady, paymentNotFound };
