// Sender review, plans, checkout and payment webhooks. No real payment provider is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setup, readyAccount } from './helpers.js';
import { gstLines } from '../src/invoice.js';
import { PLANS, priceOf } from '../src/plans.js';

const application = { website: 'https://ashasbakery.in', business_desc: 'Home bakery in Bengaluru. We email customers about seasonal boxes and new flavours.', list_source: 'Customers tick a box at checkout on our website.', expected_volume: 3000 };

async function adminClient(t) {
  const admin = t.client();
  assert.equal((await admin('POST', '/api/signup', { email: 'ops@ourapp.in', password: 'longpassword1' })).status, 200);
  assert.equal((await admin('GET', '/api/me')).data.isAdmin, false, 'the address alone gives no rights until it is confirmed');
  t.verify('ops@ourapp.in');
  return admin;
}

test('new senders apply, admins review, and only approved senders can send', async () => {
  const t = await setup({ adminEmails: ['ops@ourapp.in'] });
  try {
    await readyAccount(t, { approve: false });
    await t.call('POST', '/api/contacts/import', { csv: 'email\nasha@example.in\n', consent_source: 'Checkout opt-in box', attested: true });
    const c = await t.call('POST', '/api/campaigns', { name: 'x', subject: 'New flavours', body_md: 'Hello' });
    let r = await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    assert.equal(r.status, 422);
    assert.ok(r.data.problems.some((p) => /Apply to send/.test(p)));
    assert.equal((await t.call('POST', `/api/campaigns/${c.data.id}/test`)).status, 200, 'tests to your own address work before approval');

    assert.equal((await t.call('PUT', '/api/workspace/application', { ...application, list_source: 'x' })).status, 400);
    r = await t.call('PUT', '/api/workspace/application', application);
    assert.equal(r.status, 200);
    assert.equal(r.data.review_status, 'pending');
    r = await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    assert.ok(r.data.problems.some((p) => /waiting for review/.test(p)));

    // Senders cannot reach the admin screens or approve themselves.
    assert.equal((await t.call('GET', '/api/admin/workspaces')).status, 403);
    assert.equal((await t.call('POST', '/api/admin/workspaces/1/action', { action: 'approve' })).status, 403);
    assert.equal((await t.call('GET', '/api/me')).data.isAdmin, false);

    const admin = await adminClient(t);
    assert.equal((await admin('GET', '/api/me')).data.isAdmin, true);
    const list = await admin('GET', '/api/admin/workspaces?status=pending');
    assert.equal(list.status, 200);
    const row = list.data.find((w) => w.name === "Asha's Bakery");
    assert.equal(row.owner, 'owner@ashasbakery.in');
    const detail = await admin('GET', `/api/admin/workspaces/${row.id}`);
    assert.equal(detail.data.workspace.website, 'https://ashasbakery.in');
    assert.equal(detail.data.sample.length, 1);
    assert.equal((await admin('POST', `/api/admin/workspaces/${row.id}/action`, { action: 'reject' })).status, 400, 'a rejection needs a reason');
    assert.equal((await admin('POST', `/api/admin/workspaces/${row.id}/action`, { action: 'approve', note: 'Welcome' })).status, 200);

    r = await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    assert.equal(r.status, 200);
    await t.drain();
    assert.ok(t.emls().some((m) => /To: asha@example.in/.test(m)));
    const notice = t.emls().find((m) => /Subject: You're approved/.test(m));
    assert.ok(notice, 'the owner gets an approval notice');
    assert.doesNotMatch(notice, /List-Unsubscribe/, 'account notices are not marketing mail');
    assert.ok(t.emls().some((m) => /To: ops@ourapp.in/.test(m) && /New sender to review/.test(m)), 'admins hear about new applications');

    // Blocking stops sending and is logged with who did it.
    assert.equal((await admin('POST', `/api/admin/workspaces/${row.id}/action`, { action: 'block', note: 'Complaints from recipients' })).status, 200);
    r = await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    assert.notEqual(r.status, 200);
    const log = (await admin('GET', `/api/admin/workspaces/${row.id}`)).data.actions;
    assert.deepEqual(log.map((a) => [a.action, a.admin_email]), [['block', 'ops@ourapp.in'], ['approve', 'ops@ourapp.in']]);
  } finally { t.close(); }
});

test('risk flags point the reviewer at bought lists and free mailboxes', async () => {
  const t = await setup({ adminEmails: ['ops@ourapp.in'] });
  try {
    await t.call('POST', '/api/signup', { email: 'x@gmail.com', password: 'longpassword1', workspace: 'Leads Co' });
    t.verify('x@gmail.com');
    await t.call('PUT', '/api/workspace', { from_email: 'x@gmail.com', postal_address: 'Delhi' });
    await t.call('PUT', '/api/workspace/application', { ...application, website: 'https://leadsco.in', list_source: 'We bought a leads database of CEOs' });
    const admin = await adminClient(t);
    const id = (await admin('GET', '/api/admin/workspaces')).data.find((w) => w.name === 'Leads Co').id;
    const flags = (await admin('GET', `/api/admin/workspaces/${id}`)).data.risk.flags.map((f) => f.text).join(' | ');
    assert.match(flags, /free mailbox/);
    assert.match(flags, /buying, renting, scraping/);
    assert.match(flags, /differ/);
  } finally { t.close(); }
});

test('mock checkout activates a plan, issues a GST invoice and resets the allowance', async () => {
  const t = await setup();
  try {
    await readyAccount(t, { approve: false });
    let r = await t.call('POST', '/api/billing/checkout', { plan: 'starter', method: 'inr' });
    assert.equal(r.status, 403, 'only approved senders can buy');
    t.approve('owner@ashasbakery.in');
    r = await t.call('POST', '/api/billing/checkout', { plan: 'starter', method: 'inr' });
    assert.equal(r.status, 400, 'rupee buyers need a billing state for GST');
    assert.equal((await t.call('PUT', '/api/billing/profile', { billing_country: 'IN', billing_state: 'KA', billing_gstin: 'not-a-gstin' })).status, 400);
    assert.equal((await t.call('PUT', '/api/billing/profile', { billing_name: 'Asha Foods', billing_country: 'IN', billing_state: 'KA', billing_gstin: '29ABCDE1234F1Z5' })).status, 200);
    let b = await t.call('GET', '/api/billing');
    assert.equal(b.data.allowance.plan, 'trial');
    assert.equal(b.data.allowance.quota, 1000);

    r = await t.call('POST', '/api/billing/checkout', { plan: 'starter', method: 'inr' });
    assert.equal(r.data.provider, 'mock');
    assert.equal((await t.call('GET', r.data.checkoutUrl)).status, 200);
    const other = t.client();
    await other('POST', '/api/signup', { email: 'someone@else.in', password: 'longpassword1' });
    assert.equal((await other('GET', r.data.checkoutUrl)).status, 404, 'another account cannot see this checkout');
    const done = await t.call('POST', r.data.checkoutUrl, 'result=pay', { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(done.status, 303);

    b = await t.call('GET', '/api/billing');
    assert.equal(b.data.allowance.plan, 'starter');
    assert.equal(b.data.allowance.quota, 20000);
    assert.ok(b.data.allowance.periodEnd);
    const pay = b.data.payments.find((p) => p.status === 'paid');
    assert.match(pay.invoice_no, /^INV\/\d{4}-\d{2}\/0001$/);
    assert.equal(pay.total, 117882, '₹999 plus 18% GST, in paise');
    const inv = await t.call('GET', `/api/billing/invoices/${pay.id}`);
    assert.equal(inv.status, 200);
    assert.match(inv.data, /Tax invoice/);
    assert.match(inv.data, /CGST 9%/);
    assert.match(inv.data, /SGST 9%/);
    assert.match(inv.data, /29ABCDE1234F1Z5/);
    assert.equal((await other('GET', `/api/billing/invoices/${pay.id}`)).status, 404);

    // A plan that has run out allows nothing until renewed.
    t.app.db.prepare("UPDATE workspaces SET period_end=datetime('now','-1 day')").run();
    b = await t.call('GET', '/api/billing');
    assert.equal(b.data.allowance.expired, true);
    assert.equal(b.data.allowance.remaining, 0);
  } finally { t.close(); }
});

test('GST: same state splits CGST and SGST, other states pay IGST; prices are in paise', () => {
  assert.deepEqual(priceOf('growth', 'INR'), { amount: 249900, tax: 44982, total: 294882 });
  assert.deepEqual(priceOf('growth', 'USD'), { amount: 3500, tax: 0, total: 3500 });
  assert.throws(() => priceOf('trial', 'INR'));
  const p = { currency: 'INR', tax: 17982, buyer_state: 'KA' };
  assert.deepEqual(gstLines(p, 'KA'), [['CGST 9%', 8991], ['SGST 9%', 8991]]);
  assert.deepEqual(gstLines({ ...p, buyer_state: 'MH' }, 'KA'), [['IGST 18%', 17982]]);
  assert.deepEqual(gstLines({ currency: 'USD', tax: 0 }, 'KA'), []);
});

test('Razorpay: order creation, checkout signature and webhook, each verified', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ id: 'order_TEST1', amount: JSON.parse(init.body).amount }), { status: 200 }); };
  const razorpay = { keyId: 'rzp_test_x', keySecret: 'secret_k', webhookSecret: 'whk' };
  const t = await setup({ razorpay, fetchImpl });
  try {
    await readyAccount(t);
    await t.call('PUT', '/api/billing/profile', { billing_country: 'IN', billing_state: 'MH' });
    const r = await t.call('POST', '/api/billing/checkout', { plan: 'pro', method: 'inr' });
    assert.equal(r.status, 200);
    assert.equal(r.data.provider, 'razorpay');
    assert.equal(r.data.orderId, 'order_TEST1');
    assert.equal(calls[0].url, 'https://api.razorpay.com/v1/orders');
    assert.equal(calls[0].init.headers.authorization, `Basic ${Buffer.from('rzp_test_x:secret_k').toString('base64')}`);
    assert.equal(JSON.parse(calls[0].init.body).amount, 589882, '₹4,999 plus GST');
    assert.equal((await t.call('POST', '/api/billing/razorpay/verify', { razorpay_order_id: 'order_TEST1', razorpay_payment_id: 'pay_1', razorpay_signature: 'deadbeef' })).status, 400);

    // Webhook: forged signature refused, wrong amount ignored, right one activates the plan once.
    const hook = (ev) => { const body = JSON.stringify(ev); return t.call('POST', '/webhooks/razorpay', body, { 'content-type': 'application/json', 'x-razorpay-signature': createHmac('sha256', 'whk').update(body).digest('hex') }); };
    const ev = (amount) => ({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: 'order_TEST1', amount, currency: 'INR' } } } });
    assert.equal((await t.call('POST', '/webhooks/razorpay', JSON.stringify(ev(589882)), { 'content-type': 'application/json', 'x-razorpay-signature': 'bad' })).status, 403);
    assert.match((await hook(ev(100))).data.ignored, /does not match/);
    assert.equal((await hook(ev(589882))).data.paid, true);
    assert.equal((await hook(ev(589882))).data.already, true, 'a repeated webhook does nothing');

    // The browser's return with a valid signature is also accepted, and finds it already paid.
    const sig = createHmac('sha256', 'secret_k').update('order_TEST1|pay_1').digest('hex');
    const v = await t.call('POST', '/api/billing/razorpay/verify', { razorpay_order_id: 'order_TEST1', razorpay_payment_id: 'pay_1', razorpay_signature: sig });
    assert.equal(v.data.already, true);
    const b = await t.call('GET', '/api/billing');
    assert.equal(b.data.allowance.plan, 'pro');
    const inv = await t.call('GET', `/api/billing/invoices/${b.data.payments[0].id}`);
    assert.match(inv.data, /IGST 18%/, 'Maharashtra buyer, Karnataka seller');
  } finally { t.close(); }
});

test('Dodo card checkout for buyers outside India, with Standard Webhooks signatures', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ session_id: 'cks_1', checkout_url: 'https://test.checkout.dodopayments.com/cks_1' }), { status: 200 }); };
  const secret = 'whsec_' + Buffer.from('dodo-test-key').toString('base64');
  const dodo = { apiKey: 'dk_test', webhookSecret: secret, baseUrl: 'https://test.dodopayments.com', products: { growth: 'pdt_growth' } };
  const t = await setup({ dodo, fetchImpl });
  try {
    await readyAccount(t);
    await t.call('PUT', '/api/billing/profile', { billing_country: 'US' });
    assert.equal((await t.call('POST', '/api/billing/checkout', { plan: 'pro', method: 'card' })).status, 503, 'plan without a Dodo product');
    const r = await t.call('POST', '/api/billing/checkout', { plan: 'growth', method: 'card' });
    assert.equal(r.data.checkoutUrl, 'https://test.checkout.dodopayments.com/cks_1');
    const sent = JSON.parse(calls.at(-1).init.body);
    assert.equal(calls.at(-1).url, 'https://test.dodopayments.com/checkouts');
    assert.deepEqual(sent.product_cart, [{ product_id: 'pdt_growth', quantity: 1 }]);
    const ref = sent.metadata.payment_ref;

    const send = (ev, { ts = Math.floor(Date.now() / 1000), key = 'dodo-test-key' } = {}) => {
      const body = JSON.stringify(ev), id = 'msg_' + Math.random();
      const sig = createHmac('sha256', Buffer.from(key)).update(`${id}.${ts}.${body}`).digest('base64');
      return t.call('POST', '/webhooks/dodo', body, { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}` });
    };
    const ev = { type: 'payment.succeeded', timestamp: new Date().toISOString(), data: { payload_type: 'Payment', payment_id: 'pay_d1', status: 'succeeded', total_amount: 3500, currency: 'USD', checkout_session_id: 'cks_1', product_cart: [{ product_id: 'pdt_growth', quantity: 1 }], metadata: { payment_ref: ref } } };
    assert.equal((await send(ev, { key: 'wrong' })).status, 403);
    assert.equal((await send(ev, { ts: Math.floor(Date.now() / 1000) - 3600 })).status, 403, 'old replays refused');
    assert.equal((await send(ev)).data.paid, true);
    const b = await t.call('GET', '/api/billing');
    assert.equal(b.data.allowance.plan, 'growth');
    assert.match(b.data.payments[0].invoice_no, /^RCT\//);
  } finally { t.close(); }
});

test('landing page, pricing and policy pages are served', async () => {
  const t = await setup({ appName: 'Dak & Co' });
  try {
    for (const p of ['/', '/app', '/terms', '/privacy', '/acceptable-use', '/about', '/contact', '/pricing', '/refunds']) {
      const r = await t.call('GET', p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type'), /text\/html/);
      assert.doesNotMatch(r.data, /\{\{/, `${p} has an unfilled slot`);
      assert.match(r.data, /<title>[^<]*Dak &amp; Co/, `${p} shows the app name, escaped`);
    }
    const home = (await t.call('GET', '/')).data;
    assert.match(home, /landing\.js/);
    assert.ok(home.includes(`₹${PLANS.starter.inr} plus GST`), 'quoted price comes from the plan list');
    for (const f of ['inter-latin.woff2', 'inter-latin-ext.woff2', 'inter-tight-latin.woff2', 'inter-tight-latin-ext.woff2']) {
      const r = await t.call('GET', `/${f}`);
      assert.equal(r.status, 200, f);
      assert.equal(r.headers.get('content-type'), 'font/woff2');
    }
    const plans = await t.call('GET', '/api/plans');
    assert.equal(plans.status, 200, 'pricing is public');
    assert.deepEqual(plans.data.plans.map((p) => p.id), ['trial', 'starter', 'growth', 'pro', 'scale']);
  } finally { t.close(); }
});
