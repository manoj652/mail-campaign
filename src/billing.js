// Checkout, payment confirmation, refunds and disputes.
// Razorpay takes rupee payments. Dodo Payments sells to buyers elsewhere as merchant of record, and in rupees too when
// Razorpay is not set up. A practice checkout stands in for both during development.
//
// A payment goes created -> processing -> paid, or ends as failed or expired (a late success still wins). Refunds and
// disputes are kept beside it. A workspace's plan is always worked out from its payments, so a confirmation may arrive
// twice, late or out of order: from the buyer's browser, from a webhook, or from our own check with the provider.
import { createHmac, randomUUID } from 'node:crypto';
import { PLANS, priceOf, payMethods } from './plans.js';
import { tx } from './db.js';
import { fail } from './errors.js';
import { log } from './log.js';
import { safeEqual } from './security.js';
import { createDodo, DodoError, openWebhook } from './dodo.js';
import { isCountry, countryName } from './countries.js';
import { money, nextInvoiceNo } from './invoice.js';

const MIN = 60_000, DAY = 1440 * MIN;
const OPEN_MINUTES = 120;                        // how long a Dodo checkout stays open
const CHECK_AFTER = [2, 5, 15, 60, 360, 1440];   // minutes between our own checks on an unpaid checkout
const QUICK = { tries: 1, timeoutMs: 6000 };     // while a person is waiting
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const fromSql = (s) => Date.parse(`${s.replace(' ', 'T')}Z`);
const day = (s) => new Date(typeof s === 'number' ? s : fromSql(s)).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });

// Dodo's payment statuses. The ones left out mean the buyer hasn't finished paying.
const OUTCOME = { succeeded: 'paid', failed: 'failed', cancelled: 'failed', processing: 'processing', requires_capture: 'processing', requires_merchant_action: 'processing', partially_captured: 'processing', partially_captured_and_capturable: 'processing' };
// Dodo's dispute statuses, then Razorpay's.
const DISPUTE = { dispute_opened: 'open', dispute_challenged: 'open', dispute_won: 'won', dispute_cancelled: 'won', dispute_lost: 'lost', dispute_accepted: 'lost', dispute_expired: 'lost',
  open: 'open', under_review: 'open', won: 'won', closed: 'won', lost: 'lost' };

// What a buyer may see about a declined payment. Dodo's own message is written for the merchant, and the fact that a card
// was reported lost, stolen or fraudulent has to stay hidden, so anything not listed gets the general text.
const DECLINED = { INSUFFICIENT_FUNDS: 'There was not enough money in the account.', EXPIRED_CARD: 'The card has expired.', CUSTOMER_CANCELLED: 'The payment was cancelled.', INVALID_UPI_ID: 'The UPI ID was not right.',
  INCORRECT_CVC: 'The security code was not right.', INVALID_CVC: 'The security code was not right.', INCORRECT_NUMBER: 'The card number was not right.', INVALID_CARD_NUMBER: 'The card number was not right.',
  AUTHENTICATION_FAILURE: "Your bank's security check was not completed.", AUTHENTICATION_REQUIRED: "Your bank's security check was not completed.", AUTHENTICATION_TIMEOUT: "Your bank's security check was not completed.",
  LIMIT_EXCEEDED: 'The payment was over a limit on the card or account.', CARD_VELOCITY_EXCEEDED: 'The payment was over a limit on the card or account.' };

function describe(p) {
  const plan = PLANS[p.plan].name;
  switch (p.status) {
    case 'paid':
      if (p.refund_state === 'full') return 'This payment was refunded.';
      if (p.dispute_state === 'open' || p.dispute_state === 'lost') return 'This payment was disputed with the bank.';
      return `Payment received. Your ${plan} plan is active until ${day(p.period_end)}.`;
    case 'processing': return 'Your bank is still processing the payment. The plan starts as soon as it is confirmed.';
    case 'review': return 'We received your payment, but our team has to check it first. We will email you.';
    case 'failed': return `${DECLINED[p.fail_code] || 'The payment did not go through.'} Nothing was charged. You can try again or pay another way.`;
    case 'expired': return 'That checkout ran out of time before it was paid. Nothing was charged.';
    default: return 'Waiting for the payment to be confirmed. This usually takes a few seconds.';
  }
}

export function createBilling({ db, config, fetchImpl = fetch, notices = { admins() {} }, now = Date.now, sleep }) {
  const rz = config.razorpay, dc = config.dodo;
  const products = { USD: dc.products || {}, INR: dc.productsInr || {} };
  const dodo = dc.apiKey ? createDodo(dc, { fetchImpl, sleep }) : null;
  const dodoSecrets = String(dc.webhookSecret || '').split(/[\s,]+/).filter(Boolean);
  const methods = payMethods(config);

  const payment = (id) => db.prepare('SELECT * FROM payments WHERE id=?').get(id);
  const event = (ws, type, detail) => db.prepare('INSERT INTO events (workspace_id, type, detail) VALUES (?,?,?)').run(ws, type, detail);
  // True the first time only. Keeps repeated webhooks and repeated alerts from doing anything twice.
  const firstTime = (kind, id, type) => db.prepare('INSERT OR IGNORE INTO webhook_events (provider, id, type) VALUES (?,?,?)').run(kind, String(id), type ?? null).changes > 0;

  // Saves everything fn does, or nothing. Alert emails wait until the change is safely saved.
  let alerts = [], saving = false;
  function commit(fn) {
    if (saving) return fn();
    saving = true; alerts = [];
    try {
      const r = tx(db, fn);
      for (const [subject, text] of alerts) notices.admins(subject, text);
      return r;
    } finally { saving = false; }
  }
  const alertAdmins = (subject, text) => { log.warn(subject, { detail: text.replace(/\s+/g, ' ') }); alerts.push([subject, `# ${subject}\n\n${text}`]); };

  // ---------- plans ----------

  // The plan follows from the payments: the newest one that is paid, not fully refunded and not in dispute.
  // Without one, the workspace is back on its trial allowance, counted from the day it signed up.
  function syncPlan(wsId, whyLost = null) {
    const w = db.prepare('SELECT * FROM workspaces WHERE id=?').get(wsId);
    const p = db.prepare(`SELECT * FROM payments WHERE workspace_id=? AND status='paid' AND refund_state IS NOT 'full' AND (dispute_state IS NULL OR dispute_state='won')
      ORDER BY paid_at DESC, id DESC LIMIT 1`).get(wsId);
    if ((p?.id ?? null) === w.plan_payment_id) {
      if (whyLost && w.plan_note) db.prepare('UPDATE workspaces SET plan_note=? WHERE id=?').run(whyLost, wsId); // "on hold" becomes "ended"
      return;
    }
    db.prepare('UPDATE workspaces SET plan=?, monthly_quota=?, period_start=?, period_end=?, plan_payment_id=?, plan_note=? WHERE id=?')
      .run(...(p ? [p.plan, PLANS[p.plan].emails, p.period_start, p.period_end, p.id] : ['trial', config.defaultMonthlyQuota, w.created_at, null, null]), whyLost, wsId);
  }

  // The one place a payment becomes "paid" and a plan starts. Runs inside commit().
  function settle(p, { paymentId, total, tax, currency, settledTotal, settledCurrency }) {
    const t = now(), invoice = nextInvoiceNo(db, p.currency === 'INR' && p.provider !== 'dodo' ? 'INV' : 'RCT', t);
    db.prepare(`UPDATE payments SET status='paid', provider_payment_id=?, invoice_no=?, paid_at=?, period_start=?, period_end=?, fail_code=NULL, next_check_at=?,
      charged_total=?, charged_tax=?, charged_currency=?, settled_total=?, settled_currency=? WHERE id=?`)
      .run(paymentId ?? null, invoice, sqlTime(t), sqlTime(t), sqlTime(t + PLANS[p.plan].days * DAY), p.provider === 'dodo' ? t + DAY : null,
        total ?? null, tax ?? null, currency ?? null, settledTotal ?? null, settledCurrency ?? null, p.id);
    event(p.workspace_id, 'payment', `${PLANS[p.plan].name} ${money(total ?? p.total, currency ?? p.currency)} ${invoice}`);
    syncPlan(p.workspace_id);
  }

  function applyRefund(p, { id, amount, currency, succeeded, partial, status, reason }) {
    db.prepare(`INSERT INTO refunds (id, payment_id, amount, currency, status, is_partial, reason) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, amount=COALESCE(excluded.amount, amount), is_partial=excluded.is_partial WHERE refunds.status!='succeeded'`)
      .run(id, p.id, amount ?? null, currency ?? null, succeeded ? 'succeeded' : String(status), partial ? 1 : 0, reason ?? null);
    const done = db.prepare("SELECT amount, currency, is_partial FROM refunds WHERE payment_id=? AND status='succeeded'").all(p.id);
    const sum = (cur) => done.filter((r) => r.currency === cur).reduce((a, r) => a + (r.amount || 0), 0);
    // Several partial refunds can add up to all of it, in the buyer's currency or in the one we are paid out in.
    const all = done.some((r) => !r.is_partial) || sum(p.charged_currency ?? p.currency) >= (p.charged_total ?? p.total) || (p.settled_total && sum(p.settled_currency) >= p.settled_total);
    setRefundState(p, all && done.length ? 'full' : done.length ? 'partial' : null);
  }
  function setRefundState(p, state) {
    const old = payment(p.id).refund_state;
    if (!state || state === old || old === 'full') return;
    db.prepare('UPDATE payments SET refund_state=? WHERE id=?').run(state, p.id);
    event(p.workspace_id, 'refund', `${PLANS[p.plan].name} ${p.invoice_no || ''}: ${state === 'full' ? 'refunded in full' : 'partly refunded'}`);
    if (state === 'full') syncPlan(p.workspace_id, `Your ${PLANS[p.plan].name} plan ended because its payment was refunded.`);
  }

  // A dispute puts the plan on hold until the bank decides. `at` is when the provider reported this state.
  function applyDispute(p, { id, amount, currency, status, reason, respondBy, at }) {
    const state = DISPUTE[status], when = sqlTime(at || now()), old = db.prepare('SELECT * FROM disputes WHERE id=?').get(id);
    if (!state || (old && old.updated_at > when)) return; // unknown, or an older report that arrived late
    db.prepare(`INSERT INTO disputes (id, payment_id, amount, currency, state, provider_status, reason, respond_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, provider_status=excluded.provider_status, respond_by=COALESCE(excluded.respond_by, respond_by), updated_at=excluded.updated_at`)
      .run(id, p.id, amount == null ? null : String(amount), currency ?? null, state, status, reason ?? null, respondBy ?? null, when, when);
    const states = db.prepare('SELECT state FROM disputes WHERE payment_id=?').all(p.id).map((d) => d.state);
    db.prepare('UPDATE payments SET dispute_state=? WHERE id=?').run(states.includes('lost') ? 'lost' : states.includes('open') ? 'open' : 'won', p.id);
    if (old?.state === state) return;
    const name = PLANS[p.plan].name, where = p.provider === 'dodo' ? 'Dodo' : 'Razorpay';
    event(p.workspace_id, 'dispute', `${name} ${p.invoice_no || ''}: ${state}`);
    syncPlan(p.workspace_id, { open: `Your ${name} plan is on hold because its payment is being disputed with the bank.`, lost: `Your ${name} plan ended because the bank returned its payment.`, won: null }[state]);
    if (state === 'open') alertAdmins('A payment is being disputed', `The bank of a customer has disputed payment ${p.provider_payment_id} (${name}, ${p.invoice_no}).\n\n${respondBy ? `**Answer by ${day(Date.parse(respondBy))}** in the ${where} dashboard, or the money goes back to them.` : `Answer it in the ${where} dashboard.`} The plan is on hold until the bank decides.\n\n[button: Open the account](${config.baseUrl}/app#admin/${p.workspace_id})`);
  }

  // ---------- checkout ----------

  const starting = new Set();
  async function checkout(ws, user, choice) {
    if (starting.has(ws.id)) throw fail(409, 'A checkout is already being opened. Give it a few seconds.'); // a double click
    starting.add(ws.id);
    try { return await openCheckout(ws, user, choice); } finally { starting.delete(ws.id); }
  }

  async function openCheckout(ws, user, { plan, method } = {}) {
    const country = ws.billing_country || 'IN', kind = country === 'IN' ? 'inr' : 'card';
    if (method && method !== kind) throw fail(400, `Your billing country is ${kind === 'inr' ? 'India, so prices are in rupees' : 'outside India, so prices are in dollars'}. If that is wrong, change it under Billing details.`);
    const provider = methods[kind], currency = kind === 'inr' ? 'INR' : 'USD';
    if (!provider) throw fail(503, kind === 'inr' ? 'Rupee payments are not set up yet.' : 'Card payments from outside India are not set up yet.');
    if (ws.status !== 'active') throw fail(403, 'Sending is blocked on your account, so you can\'t buy a plan. Contact support.');
    if (ws.review_status !== 'approved') throw fail(403, 'Your account has to be approved before you can buy a plan.');
    const price = priceOf(plan, currency), product = provider === 'dodo' ? products[currency][plan] : null;
    if (provider === 'dodo' && !product) throw fail(503, 'This plan can\'t be bought online yet. Contact us and we will set it up.');
    if (kind === 'inr' && provider !== 'dodo' && !ws.billing_state) throw fail(400, 'Add your billing state in Billing so the GST invoice is right.');

    if (provider === 'dodo') await closeOlderCheckouts(ws.id);
    const tax = provider === 'dodo' ? 0 : price.tax; // Dodo works out the buyer's tax and adds it on its page
    const key = provider === 'dodo' ? randomUUID() : null;
    const id = Number(db.prepare(`INSERT INTO payments (workspace_id, provider, plan, currency, amount, tax, total, buyer_name, buyer_gstin, buyer_state, buyer_country, provider_product, idempotency_key)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ws.id, provider, plan, currency, price.amount, tax, price.amount + tax, ws.billing_name || ws.name,
      kind === 'inr' ? ws.billing_gstin : null, kind === 'inr' ? ws.billing_state : null, country, product, key).lastInsertRowid);
    const start = (session, checkAt) => db.prepare('UPDATE payments SET provider_order_id=?, next_check_at=? WHERE id=?').run(session, checkAt ?? null, id);
    const stop = (e, what) => { log.error(what, { err: e, payment: id, plan }); db.prepare("UPDATE payments SET status='failed', fail_code=? WHERE id=?").run(typeof e.code === 'string' ? e.code : null, id); };

    if (provider === 'razorpay') {
      try {
        const res = await fetchImpl('https://api.razorpay.com/v1/orders', {
          method: 'POST', signal: AbortSignal.timeout(10_000),
          headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${rz.keyId}:${rz.keySecret}`).toString('base64')}` },
          body: JSON.stringify({ amount: price.total, currency: 'INR', receipt: `pay_${id}`, notes: { payment_ref: String(id), workspace: String(ws.id), plan } }),
        });
        const order = await res.json().catch(() => ({}));
        if (!res.ok || !order.id) throw new Error(`Razorpay answered ${res.status}: ${order.error?.description || ''}`);
        start(order.id);
        return { provider, paymentRef: id, keyId: rz.keyId, orderId: order.id, amount: price.total, currency: 'INR', name: config.appName, description: `${config.appName} ${PLANS[plan].name} plan, 30 days`, email: user.email };
      } catch (e) { stop(e, 'Razorpay order failed'); throw fail(502, 'Razorpay could not start the payment. Nothing was charged. Try again in a minute.'); }
    }

    if (provider === 'dodo') {
      try {
        const s = await dodo.createCheckout({
          product_cart: [{ product_id: product, quantity: 1 }],
          customer: { email: user.email, name: ws.billing_name || ws.name },
          ...(isCountry(country) ? { billing_address: { country } } : {}),
          return_url: `${config.baseUrl}/billing/return?ref=${id}`, // Dodo adds the payment id, status and email to this address
          cancel_url: `${config.baseUrl}/app#billing`,
          session_expires_in_minutes: OPEN_MINUTES,
          feature_flags: { redirect_immediately: true },
          metadata: { payment_ref: String(id), workspace: String(ws.id), plan }, // a label for the dashboard; never proof of anything
        }, key);
        if (!s.session_id || !s.checkout_url) throw new DodoError('Dodo sent no checkout address', { code: 'BAD_RESPONSE' });
        start(s.session_id, now() + CHECK_AFTER[0] * MIN);
        return { provider, paymentRef: id, checkoutUrl: s.checkout_url };
      } catch (e) {
        stop(e, 'Dodo checkout failed');
        if (e.code === 'UNSUPPORTED_COUNTRY') throw fail(400, `Our payment partner can't take payments from ${isCountry(country) ? countryName(country) : 'your country'} yet.`);
        if (e.code === 'MERCHANT_NOT_LIVE') throw fail(503, 'Card payments are not open yet. Try again later.');
        throw fail(502, 'The checkout could not start. Nothing was charged. Try again in a minute.');
      }
    }

    start(`mock_${id}`);
    return { provider: 'mock', paymentRef: id, checkoutUrl: `/billing/mock/${id}` };
  }

  // One open checkout at a time, so that two browser tabs can't both be paid.
  async function closeOlderCheckouts(wsId) {
    const open = db.prepare(`SELECT * FROM payments WHERE workspace_id=? AND provider='dodo' AND status IN ('created','processing','failed') AND provider_order_id IS NOT NULL AND created_at>?
      ORDER BY id DESC LIMIT 3`).all(wsId, sqlTime(now() - OPEN_MINUTES * MIN));
    await Promise.all(open.map(async (p) => {
      try {
        if (p.status !== 'processing') {
          await dodo.expireCheckout(p.provider_order_id, QUICK);
          db.prepare("UPDATE payments SET status='expired' WHERE id=? AND status='created'").run(p.id);
          return;
        }
      } catch (e) { if (e.code !== 'CHECKOUT_SESSION_NOT_OPEN') return void log.warn('Could not close an older checkout', { err: e, payment: p.id }); }
      // It was paid already, or is being paid right now.
      await reconcile(p, QUICK).catch((e) => log.warn('Could not ask Dodo about a payment', { err: e, payment: p.id }));
    }));
    for (const { id, plan, created_at } of open) {
      const { status } = payment(id);
      if (status === 'paid') throw fail(409, `Your earlier payment went through and your ${PLANS[plan].name} plan is active. There is nothing more to pay.`);
      if (status === 'processing' && now() - fromSql(created_at) < 30 * MIN) throw fail(409, 'Your last payment is still being processed by the bank. Wait a few minutes before you pay again.');
    }
  }

  // ---------- Dodo Payments ----------

  // Finds the checkout a Dodo payment belongs to, by the session our server created.
  function findDodo(d) {
    const by = (col, v) => (v ? db.prepare(`SELECT * FROM payments WHERE provider='dodo' AND ${col}=?`).get(v) : null);
    const p = by('provider_payment_id', d.payment_id) || by('provider_order_id', d.checkout_session_id);
    if (p) return p;
    // For a checkout whose session id we never got to save. Every Dodo product also has a public payment link on which
    // anyone can write metadata, so the label only counts if the cart holds exactly what that checkout was for.
    const ref = Number(d.metadata?.payment_ref), cart = d.product_cart || [];
    const lost = Number.isInteger(ref) && db.prepare("SELECT * FROM payments WHERE provider='dodo' AND id=? AND provider_order_id IS NULL").get(ref);
    return lost && cart.length === 1 && cart[0].quantity === 1 && lost.provider_product && cart[0].product_id === lost.provider_product ? lost : null;
  }

  // Applies what Dodo says about a payment: a webhook's data, or the answer to GET /payments/{id}. Safe to repeat.
  // The amount is not compared: buyers can pay in their own currency, and Dodo adds tax and takes off any discount.
  // What counts is that the money came through our session and bought the product we asked for.
  function applyDodoPayment(d, known) {
    return commit(() => {
      const p = known ? payment(known.id) : findDodo(d), to = OUTCOME[d.status];
      if (!p) return strayPayment(d);
      let result = { ignored: d.status || 'no status' };
      if (p.status === 'paid' && to === 'paid' && p.provider_payment_id !== d.payment_id) {
        if (firstTime('alert', d.payment_id, 'charged twice')) alertAdmins('A customer may have been charged twice', `Dodo payment ${d.payment_id} arrived for a checkout that payment ${p.provider_payment_id} had already paid (${p.invoice_no}). Check both in the Dodo dashboard and refund one.\n\n[button: Open the account](${config.baseUrl}/app#admin/${p.workspace_id})`);
        return { ignored: 'already paid by another payment' };
      }
      if (p.status === 'paid' || p.status === 'review') result = { already: true };
      else if (to === 'paid') {
        const product = p.provider_product || products[p.currency][p.plan], cart = d.product_cart;
        if (!cart?.length || cart.some((i) => i.product_id === product)) {
          settle(p, { paymentId: d.payment_id, total: d.total_amount, tax: d.tax ?? 0, currency: d.currency, settledTotal: d.settlement_amount, settledCurrency: d.settlement_currency });
          result = { paid: true };
        } else {
          db.prepare("UPDATE payments SET status='review', provider_payment_id=?, next_check_at=NULL WHERE id=?").run(d.payment_id, p.id);
          alertAdmins('A payment needs a look', `Dodo payment ${d.payment_id} was for a different product than the ${PLANS[p.plan].name} plan the customer chose, so no plan was started. Refund it in the Dodo dashboard, or fix DODO_PRODUCTS.\n\n[button: Open the account](${config.baseUrl}/app#admin/${p.workspace_id})`);
          result = { review: true };
        }
      } else if (to) {
        db.prepare('UPDATE payments SET status=?, provider_payment_id=?, fail_code=? WHERE id=?').run(to, d.payment_id, to === 'failed' ? d.error_code || null : null, p.id);
        result = { [to]: true };
      }
      const saved = payment(p.id);
      if (saved.status === 'paid') {
        for (const r of d.refunds || []) applyDodoRefund(saved, r);
        if (d.refund_status === 'full') setRefundState(saved, 'full');
        for (const x of d.disputes || []) applyDodoDispute(saved, x, now());
      }
      return result;
    });
  }
  const applyDodoRefund = (p, r) => applyRefund(p, { id: r.refund_id, amount: r.amount, currency: r.currency, succeeded: r.status === 'succeeded', status: r.status, partial: r.is_partial && !r.is_refunded_by_ethoca, reason: r.reason });
  const applyDodoDispute = (p, x, at) => applyDispute(p, { id: x.dispute_id, amount: x.amount, currency: x.currency, status: x.dispute_status, reason: x.reason, respondBy: x.respond_by, at });

  // Someone bought one of our products without our checkout, for example on a Dodo payment link. We can't tell which
  // account it is for, and what the link claims proves nothing, so a person has to look.
  function strayPayment(d) {
    const ours = [...Object.values(products.USD), ...Object.values(products.INR)];
    if (d.status === 'succeeded' && (d.metadata?.payment_ref || (d.product_cart || []).some((i) => ours.includes(i.product_id))) && firstTime('alert', d.payment_id, 'not from our checkout')) {
      alertAdmins('A payment came in outside our checkout', `Dodo payment ${d.payment_id} was not started from this app, so no plan was given. It may have been made on a Dodo payment link. Refund it in the Dodo dashboard, or ask the buyer which account it was for.`);
    }
    return { ignored: 'not from our checkout' };
  }

  // Asks Dodo how a payment stands and applies the answer. Covers webhooks that never arrived.
  async function reconcile(p, opts) {
    if (p.provider !== 'dodo' || !dodo || !(p.provider_order_id || p.provider_payment_id)) return p;
    let ref = p.status === 'paid' || !p.provider_order_id ? p.provider_payment_id : null, over = false;
    if (!ref) { const s = await dodo.getCheckout(p.provider_order_id, opts); ref = s.payment_id; over = Date.parse(s.expires_at) < now(); }
    if (ref) applyDodoPayment(await dodo.getPayment(ref, opts), p);
    if (over) db.prepare("UPDATE payments SET status='expired' WHERE id=? AND status='created'").run(p.id);
    return payment(p.id);
  }

  // Runs every minute. Looks again at checkouts that are not settled, and once a day at every plan that is running.
  async function checkDue(limit = 10) {
    if (!dodo) return 0;
    const due = db.prepare('SELECT * FROM payments WHERE next_check_at<=? ORDER BY next_check_at LIMIT ?').all(now(), limit);
    const again = (id, at) => db.prepare('UPDATE payments SET next_check_at=?, checks=checks+1 WHERE id=?').run(at, id);
    for (const p of due) {
      try {
        const q = await reconcile(p), wait = CHECK_AFTER[p.checks + 1] * MIN || (q.status === 'processing' && now() - fromSql(p.created_at) < 14 * DAY ? DAY : 0);
        if (q.status === 'paid') again(p.id, now() + DAY < fromSql(q.period_end) && q.refund_state !== 'full' ? now() + DAY : null);
        else again(p.id, q.status !== 'review' && wait ? now() + wait : null);
      } catch (e) {
        log[e.httpStatus === 404 ? 'warn' : 'error']('Could not check a payment with Dodo', { err: e, payment: p.id });
        // 404 means this key can't see it, for example a test payment after going live: asking again won't help.
        db.prepare('UPDATE payments SET next_check_at=? WHERE id=?').run(e.httpStatus === 404 ? null : now() + 15 * MIN, p.id);
        if (e.httpStatus === 401 || e.httpStatus === 403) break; // the key is refused, so every other check would be too
      }
    }
    return due.length;
  }

  // For the page a buyer lands on after paying: how the payment stands, asking Dodo at most every few seconds.
  const asked = new Map();
  async function refresh(wsId, id) {
    let p = db.prepare('SELECT * FROM payments WHERE id=? AND workspace_id=?').get(id, wsId);
    if (!p) throw fail(404, 'Payment not found.');
    if (['created', 'processing', 'failed'].includes(p.status) && now() - (asked.get(id) || 0) > 4000) {
      if (asked.size > 1000) asked.clear();
      asked.set(id, now());
      try { p = await reconcile(p, QUICK); } catch (e) { log.warn('Could not ask Dodo about a payment', { err: e, payment: id }); }
    }
    return { id: p.id, plan: p.plan, status: p.status, message: describe(p) };
  }

  async function invoicePdf(p) {
    if (p.provider !== 'dodo' || !dodo) throw fail(404, 'Invoice not found.');
    try { return await dodo.invoicePdf(p.provider_payment_id); } catch (e) {
      log.warn('Dodo invoice failed', { err: e, payment: p.id });
      throw e.httpStatus === 429 ? fail(429, 'Too many downloads. Try again in a minute.') : fail(502, 'Dodo could not send the invoice. Try again in a minute, or use the link in the receipt Dodo emailed you.');
    }
  }

  async function dodoWebhook(rawBody, headers) {
    if (!dodoSecrets.length) return { status: 404, body: { error: 'not configured' } };
    const w = openWebhook(rawBody, headers, dodoSecrets, now());
    if (w.error) { log.warn('Dodo webhook refused', { reason: w.error }); return { status: w.error === 'bad json' ? 400 : 403, body: { error: w.error } }; }
    if (db.prepare("SELECT 1 FROM webhook_events WHERE provider='dodo' AND id=?").get(w.id)) return { status: 200, body: { already: true } };
    const type = String(w.event?.type), [kind, what] = type.split('.'), d = w.event?.data || {};
    // Refunds and disputes: read the whole payment, which carries all of them. That also covers one that arrives before
    // its payment. If Dodo can't be asked, the signed event itself is enough for a payment we know; otherwise the error
    // makes Dodo send the event again later.
    let full = null;
    if ((kind === 'refund' || kind === 'dispute') && dodo && d.payment_id) {
      try { full = await dodo.getPayment(d.payment_id, { tries: 2, timeoutMs: 8000 }); } catch (e) { if (!findDodo(d) && ![400, 404, 422].includes(e.httpStatus)) throw e; log.warn('Could not read a payment from Dodo', { err: e }); }
    }
    const result = commit(() => {
      if (!firstTime('dodo', w.id, type)) return { already: true };
      if (kind === 'payment') return applyDodoPayment({ ...d, status: d.status || what });
      if (full) applyDodoPayment(full);
      const p = (kind === 'refund' || kind === 'dispute') && findDodo({ payment_id: d.payment_id });
      if (!p) return { ignored: type };
      if (kind === 'refund') applyDodoRefund(p, d);
      else if (!full?.disputes?.some((x) => x.dispute_id === d.dispute_id)) applyDodoDispute(p, d, Date.parse(w.event.timestamp) || now());
      return { applied: type };
    });
    db.prepare("UPDATE webhook_events SET result=? WHERE provider='dodo' AND id=?").run(JSON.stringify(result), w.id);
    log.info('Dodo webhook', { type, ...result });
    return { status: 200, body: result };
  }

  // ---------- Razorpay and the practice checkout ----------

  function markPaid(id, { providerPaymentId, total, currency } = {}) {
    return commit(() => {
      const p = payment(id);
      if (!p) return { ignored: 'unknown payment' };
      if (p.status === 'paid') return { already: true };
      if (total !== undefined && Number(total) !== p.total) return { ignored: `amount ${total} does not match ${p.total}` };
      if (currency && String(currency).toUpperCase() !== p.currency) return { ignored: 'currency mismatch' };
      settle(p, { paymentId: providerPaymentId, total: p.total, tax: p.tax, currency: p.currency });
      return { paid: true };
    });
  }

  // Razorpay Checkout's success handler: signature = HMAC-SHA256(order_id|payment_id, key secret).
  function verifyRazorpayCheckout(ws, { razorpay_order_id, razorpay_payment_id, razorpay_signature }) {
    const p = db.prepare("SELECT * FROM payments WHERE provider='razorpay' AND provider_order_id=? AND workspace_id=?").get(String(razorpay_order_id || ''), ws.id);
    if (!p || !rz.keySecret) throw fail(404, 'Payment not found.');
    if (!safeEqual(createHmac('sha256', rz.keySecret).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex'), razorpay_signature)) throw fail(400, 'The payment could not be verified.');
    // The order was created on our server with a fixed amount, and the signature ties this payment to it.
    return markPaid(p.id, { providerPaymentId: razorpay_payment_id });
  }

  // Razorpay webhook: X-Razorpay-Signature is hex HMAC-SHA256 of the raw body with the webhook secret.
  function razorpayWebhook(rawBody, headers) {
    if (!rz.webhookSecret) return { status: 404, body: { error: 'not configured' } };
    if (!safeEqual(createHmac('sha256', rz.webhookSecret).update(rawBody).digest('hex'), headers['x-razorpay-signature'])) return { status: 403, body: { error: 'bad signature' } };
    let ev; try { ev = JSON.parse(rawBody); } catch { return { status: 400, body: { error: 'bad json' } }; }
    const part = (k) => ev?.payload?.[k]?.entity, pay = part('payment'), refund = part('refund'), dispute = part('dispute');
    const find = () => db.prepare("SELECT * FROM payments WHERE provider='razorpay' AND (provider_payment_id=? OR provider_order_id=?)").get(pay?.id ?? dispute?.payment_id ?? '', pay?.order_id ?? '');
    const body = commit(() => {
      const id = headers['x-razorpay-event-id'];
      if (id && !firstTime('razorpay', id, ev.event)) return { already: true };
      const p = find();
      if (!p) return { ignored: 'unknown order' };
      if (ev.event === 'payment.captured' || ev.event === 'order.paid') return markPaid(p.id, { providerPaymentId: pay.id, total: pay.amount, currency: pay.currency });
      if (ev.event === 'refund.processed' && refund) { applyRefund(p, { id: refund.id, amount: refund.amount, currency: refund.currency, succeeded: true, partial: pay?.refund_status !== 'full' }); return { applied: ev.event }; }
      if (/^payment\.dispute\./.test(ev.event) && dispute) { applyDispute(p, { id: dispute.id, amount: dispute.amount, currency: dispute.currency, status: dispute.status, reason: dispute.reason_code, respondBy: dispute.respond_by ? new Date(dispute.respond_by * 1000).toISOString() : null, at: ev.created_at * 1000 }); return { applied: ev.event }; }
      return { ignored: ev.event };
    });
    return { status: 200, body };
  }

  return { methods, checkout, markPaid, refresh, reconcile, checkDue, invoicePdf, dodoWebhook, verifyRazorpayCheckout, razorpayWebhook, testMode: Boolean(dodo && dc.env === 'test') };
}
