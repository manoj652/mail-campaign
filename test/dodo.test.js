// Buying with Dodo Payments, from checkout to refund, including everything that can go wrong on the way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, readyAccount } from './helpers.js';
import { fakeDodo, SECRET } from './fake-dodo.js';
import { openWebhook, createDodo } from '../src/dodo.js';

const ADMIN = 'ops@ourapp.in';
const network = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });

// An approved sender in the US, and a Dodo that never leaves this machine.
async function shop({ country = 'US', inr = false, ...over } = {}) {
  const dodo = fakeDodo({ inr }), t = await setup({ dodo: { ...dodo.config, ...over.dodo }, fetchImpl: dodo.fetchImpl, adminEmails: [ADMIN], paymentsMock: false });
  await readyAccount(t);
  assert.equal((await t.call('PUT', '/api/billing/profile', { billing_country: country, billing_name: 'Asha Foods' })).status, 200);
  const send = (type, data, opts) => t.call('POST', '/webhooks/dodo', ...dodo.hook(type, data, opts));
  const buy = async (plan = 'starter') => {
    const r = await t.call('POST', '/api/billing/checkout', { plan });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return { ref: r.data.paymentRef, session: [...dodo.sessions.keys()].at(-1), url: r.data.checkoutUrl };
  };
  const plan = async () => { const b = (await t.call('GET', '/api/billing')).data; return { id: b.allowance.plan, quota: b.allowance.quota, end: b.allowance.periodEnd, note: b.planNote, payments: b.payments }; };
  const alerts = () => t.mails().filter((m) => new RegExp(`^To: ${ADMIN}`, 'm').test(m)).map((m) => /^Subject: (.*)$/m.exec(m)[1]);
  return { t, dodo, send, buy, plan, alerts, row: (id) => t.app.db.prepare('SELECT * FROM payments WHERE id=?').get(id) };
}

test('a buyer abroad pays, comes back and has the plan, even before the webhook arrives', async () => {
  const { t, dodo, send, buy, plan, row } = await shop();
  try {
    const { ref, session, url } = await buy('growth');
    assert.equal(url, `https://test.checkout.dodopayments.com/session/${session}`);
    const sent = dodo.requests.find((r) => r.path === '/checkouts');
    assert.equal(sent.authorization, 'Bearer dodo_test_fake.key');
    assert.ok(sent.key, 'an idempotency key makes a repeated request safe');
    assert.deepEqual(sent.body.product_cart, [{ product_id: 'pdt_growth_usd', quantity: 1 }]);
    assert.deepEqual(sent.body.customer, { email: 'owner@ashasbakery.in', name: 'Asha Foods' });
    assert.deepEqual(sent.body.billing_address, { country: 'US' });
    assert.equal(sent.body.return_url, `${t.origin}/billing/return?ref=${ref}`);
    assert.equal(sent.body.cancel_url, `${t.origin}/app#billing`);

    // Coming back without having paid proves nothing, whatever the address says.
    let r = await t.call('GET', `/billing/return?ref=${ref}&payment_id=pay_made_up&status=succeeded`);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), `/app#billing?paid=${ref}`);
    assert.equal((await plan()).id, 'trial');

    // Dodo may charge in the buyer's own currency and adds tax, so the amount differs from our price list.
    const p = dodo.pay(session, { currency: 'EUR', total_amount: 3927, tax: 627, settlement_amount: 4200, settlement_currency: 'USD' });
    t.app.db.prepare('UPDATE payments SET next_check_at=1').run();
    await t.app.billing.checkDue();
    const now = await plan();
    assert.equal(now.id, 'growth');
    assert.equal(now.quota, 75000);
    assert.equal(now.payments[0].charged_total, 3927);
    assert.equal(now.payments[0].charged_currency, 'EUR');
    r = await t.call('GET', `/api/billing/payments/${ref}`);
    assert.equal(r.data.status, 'paid');
    assert.match(r.data.message, /Growth plan is active until/);

    // The webhook comes late and changes nothing.
    r = await send('payment.succeeded', p);
    assert.equal(r.status, 200);
    assert.equal(r.data.already, true);
    assert.equal(row(ref).period_end, now.end);

    const receipt = await t.call('GET', `/api/billing/invoices/${ref}`);
    assert.match(receipt.data, /merchant of record/);
    assert.match(receipt.data, /€39\.27/);
    const pdf = await t.call('GET', `/api/billing/invoices/${ref}/pdf`);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.match(pdf.headers.get('content-disposition'), /^attachment; filename="RCT-\d{4}-\d{2}-0001\.pdf"$/);
    assert.match(pdf.data, /^%PDF/);
  } finally { await t.close(); }
});

test('the page after paying asks Dodo itself, and only shows people their own payments', async () => {
  const { t, dodo, buy, plan } = await shop();
  try {
    const { ref, session } = await buy();
    dodo.pay(session);
    const stranger = t.client();
    await stranger('POST', '/api/signup', { email: 'someone@else.in', password: 'longpassword1' });
    assert.equal((await stranger('GET', `/api/billing/payments/${ref}`)).status, 404);
    assert.equal((await stranger('GET', `/billing/return?ref=${ref}`)).status, 303);
    assert.equal((await t.client()('GET', `/billing/return?ref=${ref}`)).headers.get('location'), `/app#billing?paid=${ref}`, 'signed out: the app asks them to sign in');
    assert.equal((await t.client()('GET', '/billing/return?ref=%3Cscript%3E')).headers.get('location'), '/app#billing');
    assert.equal((await plan()).id, 'trial', 'nobody but the buyer triggered the check');

    assert.equal((await t.call('GET', `/billing/return?ref=${ref}`)).status, 303);
    assert.equal((await plan()).id, 'starter');
    assert.equal((await stranger('GET', `/api/billing/invoices/${ref}`)).status, 404);
    assert.equal((await stranger('GET', `/api/billing/invoices/${ref}/pdf`)).status, 404);
  } finally { await t.close(); }
});

test('webhooks: signature, age and repeats are checked, and an old secret works while you change it', async () => {
  const other = `whsec_${Buffer.from('the next secret').toString('base64')}`;
  const { t, dodo, send, buy, plan } = await shop({ dodo: { webhookSecret: `${SECRET}, ${other}` } });
  try {
    const { session } = await buy(), p = dodo.pay(session), old = Math.floor(Date.now() / 1000) - 3600;
    assert.equal((await send('payment.succeeded', p, { secret: `whsec_${Buffer.from('wrong').toString('base64')}` })).status, 403);
    assert.equal((await send('payment.succeeded', p, { ts: old })).status, 403);
    const [body, headers] = dodo.hook('payment.succeeded', p);
    assert.equal((await t.call('POST', '/webhooks/dodo', body.replace('1500', '1'), headers)).status, 403, 'changed on the way');
    assert.equal((await t.call('POST', '/webhooks/dodo', body)).status, 403, 'no signature');
    assert.equal((await plan()).id, 'trial');
    assert.equal((await send('payment.succeeded', p, { secret: other, msg: 'msg_1' })).data.paid, true);
    assert.equal((await send('payment.succeeded', p, { msg: 'msg_1' })).data.already, true);
    assert.equal((await send('subscription.active', { subscription_id: 'sub_1' })).data.ignored, 'subscription.active');
    assert.equal((await plan()).payments.length, 1);
  } finally { await t.close(); }
});

// From github.com/standard-webhooks/standard-webhooks, libraries/go/webhook_test.go.
test('Standard Webhooks: the published example verifies', () => {
  const headers = { 'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek', 'webhook-timestamp': '1614265330', 'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=' };
  const body = '{"test": 2432232314}', at = 1614265330_000, secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  assert.deepEqual(openWebhook(body, headers, [secret], at).event, { test: 2432232314 });
  assert.deepEqual(openWebhook(body, { ...headers, 'webhook-signature': `v1,bm90IGl0 v2,x ${headers['webhook-signature']}` }, [secret], at).event, { test: 2432232314 }, 'one of several signatures is enough');
  assert.equal(openWebhook(body, headers, [secret], at + 301_000).error, 'stale or missing headers');
});

test('a payment link with made-up details never gives anyone a plan', async () => {
  const { t, dodo, send, buy, plan, alerts } = await shop();
  try {
    const { ref } = await buy('scale');
    // Dodo has a public payment link for every product, and anyone can add metadata to it.
    const cheap = dodo.payment({ product_cart: [{ product_id: 'pdt_starter_usd', quantity: 1, addons: [] }], metadata: { payment_ref: String(ref), workspace: '1', plan: 'scale' } });
    assert.match((await send('payment.succeeded', cheap)).data.ignored, /not from our checkout/);
    assert.equal((await plan()).id, 'trial');
    await t.waitFor(() => alerts().length);
    await send('payment.succeeded', cheap);
    assert.deepEqual(alerts(), ['A payment came in outside our checkout'], 'someone is told, once');
    // Sales that have nothing to do with this app stay quiet.
    await send('payment.succeeded', dodo.payment({ product_cart: [{ product_id: 'pdt_something_else', quantity: 1, addons: [] }] }));
    assert.equal(alerts().length, 1);
  } finally { await t.close(); }
});

test('a payment for the wrong product waits for a person', async () => {
  const { t, dodo, send, buy, plan, alerts } = await shop();
  try {
    const { ref, session } = await buy('scale');
    const p = dodo.pay(session, { product_cart: [{ product_id: 'pdt_starter_usd', quantity: 1, addons: [] }] });
    assert.equal((await send('payment.succeeded', p)).data.review, true);
    assert.equal((await plan()).id, 'trial');
    assert.match((await t.call('GET', `/api/billing/payments/${ref}`)).data.message, /our team has to check it/);
    await t.waitFor(() => alerts().includes('A payment needs a look'));
  } finally { await t.close(); }
});

test('refunds: part of the money keeps the plan, all of it ends the plan', async () => {
  const { t, dodo, send, buy, plan } = await shop();
  try {
    const { session } = await buy(), p = dodo.pay(session);
    await send('payment.succeeded', p);
    await send('refund.failed', dodo.refund(p, { amount: 1500, status: 'failed' }));
    assert.equal((await plan()).payments[0].refund_state, null);
    await send('refund.succeeded', dodo.refund(p, { amount: 500 }));
    let now = await plan();
    assert.equal(now.id, 'starter');
    assert.equal(now.payments[0].refund_state, 'partial');
    p.refund_status = 'partial'; // two parts that add up to all of it
    await send('refund.succeeded', dodo.refund(p, { amount: 1000 }));
    now = await plan();
    assert.equal(now.id, 'trial');
    assert.equal(now.payments[0].refund_state, 'full');
    assert.match(now.note, /ended because its payment was refunded/);
    assert.match((await t.call('GET', `/api/billing/invoices/${now.payments[0].id}`)).data, /Refunded in full/);
    // A late "succeeded" must not bring the plan back.
    await send('payment.succeeded', p);
    assert.equal((await plan()).id, 'trial');
  } finally { await t.close(); }
});

test('a refund report that arrives before its payment still counts', async () => {
  const { t, dodo, send, buy, plan } = await shop();
  try {
    const { session } = await buy(), p = dodo.pay(session), r = dodo.refund(p);
    // Dodo can't be asked and we don't know the payment yet: the error makes Dodo send the report again.
    dodo.breakNext(network(), network());
    assert.equal((await send('refund.succeeded', r, { msg: 'msg_r' })).status, 500);
    assert.equal((await send('refund.succeeded', r, { msg: 'msg_r' })).status, 200);
    const now = await plan();
    assert.equal(now.id, 'trial');
    assert.deepEqual([now.payments[0].status, now.payments[0].refund_state], ['paid', 'full']);
  } finally { await t.close(); }
});

test("Dodo's sample events, sent from its Testing tab, are answered and change nothing", async () => {
  const { t, dodo, send, plan, alerts } = await shop();
  try {
    const sample = { payment_id: 'pay_sample', customer: { email: 'test@example.com' }, metadata: {}, product_cart: [{ product_id: 'pdt_sample', quantity: 1 }], total_amount: 400, currency: 'USD' };
    assert.equal((await send('payment.succeeded', { ...sample, status: 'succeeded' })).status, 200);
    assert.equal((await send('dispute.opened', { dispute_id: 'dsp_sample', payment_id: 'pay_sample', dispute_status: 'dispute_opened', amount: '400', currency: 'USD' })).status, 200);
    // An id that Dodo doesn't even take for one. An error here would make it send the sample again for a day.
    dodo.breakNext({ status: 422, body: { code: 'INVALID_REQUEST_PARAMETERS', message: 'not an id' } });
    assert.equal((await send('refund.succeeded', { refund_id: 'ref_sample', payment_id: 'sample', amount: 400, currency: 'USD', status: 'succeeded' })).status, 200);
    assert.deepEqual([(await plan()).id, (await plan()).payments.length, alerts()], ['trial', 0, []]);
  } finally { await t.close(); }
});

test('disputes: the plan is on hold until the bank decides', async () => {
  const { t, dodo, send, buy, plan, alerts } = await shop();
  try {
    const { ref, session } = await buy('pro'), p = dodo.pay(session);
    await send('payment.succeeded', p);
    const end = (await plan()).end, at = (min) => new Date(Date.now() + min * 60_000).toISOString();
    await send('dispute.opened', dodo.dispute(p), { at: at(1) });
    let now = await plan();
    assert.equal(now.id, 'trial');
    assert.match(now.note, /on hold because its payment is being disputed/);
    await t.waitFor(() => alerts().includes('A payment is being disputed'));
    assert.match(t.html(t.mails().find((m) => /disputed/.test(m))), /Answer by 10 January 2030/);
    await send('dispute.challenged', dodo.dispute(p, 'dispute_challenged'), { at: at(2) });
    assert.equal(alerts().length, 1, 'one alert per dispute');
    await send('dispute.won', dodo.dispute(p, 'dispute_won'), { at: at(3) });
    now = await plan();
    assert.deepEqual([now.id, now.end, now.note], ['pro', end, null], 'won: the same plan comes back');
    await send('dispute.lost', dodo.dispute(p, 'dispute_lost'), { at: at(4) });
    now = await plan();
    assert.equal(now.id, 'trial');
    assert.match(now.note, /ended because the bank returned its payment/);
    assert.match((await t.call('GET', `/api/billing/payments/${ref}`)).data.message, /disputed with the bank/);
  } finally { await t.close(); }
});

test('an old dispute report that arrives late does not undo a newer one', async () => {
  const { t, dodo, send, buy, plan } = await shop();
  try {
    const { session } = await buy(), p = dodo.pay(session);
    await send('payment.succeeded', p);
    const opened = dodo.dispute(p), won = dodo.dispute(p, 'dispute_won'), at = (min) => new Date(Date.now() + min * 60_000).toISOString();
    await send('dispute.won', won, { at: at(0) });
    dodo.breakNext(network(), network()); // so the report itself is all there is to go by
    assert.equal((await send('dispute.opened', opened, { at: at(-10) })).status, 200);
    assert.equal((await plan()).id, 'starter');
  } finally { await t.close(); }
});

test('a second checkout closes the first, and an earlier payment that went through is honoured', async () => {
  const { t, dodo, buy, plan } = await shop();
  try {
    const first = await buy('starter');
    const second = await buy('growth');
    assert.equal(dodo.sessions.get(first.session).open, false, 'the first tab can no longer pay');
    dodo.pay(second.session);
    const r = await t.call('POST', '/api/billing/checkout', { plan: 'growth' });
    assert.equal(r.status, 409);
    assert.match(r.data.error, /earlier payment went through and your Growth plan is active/);
    assert.equal((await plan()).id, 'growth');

    // While the bank is still working on a payment, another one would be paid twice.
    const third = await buy('pro');
    dodo.pay(third.session, { status: 'processing' });
    assert.match((await t.call('POST', '/api/billing/checkout', { plan: 'pro' })).data.error, /still being processed by the bank/);
    assert.equal((await plan()).id, 'growth');

    // Two clicks at the same moment open one checkout.
    t.app.db.prepare("UPDATE payments SET created_at=datetime('now','-1 day')").run();
    const ws = t.app.db.prepare('SELECT * FROM workspaces WHERE id=1').get(), click = () => t.app.billing.checkout(ws, { email: 'owner@ashasbakery.in' }, { plan: 'pro' });
    const both = await Promise.allSettled([click(), click()]);
    assert.deepEqual(both.map((x) => x.reason?.status), [undefined, 409]);
    assert.equal([...dodo.sessions.values()].filter((s) => s.open && !s.payment_id).length, 1);
  } finally { await t.close(); }
});

test('two payments on one checkout: the plan starts once and an admin hears about it', async () => {
  const { t, dodo, send, buy, plan, alerts } = await shop();
  try {
    const { session } = await buy();
    await send('payment.succeeded', dodo.pay(session));
    assert.match((await send('payment.succeeded', dodo.pay(session))).data.ignored, /already paid by another payment/);
    await t.waitFor(() => alerts().includes('A customer may have been charged twice'));
    assert.equal((await plan()).payments.length, 1);
  } finally { await t.close(); }
});

test('trouble at Dodo: retried safely, and the buyer reads plain words', async () => {
  const { t, dodo, buy, row } = await shop();
  try {
    // One hiccup of each kind, then it works. The same key every time, so Dodo opens only one checkout.
    dodo.breakNext(network(), { status: 503, body: { code: 'SERVICE_UNAVAILABLE', message: 'try later' } });
    await buy();
    const tries = dodo.requests.filter((r) => r.path === '/checkouts');
    assert.equal(tries.length, 3);
    assert.equal(new Set(tries.map((r) => r.key)).size, 1);
    assert.equal(dodo.sessions.size, 1);

    const attempt = async (...what) => { t.app.db.prepare("UPDATE payments SET status='expired'").run(); dodo.breakNext(...what); return t.call('POST', '/api/billing/checkout', { plan: 'pro' }); };
    const cases = [
      [[network(), network(), network()], 502, /could not start. Nothing was charged/],
      [[{ status: 401, body: { code: 'API_KEY_EXPIRED', message: 'This API key expired on 2026-01-01' } }], 502, /could not start. Nothing was charged/],
      [[{ status: 200, body: { session_id: 'cks_x' } }], 502, /could not start/],
      [[{ status: 400, body: { code: 'UNSUPPORTED_COUNTRY', message: 'Country US currently not supported' } }], 400, /can't take payments from United States/],
      [[{ status: 403, body: { code: 'MERCHANT_NOT_LIVE', message: 'Live payments not enabled for merchant' } }], 503, /not open yet/],
    ];
    for (const [what, status, text] of cases) {
      const r = await attempt(...what);
      assert.equal(r.status, status);
      assert.match(r.data.error, text);
      assert.doesNotMatch(r.data.error, /API key|expired on|merchant|ECONNRESET|fetch/i, "Dodo's own message stays in our log");
    }
    const failed = t.app.db.prepare("SELECT id FROM payments WHERE status='failed' ORDER BY id DESC").get();
    assert.equal(row(failed.id).fail_code, 'MERCHANT_NOT_LIVE');
  } finally { await t.close(); }
});

test('the client: a POST without a key is never repeated, and a long wait is not waited for', async () => {
  const dodo = fakeDodo(), waits = [];
  const c = createDodo(dodo.config, { fetchImpl: dodo.fetchImpl, sleep: async (ms) => { waits.push(ms); } });
  dodo.breakNext({ status: 500, body: { code: 'INTERNAL_SERVER_ERROR', message: null } });
  await assert.rejects(c.expireCheckout('cks_1'), (e) => e.httpStatus === 500 && e.code === 'INTERNAL_SERVER_ERROR');
  assert.equal(dodo.requests.length, 1);
  dodo.breakNext({ status: 429, body: { code: 'RATE_LIMITED', message: 'slow down' }, headers: { 'retry-after': '2' } });
  assert.equal((await c.me()).business_id, 'bus_fake');
  assert.deepEqual(waits, [2000], "waits as long as Dodo asks");
  dodo.breakNext({ status: 429, body: { code: 'RATE_LIMITED', message: 'slow down' }, headers: { 'retry-after': '60' } });
  await assert.rejects(c.me(), (e) => e.httpStatus === 429);
  dodo.breakNext({ status: 503, body: { code: 'SERVICE_UNAVAILABLE', message: 'no' }, headers: { 'x-should-retry': 'false' } });
  await assert.rejects(c.me(), (e) => e.httpStatus === 503);
  assert.equal(waits.length, 1);
});

test('payments whose webhook got lost are found by the regular check', async () => {
  const { t, dodo, buy, plan, row } = await shop();
  const check = async () => { t.app.db.prepare('UPDATE payments SET next_check_at=1 WHERE next_check_at IS NOT NULL').run(); return t.app.billing.checkDue(); };
  try {
    const { ref, session } = await buy();
    await check();
    assert.equal(row(ref).status, 'created', 'not paid yet: ask again later');
    assert.ok(row(ref).next_check_at > Date.now());
    const p = dodo.pay(session);
    await check();
    assert.equal((await plan()).id, 'starter');
    dodo.refund(p); // and nobody tells us
    await check();
    assert.equal((await plan()).id, 'trial');
    assert.equal(row(ref).next_check_at, null, 'refunded: nothing left to watch');

    // Never paid: the checkout runs out.
    const late = await buy();
    dodo.sessions.get(late.session).expires_at = new Date(Date.now() - 1000).toISOString();
    await check();
    assert.equal(row(late.ref).status, 'expired');
    assert.equal((await plan()).payments.length, 1, 'checkouts that were never paid are not shown');
    // Even so, money that arrives afterwards counts.
    dodo.pay(late.session);
    t.app.db.prepare('UPDATE payments SET next_check_at=1 WHERE id=?').run(late.ref);
    await t.app.billing.checkDue();
    assert.equal((await plan()).id, 'starter');
  } finally { await t.close(); }
});

test('the regular check survives trouble: it asks again later, and stops when the key is refused', async () => {
  const { t, dodo, buy, row } = await shop();
  try {
    const { ref } = await buy();
    const due = () => t.app.db.prepare('UPDATE payments SET next_check_at=1').run();
    due(); dodo.breakNext(network(), network(), network());
    await t.app.billing.checkDue();
    assert.ok(row(ref).next_check_at > Date.now() + 10 * 60_000);
    due(); dodo.breakNext({ status: 404, body: { code: 'NOT_FOUND', message: 'gone' } });
    await t.app.billing.checkDue();
    assert.equal(row(ref).next_check_at, null, 'a payment this key cannot see is not asked about again');
    t.app.db.prepare("INSERT INTO payments (workspace_id, provider, plan, currency, amount, tax, total, provider_order_id) VALUES (1,'dodo','pro','USD',6900,0,6900,'cks_other')").run();
    due(); dodo.requests.length = 0;
    dodo.breakNext({ status: 401, body: { code: 'UNAUTHORIZED', message: 'no' } });
    await t.app.billing.checkDue();
    assert.equal(dodo.requests.length, 1, 'one refusal is enough');
  } finally { await t.close(); }
});

test('declined payments: a helpful reason, but never that a card was reported stolen', async () => {
  const { t, dodo, send, buy, plan } = await shop();
  try {
    const { ref, session } = await buy(), message = async () => (await t.call('GET', `/api/billing/payments/${ref}`)).data;
    await send('payment.failed', dodo.pay(session, { status: 'failed', error_code: 'INSUFFICIENT_FUNDS', error_message: 'Issuer response 51' }));
    assert.match((await message()).message, /not enough money in the account.*Nothing was charged/);
    await send('payment.failed', dodo.pay(session, { status: 'failed', error_code: 'STOLEN_CARD', error_message: 'Card reported stolen' }));
    assert.equal((await message()).message, 'The payment did not go through. Nothing was charged. You can try again or pay another way.');
    await send('payment.processing', dodo.pay(session, { status: 'processing' }));
    assert.match((await message()).message, /still processing/);
    await send('payment.succeeded', dodo.pay(session));
    assert.equal((await message()).status, 'paid', 'a later attempt on the same checkout works');
    assert.equal((await plan()).payments.length, 1);
  } finally { await t.close(); }
});

test('buyers in India pay through Dodo when Razorpay is not set up', async () => {
  const { t, dodo, send, buy, plan } = await shop({ country: 'IN', inr: true });
  try {
    assert.equal((await t.call('GET', '/api/plans')).data.rupeesBy, 'dodo');
    const { ref, session } = await buy('starter'); // no state needed: Dodo is the seller and works out the GST
    assert.equal(dodo.sessions.get(session).request.product_cart[0].product_id, 'pdt_starter_inr');
    await send('payment.succeeded', dodo.pay(session, { currency: 'INR', total_amount: 117882, tax: 17982, settlement_amount: 1390 }));
    const now = await plan();
    assert.equal(now.id, 'starter');
    assert.match(now.payments[0].invoice_no, /^RCT\//, 'not one of our GST invoices, because Dodo is the seller');
    const page = (await t.call('GET', `/api/billing/invoices/${ref}`)).data;
    assert.match(page, /₹1,178\.82/);
    assert.doesNotMatch(page, /CGST|IGST|Tax invoice</);
  } finally { await t.close(); }
});

test('a new plan starts a fresh 30 days, and refunding it brings back the one before', async () => {
  const { t, dodo, send, buy, plan } = await shop();
  try {
    const a = await buy('starter');
    await send('payment.succeeded', dodo.pay(a.session));
    t.app.db.prepare("UPDATE payments SET paid_at=datetime('now','-10 days'), period_start=datetime('now','-10 days'), period_end=datetime('now','+20 days')").run();
    const b = await buy('pro'), paid = dodo.pay(b.session);
    await send('payment.succeeded', paid);
    let now = await plan();
    assert.equal(now.id, 'pro');
    assert.equal(Math.round((Date.parse(`${now.end.replace(' ', 'T')}Z`) - Date.now()) / 86400_000), 30);
    await send('refund.succeeded', dodo.refund(paid));
    now = await plan();
    assert.equal(now.id, 'starter');
    assert.equal(Math.round((Date.parse(`${now.end.replace(' ', 'T')}Z`) - Date.now()) / 86400_000), 20);
  } finally { await t.close(); }
});

test('who can buy: a confirmed address, an approved account that is not blocked, and the right country', async () => {
  const { t } = await shop();
  try {
    const tryIt = (body = { plan: 'starter' }) => t.call('POST', '/api/billing/checkout', body);
    assert.match((await tryIt({ plan: 'starter', method: 'inr' })).data.error, /outside India, so prices are in dollars/);
    assert.equal((await tryIt({ plan: 'trial' })).status, 400);
    assert.equal((await tryIt({ plan: 'constructor' })).status, 400);
    assert.equal((await t.call('PUT', '/api/billing/profile', { billing_country: 'XX' })).status, 400);
    t.app.db.prepare('UPDATE users SET email_verified_at=NULL').run();
    assert.match((await tryIt()).data.error, /Confirm your email address/);
    t.verify('owner@ashasbakery.in');
    t.app.db.prepare("UPDATE workspaces SET review_status='pending'").run();
    assert.equal((await tryIt()).status, 403);
    t.app.db.prepare("UPDATE workspaces SET review_status='approved', status='blocked'").run();
    assert.equal((await tryIt()).status, 403);
  } finally { await t.close(); }
});

test('an admin can ask Dodo how a payment stands', async () => {
  const { t, dodo, buy } = await shop();
  try {
    const { ref, session } = await buy();
    dodo.pay(session);
    assert.equal((await t.call('POST', `/api/admin/payments/${ref}/sync`)).status, 403);
    const admin = t.client();
    await admin('POST', '/api/signup', { email: ADMIN, password: 'longpassword1' });
    t.verify(ADMIN);
    assert.deepEqual((await admin('POST', `/api/admin/payments/${ref}/sync`)).data, { status: 'paid', refund_state: null, dispute_state: null });
    const seen = (await admin('GET', '/api/admin/workspaces/1')).data.payments[0];
    assert.equal(seen.provider, 'dodo');
    assert.ok(seen.provider_payment_id);
    dodo.breakNext({ status: 401, body: { code: 'API_KEY_EXPIRED', message: 'This API key expired on 2026-01-01' } });
    const r = await admin('POST', `/api/admin/payments/${ref}/sync`);
    assert.equal(r.status, 502);
    assert.match(r.data.error, /API key expired/, 'admins do see the real reason');
  } finally { await t.close(); }
});
