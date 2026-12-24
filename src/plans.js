import { fail } from './errors.js';

// Plans are prepaid 30-day periods priced per email sent, not per contact.
// INR prices exclude 18% GST; USD prices go through a merchant of record that adds local tax.
// Keep the id of a plan you stop selling: old payments refer to it.
export const PLANS = {
  trial:   { id: 'trial',   name: 'Trial',   emails: 1000,   inr: 0,    usd: 0,   days: null },
  starter: { id: 'starter', name: 'Starter', emails: 20000,  inr: 999,  usd: 15,  days: 30 },
  growth:  { id: 'growth',  name: 'Growth',  emails: 75000,  inr: 2499, usd: 35,  days: 30 },
  pro:     { id: 'pro',     name: 'Pro',     emails: 200000, inr: 4999, usd: 69,  days: 30 },
  scale:   { id: 'scale',   name: 'Scale',   emails: 500000, inr: 8999, usd: 129, days: 30 },
};
export const GST_RATE = 0.18;
export const paidPlans = () => Object.values(PLANS).filter((p) => p.days);

// Amounts in minor units (paise or cents).
export function priceOf(planId, currency) {
  const p = Object.hasOwn(PLANS, planId) && PLANS[planId];
  if (!p || !p.days) throw fail(400, 'Pick a paid plan.');
  if (currency === 'INR') { const amount = p.inr * 100, tax = Math.round(amount * GST_RATE); return { amount, tax, total: amount + tax }; }
  if (currency === 'USD') return { amount: p.usd * 100, tax: 0, total: p.usd * 100 };
  throw fail(400, 'Unsupported currency.');
}

// Who takes which payments: Razorpay or Dodo in rupees, Dodo from every other country, and a practice checkout in development.
export function payMethods({ razorpay: rz, dodo, paymentsMock }) {
  const mock = paymentsMock ? 'mock' : null, sells = (products) => dodo.apiKey && Object.keys(products || {}).length > 0;
  return { inr: rz.keyId && rz.keySecret ? 'razorpay' : sells(dodo.productsInr) ? 'dodo' : mock, card: dodo.apiKey ? 'dodo' : mock };
}

// What the workspace may send right now. Mail waiting in running campaigns already counts as spoken for.
export function allowance(db, ws) {
  const used = db.prepare(`SELECT COUNT(*) n FROM campaigns c JOIN messages m ON m.campaign_id=c.id
    WHERE c.workspace_id=? AND m.status='sent' AND m.sent_at >= ?`).get(ws.id, ws.period_start).n;
  const queued = db.prepare(`SELECT COUNT(*) n FROM campaigns c JOIN messages m ON m.campaign_id=c.id
    WHERE c.workspace_id=? AND c.status='sending' AND m.status IN ('queued','sending')`).get(ws.id).n;
  const expired = Boolean(ws.period_end && Date.parse(ws.period_end.replace(' ', 'T') + 'Z') < Date.now());
  const quota = expired ? 0 : ws.monthly_quota;
  return { plan: ws.plan, planName: PLANS[ws.plan]?.name || ws.plan, quota, used, queued, remaining: Math.max(0, quota - used - queued), periodStart: ws.period_start, periodEnd: ws.period_end, expired };
}
