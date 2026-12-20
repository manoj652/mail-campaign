// Plans are prepaid 30-day periods priced per email sent, not per contact.
// INR prices exclude 18% GST; USD prices go through a merchant of record that adds local tax.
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
  const p = PLANS[planId];
  if (!p || !p.days) throw Object.assign(new Error('Pick a paid plan.'), { status: 400 });
  if (currency === 'INR') { const amount = p.inr * 100, tax = Math.round(amount * GST_RATE); return { amount, tax, total: amount + tax }; }
  if (currency === 'USD') return { amount: p.usd * 100, tax: 0, total: p.usd * 100 };
  throw Object.assign(new Error('Unsupported currency.'), { status: 400 });
}

// What the workspace may send right now.
export function allowance(db, ws) {
  const used = db.prepare(`SELECT COUNT(*) n FROM messages m JOIN campaigns c ON c.id=m.campaign_id
    WHERE c.workspace_id=? AND m.status='sent' AND m.sent_at >= ?`).get(ws.id, ws.period_start).n;
  const expired = Boolean(ws.period_end && Date.parse(ws.period_end.replace(' ', 'T') + 'Z') < Date.now());
  const quota = expired ? 0 : ws.monthly_quota;
  return { plan: ws.plan, planName: PLANS[ws.plan]?.name || ws.plan, quota, used, remaining: Math.max(0, quota - used), periodStart: ws.period_start, periodEnd: ws.period_end, expired };
}
