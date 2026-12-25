// A small client for the Dodo Payments API: only the calls this app makes. Docs: https://docs.dodopayments.com
import { createHmac } from 'node:crypto';
import { safeEqual } from './security.js';

// What Dodo answered, for our logs. Its messages are written for the merchant, so never show them to a buyer.
export class DodoError extends Error {
  constructor(message, { httpStatus = 0, code = 'NETWORK', cause } = {}) {
    super(message, { cause });
    this.name = 'DodoError';
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

// What the webhook in Dodo should send us.
export const WEBHOOK_EVENTS = ['payment.succeeded', 'payment.failed', 'payment.processing', 'payment.cancelled', 'refund.succeeded', 'refund.failed',
  'dispute.opened', 'dispute.challenged', 'dispute.accepted', 'dispute.cancelled', 'dispute.expired', 'dispute.won', 'dispute.lost'];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_WAIT = 5000; // a person is usually waiting for the answer

export function createDodo({ apiKey, baseUrl }, { fetchImpl = fetch, sleep = wait } = {}) {
  // Tries again after network errors, rate limits and server errors. A POST is only repeated with an idempotency key,
  // which makes Dodo return the first answer instead of doing the work twice.
  async function call(method, path, { body, key, tries = 3, timeoutMs = 10_000, binary = false } = {}) {
    for (let attempt = 1; ; attempt++) {
      let error, pause = 300 * 2 ** (attempt - 1) * (1 + Math.random() / 2), retry = method === 'GET' || Boolean(key);
      try {
        const res = await fetchImpl(`${baseUrl}${path}`, {
          method, signal: AbortSignal.timeout(timeoutMs), body: body ? JSON.stringify(body) : undefined,
          headers: { authorization: `Bearer ${apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { 'idempotency-key': key } : {}) },
        });
        if (res.ok && binary) return Buffer.from(await res.arrayBuffer());
        const text = await res.text();
        let data = {}; try { data = text ? JSON.parse(text) : {}; } catch { if (res.ok) throw new DodoError('Dodo sent an answer that is not JSON', { httpStatus: res.status, code: 'BAD_RESPONSE' }); }
        if (res.ok) return data;
        error = new DodoError(`Dodo answered ${res.status} ${data.code || ''}: ${String(data.message || text).slice(0, 300)}`, { httpStatus: res.status, code: data.code || `HTTP_${res.status}` });
        const busy = res.status === 429 || res.status >= 500 || data.code === 'IDEMPOTENCY_KEY_IN_PROGRESS';
        if (!busy || res.headers.get('x-should-retry') === 'false') retry = false;
        const after = Number(res.headers.get('retry-after')) * 1000;
        if (after > 0) pause = after;
      } catch (e) {
        if (e instanceof DodoError) { error = e; retry = false; } else error = new DodoError(`Dodo could not be reached: ${e.name === 'TimeoutError' ? `no answer in ${timeoutMs / 1000} s` : e.message}`, { cause: e });
      }
      if (!retry || attempt >= tries || pause > MAX_WAIT) throw error;
      await sleep(pause);
    }
  }
  const id = encodeURIComponent;
  return {
    me: () => call('GET', '/me'),
    createCheckout: (body, key) => call('POST', '/checkouts', { body, key }),
    getCheckout: (session, opts) => call('GET', `/checkouts/${id(session)}`, opts),
    expireCheckout: (session, opts) => call('POST', `/checkouts/${id(session)}/expire`, opts),
    getPayment: (payment, opts) => call('GET', `/payments/${id(payment)}`, opts),
    invoicePdf: (payment) => call('GET', `/invoices/payments/${id(payment)}`, { binary: true, tries: 2 }),
    getProduct: (product) => call('GET', `/products/${id(product)}`),
    // The rest is for scripts/dodo.js.
    createProduct: (body, key) => call('POST', '/products', { body, key }),
    async listProducts() {
      const all = [];
      for (let page = 0; page < 50; page++) { const { items = [] } = await call('GET', `/products?page_size=100&page_number=${page}`); all.push(...items); if (items.length < 100) break; }
      return all;
    },
    async listWebhooks() {
      const all = [];
      for (let page = 0, next = ''; page < 50; page++) { const { data = [], done, iterator } = await call('GET', `/webhooks?limit=100${next}`); all.push(...data); if (done || !iterator) break; next = `&iterator=${id(iterator)}`; }
      return all;
    },
    createWebhook: (body, key) => call('POST', '/webhooks', { body, key }),
    webhookSecret: async (webhook) => (await call('GET', `/webhooks/${id(webhook)}/secret`)).secret,
  };
}

// Checks a webhook (Standard Webhooks: HMAC-SHA256 over "id.timestamp.body", key = base64 after "whsec_").
// Takes several secrets, because the old one stays in use for a day after you change it.
export function openWebhook(rawBody, headers, secrets, now = Date.now()) {
  const id = headers['webhook-id'], ts = String(headers['webhook-timestamp'] || ''), given = String(headers['webhook-signature'] || '').split(' ');
  if (!id || !/^\d{1,12}$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 300) return { error: 'stale or missing headers' };
  const signed = (s) => `v1,${createHmac('sha256', Buffer.from(s.replace(/^whsec_/, ''), 'base64')).update(`${id}.${ts}.${rawBody}`).digest('base64')}`;
  if (!secrets.some((s) => { const want = signed(s); return given.some((g) => safeEqual(g, want)); })) return { error: 'bad signature' };
  try { return { id, event: JSON.parse(rawBody) }; } catch { return { error: 'bad json' }; }
}
