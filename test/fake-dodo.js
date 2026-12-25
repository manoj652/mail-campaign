// A stand-in for the Dodo Payments API. Its addresses, fields, statuses and error codes follow Dodo's published API
// description, so the app's own client code runs against it unchanged and no test needs an account or the network.
import { createHmac } from 'node:crypto';

export const SECRET = `whsec_${Buffer.from('a secret for tests, not a real one').toString('base64')}`;
const BASE = 'https://test.dodopayments.com';
const PLANS = ['starter', 'growth', 'pro', 'scale'];

export function fakeDodo({ inr = false } = {}) {
  const sessions = new Map(), payments = new Map(), products = new Map(), webhooks = [], answered = new Map(), requests = [], trouble = [];
  let count = 0;
  const id = (prefix) => `${prefix}_fake${String(++count).padStart(4, '0')}`;
  const map = (kind) => Object.fromEntries(PLANS.map((p) => [p, `pdt_${p}_${kind}`]));
  const config = { apiKey: 'dodo_test_fake.key', webhookSecret: SECRET, env: 'test', baseUrl: BASE, products: map('usd'), productsInr: inr ? map('inr') : {}, badProducts: [] };

  const reply = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const problem = (status, code, message) => reply(status, { code, message });
  const notFound = () => problem(404, 'NOT_FOUND', 'The requested resource was not found');

  const routes = [
    ['GET', /^\/me$/, () => reply(200, { business_id: 'bus_fake', business_name: 'Fake business', live_mode: false, credential: { type: 'api_key', scopes: [], allowed_cidrs: [], expires_at: null, name: 'test' } })],
    ['POST', /^\/checkouts$/, (_, body) => {
      const s = { id: id('cks'), created_at: new Date().toISOString(), expires_at: new Date(Date.now() + (body.session_expires_in_minutes || 1440) * 60_000).toISOString(), customer_email: body.customer?.email ?? null, customer_name: body.customer?.name ?? null, payment_id: null, payment_status: null, request: body, open: true };
      sessions.set(s.id, s);
      return reply(200, { session_id: s.id, checkout_url: `https://test.checkout.dodopayments.com/session/${s.id}` });
    }],
    ['GET', /^\/checkouts\/([^/]+)$/, ([, sid]) => (sessions.has(sid) ? reply(200, statusOf(sessions.get(sid))) : notFound())],
    ['POST', /^\/checkouts\/([^/]+)\/expire$/, ([, sid]) => {
      const s = sessions.get(sid);
      if (!s) return notFound();
      if (!s.open || s.payment_id) return problem(409, 'CHECKOUT_SESSION_NOT_OPEN', 'The checkout session has expired or already has a payment');
      s.open = false; s.expires_at = new Date().toISOString();
      return reply(200, statusOf(s));
    }],
    ['GET', /^\/payments\/([^/]+)$/, ([, pid]) => (payments.has(pid) ? reply(200, payments.get(pid)) : notFound())],
    ['GET', /^\/invoices\/payments\/([^/]+)$/, ([, pid]) => (payments.has(pid) ? new Response('%PDF-1.7 fake invoice', { status: 200, headers: { 'content-type': 'application/pdf' } }) : notFound())],
    ['GET', /^\/products$/, (_, __, q) => {
      const size = Number(q.get('page_size') || 10), from = Number(q.get('page_number') || 0) * size;
      return reply(200, { items: [...products.values()].slice(from, from + size).map(({ price, ...p }) => ({ ...p, price: price.price, currency: price.currency, price_detail: price })) }); // a list shows the bare amount
    }],
    ['GET', /^\/products\/([^/]+)$/, ([, pid]) => (products.has(pid) ? reply(200, products.get(pid)) : notFound())],
    ['POST', /^\/products$/, (_, body) => { const p = { product_id: id('pdt'), is_recurring: false, ...body }; products.set(p.product_id, p); return reply(200, p); }],
    ['GET', /^\/webhooks$/, () => reply(200, { data: webhooks, done: true, iterator: null, prev_iterator: null })],
    ['POST', /^\/webhooks$/, (_, body) => { const w = { id: id('ep'), disabled: false, metadata: {}, description: '', ...body }; webhooks.push(w); return reply(200, w); }],
    ['GET', /^\/webhooks\/([^/]+)\/secret$/, ([, wid]) => (webhooks.some((w) => w.id === wid) ? reply(200, { secret: SECRET }) : notFound())],
  ];
  const statusOf = ({ request, open, ...s }) => s;

  async function fetchImpl(url, init = {}) {
    const u = new URL(url), method = init.method || 'GET', body = init.body ? JSON.parse(init.body) : undefined, key = init.headers?.['idempotency-key'];
    if (u.origin !== BASE) throw new Error(`Unexpected request to ${url}`);
    requests.push({ method, path: u.pathname, body, key, authorization: init.headers?.authorization });
    const bad = trouble.shift();
    if (bad instanceof Error) throw bad;
    if (bad) return reply(bad.status, bad.body, bad.headers);
    if (init.headers?.authorization !== `Bearer ${config.apiKey}`) return problem(401, 'UNAUTHORIZED', 'You are not authorised to perform this action');
    if (key && answered.has(key)) return answered.get(key).clone();
    const [, re, fn] = routes.find(([m, r]) => m === method && r.test(u.pathname)) || [];
    if (!fn) return notFound();
    const res = fn(u.pathname.match(re), body, u.searchParams);
    if (key) answered.set(key, res.clone());
    return res;
  }

  // Money that arrived, or did not. `over` changes any field.
  function payment(over) {
    const p = {
      payment_id: id('pay'), business_id: 'bus_fake', brand_id: 'bus_fake', status: 'succeeded', created_at: new Date().toISOString(), updated_at: null,
      total_amount: 1500, currency: 'USD', tax: 0, settlement_amount: 1500, settlement_currency: 'USD', settlement_tax: 0, checkout_session_id: null,
      customer: { customer_id: 'cus_fake', email: 'buyer@example.com', name: 'Buyer', phone_number: null, metadata: {} }, billing: { country: 'US', city: null, state: null, street: null, zipcode: null },
      product_cart: null, metadata: {}, refunds: [], refund_status: null, disputes: [], digital_products_delivered: false, error_code: null, error_message: null, retry_attempt: 0,
      invoice_id: 'inv_fake', payment_method: 'card', payment_method_type: null, card_last_four: '4242', card_network: 'visa', card_issuing_country: 'US', card_type: 'credit', subscription_id: null, discounts: null, payment_link: null, ...over,
    };
    payments.set(p.payment_id, p);
    return p;
  }

  return {
    config, fetchImpl, requests, sessions, payments, products, webhooks, payment,
    // What the next requests meet, in order: an Error for a broken connection, or { status, body } for Dodo's own answer.
    breakNext: (...what) => trouble.push(...what),
    // The buyer finishes this checkout.
    pay(sessionId, over = {}) {
      const s = sessions.get(sessionId), p = payment({ checkout_session_id: s.id, product_cart: s.request.product_cart.map((i) => ({ addons: [], ...i })), metadata: s.request.metadata, ...over });
      s.payment_id = p.payment_id; s.payment_status = p.status;
      return p;
    },
    refund(p, { amount = null, currency = p.settlement_currency, status = 'succeeded' } = {}) {
      const r = { refund_id: id('ref'), payment_id: p.payment_id, business_id: 'bus_fake', status, created_at: new Date().toISOString(), is_partial: amount !== null, is_refunded_by_ethoca: false, amount: amount ?? p.settlement_amount, currency, reason: null };
      p.refunds.push(r);
      if (status === 'succeeded') p.refund_status = amount === null ? 'full' : 'partial';
      return r;
    },
    dispute(p, status = 'dispute_opened') {
      let d = p.disputes[0];
      if (!d) { d = { dispute_id: id('dsp'), payment_id: p.payment_id, business_id: 'bus_fake', amount: '15.00', currency: p.currency, dispute_stage: 'dispute', created_at: new Date().toISOString(), respond_by: '2030-01-10T00:00:00Z', is_resolved_by_rdr: false, remarks: null, fee: null }; p.disputes.push(d); }
      d.dispute_status = status;
      return { ...d };
    },
    // A signed webhook, ready to post: [body, headers].
    hook(type, data, { secret = SECRET, ts = Math.floor(Date.now() / 1000), msg = id('msg'), at = new Date().toISOString() } = {}) {
      const body = JSON.stringify({ business_id: 'bus_fake', type, timestamp: at, data: { payload_type: { payment: 'Payment', refund: 'Refund', dispute: 'Dispute' }[type.split('.')[0]], ...data } });
      const sig = createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${msg}.${ts}.${body}`).digest('base64');
      return [body, { 'content-type': 'application/json', 'webhook-id': msg, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}` }];
    },
  };
}
