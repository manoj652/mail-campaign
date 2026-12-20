// Checkout and payment confirmation. Razorpay takes rupee payments (UPI, cards, netbanking);
// Dodo Payments sells to foreign customers as merchant of record. A mock checkout stands in for both in development.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { PLANS, priceOf } from './plans.js';
import { tx } from './db.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

// Indian financial year runs April to March: INV/2026-27/0001.
function nextInvoiceNo(db, prefix) {
  const d = new Date(), y = d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  const fy = `${y}-${String(y + 1).slice(2)}`;
  const n = db.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_no LIKE ?').get(`${prefix}/${fy}/%`).n + 1;
  return `${prefix}/${fy}/${String(n).padStart(4, '0')}`;
}

export function createBilling({ db, config, fetchImpl = fetch }) {
  const rz = config.razorpay, dodo = config.dodo;
  const methods = {
    inr: rz.keyId && rz.keySecret ? 'razorpay' : config.paymentsMock ? 'mock' : null,
    card: dodo.apiKey ? 'dodo' : config.paymentsMock ? 'mock' : null,
  };

  async function checkout(ws, user, { plan, method }) {
    const provider = methods[method];
    if (!provider) throw err(503, method === 'inr' ? 'Rupee payments are not set up yet.' : 'Card payments from outside India are not set up yet.');
    if (ws.review_status !== 'approved') throw err(403, 'Your account has to be approved before you can buy a plan.');
    const currency = method === 'inr' ? 'INR' : 'USD';
    const price = priceOf(plan, currency);
    if (method === 'inr' && !ws.billing_state) throw err(400, 'Add your billing state in Billing so the GST invoice is right.');
    const r = db.prepare(`INSERT INTO payments (workspace_id, provider, plan, currency, amount, tax, total, buyer_name, buyer_gstin, buyer_state, buyer_country)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(ws.id, provider, plan, currency, price.amount, price.tax, price.total, ws.billing_name || ws.name, ws.billing_gstin, ws.billing_state, method === 'inr' ? 'IN' : ws.billing_country);
    const id = Number(r.lastInsertRowid);
    const name = `${config.appName} ${PLANS[plan].name} plan, 30 days`;

    if (provider === 'razorpay') {
      const res = await fetchImpl('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${rz.keyId}:${rz.keySecret}`).toString('base64')}` },
        body: JSON.stringify({ amount: price.total, currency: 'INR', receipt: `pay_${id}`, notes: { payment_ref: String(id), workspace: String(ws.id), plan } }),
      });
      const order = await res.json().catch(() => ({}));
      if (!res.ok || !order.id) { db.prepare("UPDATE payments SET status='failed' WHERE id=?").run(id); throw err(502, 'Razorpay could not start the payment. Try again.'); }
      db.prepare('UPDATE payments SET provider_order_id=? WHERE id=?').run(order.id, id);
      return { provider, paymentRef: id, keyId: rz.keyId, orderId: order.id, amount: price.total, currency: 'INR', name: config.appName, description: name, email: user.email };
    }
    if (provider === 'dodo') {
      const product = dodo.products[plan];
      if (!product) throw err(503, 'This plan is not set up for card payments yet.');
      const res = await fetchImpl(`${dodo.baseUrl}/checkouts`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${dodo.apiKey}` },
        body: JSON.stringify({ product_cart: [{ product_id: product, quantity: 1 }], customer: { email: user.email, name: ws.billing_name || ws.name },
          return_url: `${config.baseUrl}/app#billing?paid=${id}`, metadata: { payment_ref: String(id), workspace: String(ws.id), plan } }),
      });
      const s = await res.json().catch(() => ({}));
      if (!res.ok || !s.checkout_url) { db.prepare("UPDATE payments SET status='failed' WHERE id=?").run(id); throw err(502, 'The card checkout could not start. Try again.'); }
      db.prepare('UPDATE payments SET provider_order_id=? WHERE id=?').run(s.session_id, id);
      return { provider, paymentRef: id, checkoutUrl: s.checkout_url };
    }
    db.prepare('UPDATE payments SET provider_order_id=? WHERE id=?').run(`mock_${id}`, id);
    return { provider: 'mock', paymentRef: id, checkoutUrl: `/billing/mock/${id}` };
  }

  // The one place a payment becomes "paid" and a plan starts. Safe to call twice (browser return plus webhook).
  function markPaid(paymentId, { providerPaymentId, total, currency }) {
    return tx(db, () => {
      const p = db.prepare('SELECT * FROM payments WHERE id=?').get(paymentId);
      if (!p) return { ignored: 'unknown payment' };
      if (p.status === 'paid') return { already: true, payment: p };
      if (total !== undefined && Number(total) !== p.total) return { ignored: `amount ${total} does not match ${p.total}` };
      if (currency && String(currency).toUpperCase() !== p.currency) return { ignored: 'currency mismatch' };
      const invoice = nextInvoiceNo(db, p.currency === 'INR' ? 'INV' : 'RCT');
      db.prepare("UPDATE payments SET status='paid', provider_payment_id=?, invoice_no=?, paid_at=datetime('now') WHERE id=?").run(providerPaymentId || null, invoice, p.id);
      const plan = PLANS[p.plan];
      db.prepare(`UPDATE workspaces SET plan=?, monthly_quota=?, period_start=datetime('now'), period_end=datetime('now', '+${plan.days} days') WHERE id=?`).run(plan.id, plan.emails, p.workspace_id);
      db.prepare('INSERT INTO events (workspace_id, type, detail) VALUES (?,?,?)').run(p.workspace_id, 'payment', `${plan.name} ${p.currency} ${p.total / 100} ${invoice}`);
      return { paid: true, payment: { ...p, status: 'paid', invoice_no: invoice } };
    });
  }

  // Razorpay Checkout's success handler: signature = HMAC-SHA256(order_id|payment_id, key secret).
  function verifyRazorpayCheckout(ws, { razorpay_order_id, razorpay_payment_id, razorpay_signature }) {
    const p = db.prepare("SELECT * FROM payments WHERE provider='razorpay' AND provider_order_id=? AND workspace_id=?").get(String(razorpay_order_id || ''), ws.id);
    if (!p) throw err(404, 'Payment not found.');
    const want = createHmac('sha256', rz.keySecret).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
    if (!safeEq(want, razorpay_signature)) throw err(400, 'The payment could not be verified.');
    // The order was created on our server with a fixed amount, and the signature ties this payment to it.
    return markPaid(p.id, { providerPaymentId: razorpay_payment_id });
  }

  // Razorpay webhook: X-Razorpay-Signature is hex HMAC-SHA256 of the raw body with the webhook secret.
  function razorpayWebhook(rawBody, signature) {
    if (!rz.webhookSecret) return { status: 404, body: { error: 'not configured' } };
    const want = createHmac('sha256', rz.webhookSecret).update(rawBody).digest('hex');
    if (!safeEq(want, signature)) return { status: 403, body: { error: 'bad signature' } };
    let ev; try { ev = JSON.parse(rawBody); } catch { return { status: 400, body: { error: 'bad json' } }; }
    const pay = ev.payload?.payment?.entity;
    if (!['payment.captured', 'order.paid'].includes(ev.event) || !pay?.order_id) return { status: 200, body: { ignored: ev.event } };
    const p = db.prepare("SELECT id FROM payments WHERE provider='razorpay' AND provider_order_id=?").get(pay.order_id);
    if (!p) return { status: 200, body: { ignored: 'unknown order' } };
    return { status: 200, body: markPaid(p.id, { providerPaymentId: pay.id, total: pay.amount, currency: pay.currency }) };
  }

  // Dodo webhooks follow the Standard Webhooks spec: HMAC-SHA256 over "id.timestamp.body", key = base64 secret after "whsec_".
  function dodoWebhook(rawBody, headers, now = Date.now()) {
    if (!dodo.webhookSecret) return { status: 404, body: { error: 'not configured' } };
    const id = headers['webhook-id'], ts = headers['webhook-timestamp'], sigs = String(headers['webhook-signature'] || '');
    if (!id || !ts || Math.abs(now / 1000 - Number(ts)) > 300) return { status: 403, body: { error: 'stale or missing headers' } };
    const key = Buffer.from(dodo.webhookSecret.replace(/^whsec_/, ''), 'base64');
    const want = createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest('base64');
    if (!sigs.split(' ').some((s) => safeEq(s.split(',')[1], want))) return { status: 403, body: { error: 'bad signature' } };
    let ev; try { ev = JSON.parse(rawBody); } catch { return { status: 400, body: { error: 'bad json' } }; }
    if (ev.type !== 'payment.succeeded') return { status: 200, body: { ignored: ev.type } };
    const d = ev.data || {};
    const ref = Number(d.metadata?.payment_ref);
    const p = ref && db.prepare("SELECT id FROM payments WHERE provider='dodo' AND id=?").get(ref);
    if (!p) return { status: 200, body: { ignored: 'unknown payment' } };
    // Dodo may add local tax on top of our price, so only the currency is checked here, not the total.
    return { status: 200, body: markPaid(p.id, { providerPaymentId: d.payment_id, currency: d.currency }) };
  }

  return { methods, checkout, markPaid, verifyRazorpayCheckout, razorpayWebhook, dodoWebhook };
}

// GST split: same state as the seller -> CGST + SGST; otherwise IGST.
export function gstLines(payment, sellerState) {
  if (payment.currency !== 'INR' || !payment.tax) return [];
  if (payment.buyer_state && payment.buyer_state === sellerState) {
    const half = Math.round(payment.tax / 2);
    return [['CGST 9%', half], ['SGST 9%', payment.tax - half]];
  }
  return [['IGST 18%', payment.tax]];
}

export const INDIAN_STATES = { AN: 'Andaman and Nicobar', AP: 'Andhra Pradesh', AR: 'Arunachal Pradesh', AS: 'Assam', BR: 'Bihar', CH: 'Chandigarh', CG: 'Chhattisgarh', DN: 'Dadra and Nagar Haveli and Daman and Diu', DL: 'Delhi', GA: 'Goa', GJ: 'Gujarat', HR: 'Haryana', HP: 'Himachal Pradesh', JK: 'Jammu and Kashmir', JH: 'Jharkhand', KA: 'Karnataka', KL: 'Kerala', LA: 'Ladakh', LD: 'Lakshadweep', MP: 'Madhya Pradesh', MH: 'Maharashtra', MN: 'Manipur', ML: 'Meghalaya', MZ: 'Mizoram', NL: 'Nagaland', OD: 'Odisha', PY: 'Puducherry', PB: 'Punjab', RJ: 'Rajasthan', SK: 'Sikkim', TN: 'Tamil Nadu', TS: 'Telangana', TR: 'Tripura', UP: 'Uttar Pradesh', UK: 'Uttarakhand', WB: 'West Bengal' };
