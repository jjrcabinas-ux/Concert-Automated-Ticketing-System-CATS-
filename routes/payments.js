// Online payment pages and PayMongo's payment notices.
const express = require('express');
const { DEMO_OK } = require('../lib/config');
const O = require('../lib/orders');
const PM = require('../lib/paymongo');
const pay = require('../lib/checkout');
const email = require('../lib/email');
const { UserError } = require('../lib/db');
const { limit } = require('../lib/limits');
const { html, peso, fmtDateTime } = require('../views/html');
const { baseUrl } = require('./public');

// ---------- payment notice ----------
// PayMongo calls this the moment a buyer's payment succeeds. The raw body is needed to check the signature.
const webhook = express.Router();
webhook.post('/webhooks/paymongo', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
  if (!PM.verifyWebhook(req.body, req.get('Paymongo-Signature'))) return res.sendStatus(401);
  let body;
  try { body = JSON.parse(req.body.toString('utf8')); } catch { return res.sendStatus(400); }
  const session = PM.readNotice(body);
  if (session) {
    const order = O.orderByGateway(session.id, session.attributes?.reference_number);
    if (!order) console.error('PayMongo notice for an order we don’t know:', session.id);
    else {
      const before = O.getOrder(order.id).status;
      if (await pay.applySession(order.id, session) && before !== 'paid') email.ticketsReady(order.id, baseUrl(req));
    }
  }
  res.sendStatus(200);
});

// ---------- pages ----------
const router = express.Router();
const missing = (res) => res.notFound('Order not found', 'Check the link, or use “Find my tickets”.');

router.get('/pay/:token', limit('pay', 500, 10), async (req, res) => {
  O.expireOrders();
  const o = O.byToken(req.params.token);
  if (!o) return missing(res);
  if (o.status !== 'pending' || o.payment_method !== 'online' || !O.onlineOn()) return res.redirect('/order/' + o.token);
  if (PM.enabled()) {
    try { return res.redirect(await pay.paymentPage(o, baseUrl(req))); }
    catch (e) {                                       // keep the buyer on their order, with their seats still held
      if (!e.gateway) throw e;
      res.flash('error', e.message);
      return res.redirect('/order/' + o.token);
    }
  }
  res.page('Pay for order ' + o.ref, html`<h1>Pay ${peso(o.total)}</h1><p class="sub">Order ${o.ref}, ${o.event_name}. Pay before ${fmtDateTime(o.expires_at)}.</p>
    <div class="demo"><strong>Demo payment page</strong><p>This stands in for the GCash or e-wallet page. No real money moves. Once PayMongo is connected, buyers see its page here instead.</p>
      <form method="post" action="/pay/${o.token}"><button class="btn">Pretend to pay</button> <a class="btn ghost" href="/order/${o.token}">Not now</a></form></div>`, { narrow: true, personal: true });
});

router.post('/pay/:token', (req, res) => {
  const o = O.byToken(req.params.token);
  if (!o) return missing(res);
  if (PM.enabled() || !DEMO_OK) return res.sendStatus(404);              // the demo button exists on local test copies only
  if (o.payment_method !== 'online') throw new UserError('This order is not set to be paid online.');
  if (o.status !== 'paid') O.payDemo(o.id);
  email.ticketsReady(o.id, baseUrl(req));
  res.done('/order/' + o.token, 'ok', 'Payment received. Your tickets are ready.');
});

// PayMongo sends the buyer back here after paying. We ask PayMongo directly rather than trusting the redirect.
router.get('/pay/:token/return', limit('pay return', 500, 10), async (req, res) => {
  const o = O.byToken(req.params.token);
  if (!o) return missing(res);
  let paid = o.status === 'paid';
  if (!paid && PM.enabled() && o.gateway_id) {
    paid = await pay.checkNow(o).catch(() => false);
    if (paid) email.ticketsReady(o.id, baseUrl(req));
  }
  if (paid) res.flash('ok', 'Payment received. Your tickets are ready.');
  else res.flash('error', 'We have not received your payment confirmation yet. This page updates by itself when it arrives.');
  res.redirect('/order/' + o.token);
});

module.exports = { webhook, router };
