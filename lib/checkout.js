// Ties our orders to PayMongo: opening the payment page, applying payments, and sending money back.
const O = require('./orders');
const PM = require('./paymongo');
const { log, SYSTEM } = require('./audit');
const { UserError } = require('./db');

// Tapping "Pay" twice must lead to one payment page, not two.
const opening = new Map();
function paymentPage(order, baseUrl) {
  if (order.gateway_url && order.gateway_open) return Promise.resolve(order.gateway_url);
  if (!opening.has(order.id)) {
    opening.set(order.id, PM.createCheckout(order, baseUrl)
      .then((s) => { O.setGateway(order.id, s.id, s.attributes.checkout_url); return s.attributes.checkout_url; })
      .finally(() => opening.delete(order.id)));
  }
  return opening.get(order.id);
}

// Applies a PayMongo checkout session to our order. Safe to call as often as needed. True if the order is paid.
async function applySession(orderId, session) {
  const pay = PM.paidPayment(session);
  if (!pay) return false;
  const r = O.settlePayment(orderId, { paymentId: pay.id, amount: pay.attributes.amount, fee: pay.attributes.fee || 0 });
  if (r.refund) {
    const o = O.getOrder(orderId);
    try {
      await PM.refund(pay.id, pay.attributes.amount);
      O.extraRefund(pay.id, 'sent');
      log(SYSTEM, 'refund', `Sent ${O.pesos(pay.attributes.amount)} back to the buyer of ${o.ref} (${r.why})`, { eventId: o.event_id, entity: 'order', id: o.id });
    } catch (e) {
      console.error('Automatic refund failed for', o.ref, e.detail || e.message);
      O.extraRefund(pay.id, 'check');
      O.flagOrder(orderId, `Send ${O.pesos(pay.attributes.amount)} back to ${o.buyer_name} in PayMongo (payment ${pay.id}, ${r.why})`);
    }
  }
  return r.ok;
}
const checkNow = async (order) => applySession(order.id, await PM.getCheckout(order.gateway_id));

// Before an unpaid order is cancelled or paid another way: make sure it wasn't just paid online, then shut the payment page.
// Returns true if it turned out to be paid.
async function closePaymentPage(order) {
  if (!order.gateway_open || !PM.enabled()) return false;
  if (await checkNow(order)) return true;
  try { await PM.expireCheckout(order.gateway_id); }
  catch (e) { throw e.refused ? new UserError('The buyer seems to be paying online right now. Wait a minute, then try again.') : e; }
  O.closeGateway(order.id);
  return false;
}

// Runs every minute: orders whose time ran out are checked with PayMongo one last time before their seats are released.
let busy = false;
async function tidyUp() {
  if (busy) return;                    // the previous round is still waiting for PayMongo
  busy = true;
  try {
    if (PM.enabled()) for (const { id } of O.staleGatewayOrders()) {
      const o = O.getOrder(id);
      try { await closePaymentPage(o); }
      catch (e) {
        // PayMongo refuses to close a page while a payment is going through, so look again next minute, for up to three days.
        if (Date.now() - Date.parse(o.created_at) > 3 * 86400e3) O.closeGateway(id);
        else console.error('Will check order', o.ref, 'again:', e.detail || e.message);
      }
    }
    O.expireOrders();
  } finally { busy = false; }
}

// Refund through PayMongo, after the tickets have already been cancelled.
async function sendRefund(order) {
  try { await PM.refund(order.payment_ref, order.total); O.refundSent(order.id); return 'sent'; }
  catch (e) {
    if (e.refused) { O.undoRefund(order.id, e.detail); return 'refused'; }
    O.refundUnsure(order.id); return 'unsure';
  }
}

module.exports = { paymentPage, applySession, checkNow, closePaymentPage, tidyUp, sendRefund };
