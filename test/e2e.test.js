// End to end through HTTP with the outbox provider: nothing leaves the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleSes } from '../src/webhooks.js';
import { setup, readyAccount } from './helpers.js';
import { loadConfig } from '../src/config.js';

test('full flow: import with consent, send, track, unsubscribe', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    const csv = 'email,name\nasha@example.in,Asha Rao\nravi@gmial.com,Ravi\nx@mailinator.com,\nmeera@example.in,Meera\nASHA@example.in,dup\n';
    assert.equal((await t.call('POST', '/api/contacts/import', { csv, consent_source: 'Checkout opt-in box', attested: false })).status, 400);
    const imp = await t.call('POST', '/api/contacts/import', { csv, consent_source: 'Checkout opt-in box', attested: true });
    assert.equal(imp.data.added, 2);
    assert.deepEqual(imp.data.skipped.map((s) => s.reason).sort(), ['disposable', 'duplicate', 'typo']);

    const c = await t.call('POST', '/api/campaigns', { name: 'Diwali', subject: 'Diwali boxes are back', body_md: 'Hi {{first_name}},\n\n[button: Order](https://ashasbakery.in/diwali)' });
    assert.equal(c.status, 200);
    const sent = await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    assert.equal(sent.data.queued, 2);
    await t.drain();
    const mails = t.emls();
    assert.equal(mails.length, 2);
    const raw = mails.find((m) => m.includes('To: asha@example.in'));
    assert.match(raw, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
    const body = t.html(raw);
    assert.match(body, /Hi Asha,/);
    assert.match(body, /12 MG Road/);
    assert.doesNotMatch(body, /ashasbakery\.in\/diwali/, 'links are rewritten for tracking');

    // Click and open tracking; the redirect target comes from our database.
    const click = body.match(/href="(http[^"]+\/t\/c\/[^"]+)"/)[1];
    const r = await t.call('GET', new URL(click).pathname);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), 'https://ashasbakery.in/diwali');
    assert.equal((await t.call('GET', '/t/c/eyJtIjoxLCJsIjo5OX0.forged')).status, 404);
    const pixel = body.match(/src="(http[^"]+\/t\/o\/[^"]+)"/)[1];
    assert.equal((await t.call('GET', new URL(pixel).pathname)).status, 200);

    // One-click unsubscribe, as Gmail sends it.
    const unsub = raw.match(/^List-Unsubscribe: <([^>]+)>/m)[1];
    assert.equal((await t.call('GET', new URL(unsub).pathname)).status, 200);
    const u = await t.call('POST', new URL(unsub).pathname, 'List-Unsubscribe=One-Click', { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(u.status, 200);
    const stats = (await t.call('GET', `/api/campaigns/${c.data.id}`)).data.stats;
    assert.deepEqual([stats.sent, stats.clicked, stats.opened, stats.unsubscribed], [2, 1, 1, 1]);

    // A later import cannot bring an unsubscribed address back.
    const again = await t.call('POST', '/api/contacts/import', { csv: 'email\nasha@example.in\n', consent_source: 'Checkout opt-in box', attested: true });
    assert.equal(again.data.added, 0);
    assert.equal(again.data.skipped[0].reason, 'suppressed');
    const log = t.app.db.prepare('SELECT action FROM consent_log ORDER BY id').all().map((x) => x.action);
    assert.deepEqual(log, ['import', 'import', 'unsubscribed']);
  } finally { t.close(); }
});

test('checks before sending: postal address, quota, misleading subject, own-address tests', async () => {
  const t = await setup({ defaultMonthlyQuota: 3 });
  try {
    await t.call('POST', '/api/signup', { email: 'owner@shop.in', password: 'longpassword1' });
    t.verify('owner@shop.in');
    await t.call('POST', '/api/contacts/import', { csv: 'email\na@example.in\nb@example.in\nc@example.in\nd@example.in\n', consent_source: 'Store sign-up sheet', attested: true });
    const c = await t.call('POST', '/api/campaigns', { name: 'x', subject: 'Re: your order', body_md: 'hello' });
    let r = await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    assert.equal(r.status, 422);
    assert.ok(r.data.problems.some((p) => /postal address/.test(p)));
    assert.ok(r.data.problems.some((p) => /reply or forward/.test(p)));
    await t.call('PUT', '/api/workspace', { from_email: 'news@shop.in', postal_address: 'Pune' });
    await t.call('PUT', `/api/campaigns/${c.data.id}`, { subject: 'Your order update' });
    r = await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    assert.equal(r.status, 422, 'not approved by review yet');
    assert.ok(r.data.problems.some((p) => /Apply to send/.test(p)));
    t.approve('owner@shop.in');
    r = await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    assert.equal(r.status, 402, 'four emails do not fit in a quota of three');
    r = await t.call('POST', `/api/campaigns/${c.data.id}/test`);
    assert.equal(r.data.to, 'owner@shop.in');
    assert.match(t.emls()[0], /Subject: \[Test\] Your order update/);
    assert.equal((await t.call('GET', '/api/contacts')).status, 200);
    assert.equal((await t.call('PUT', '/api/workspace', {}, { origin: 'https://evil.example' })).status, 403);
  } finally { t.close(); }
});

test('new contacts go out in waves, and high bounces pause then block', async () => {
  const t = await setup({ firstStage: 5, secondStagePct: 50, batchSize: 100, limits: { ...loadConfig({}).limits, pauseBounceMin: 2, blockBounceMin: 4 } });
  try {
    await readyAccount(t);
    const csv = 'email\n' + Array.from({ length: 25 }, (_, i) => `p${i}@example.in`).join('\n');
    await t.call('POST', '/api/contacts/import', { csv, consent_source: 'Event sign-up list', attested: true });
    const c = await t.call('POST', '/api/campaigns', { name: 'w', subject: 'Workshop on Saturday', body_md: 'Join us' });
    const s = await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    assert.deepEqual(s.data.stages, [5, 10, 10]);
    await t.app.sender.tick();
    assert.equal(t.emls().length, 5, 'only the first wave goes before the brakes are checked');

    // Two hard bounces out of five sent (40%) through the signed webhook.
    const ids = t.app.db.prepare("SELECT provider_id FROM messages WHERE status='sent' LIMIT 2").all();
    for (const { provider_id } of ids) {
      const body = JSON.stringify({ type: 'bounce', provider_id });
      const sig = createHmac('sha256', 'hook').update(body).digest('hex');
      assert.equal((await t.call('POST', '/webhooks/generic', body, { 'x-signature': sig })).status, 200);
    }
    assert.equal((await t.call('POST', '/webhooks/generic', '{"type":"bounce","provider_id":"x"}', { 'x-signature': 'bad' })).status, 403);
    await t.app.sender.tick();
    let camp = (await t.call('GET', `/api/campaigns/${c.data.id}`)).data;
    assert.equal(camp.status, 'paused');
    assert.match(camp.status_reason, /Paused automatically/);
    assert.equal(t.emls().length, 5);

    // Resuming with an even worse list blocks the account.
    const more = t.app.db.prepare("SELECT provider_id FROM messages WHERE status='sent' AND bounced_at IS NULL LIMIT 2").all();
    for (const { provider_id } of more) {
      const body = JSON.stringify({ type: 'bounce', provider_id });
      await t.call('POST', '/webhooks/generic', body, { 'x-signature': createHmac('sha256', 'hook').update(body).digest('hex') });
    }
    await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    await t.app.sender.tick();
    camp = (await t.call('GET', `/api/campaigns/${c.data.id}`)).data;
    assert.equal(camp.status, 'stopped');
    assert.equal((await t.call('GET', '/api/me')).data.workspace.status, 'blocked');
    assert.equal(t.app.db.prepare("SELECT COUNT(*) n FROM contacts WHERE status='bounced'").get().n, 4);
  } finally { t.close(); }
});

test('sign-up form uses double opt-in', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    const formUrl = new URL((await t.call('GET', '/api/me')).data.signupFormUrl).pathname;
    assert.equal((await t.call('GET', formUrl)).status, 200);
    const r = await t.call('POST', formUrl, 'name=Kiran&email=kiran%40example.in', { 'content-type': 'application/x-www-form-urlencoded' });
    assert.match(r.data, /Check your inbox/);
    assert.equal(t.app.db.prepare("SELECT status FROM contacts WHERE email='kiran@example.in'").get().status, 'pending');
    const mail = t.emls()[0];
    assert.match(mail, /Subject: Confirm your subscription/);
    const link = t.html(mail).match(/href="(http[^"]+\/confirm\/[^"]+)"/)[1];
    assert.match((await t.call('GET', new URL(link).pathname)).data, /You're subscribed/);
    assert.equal(t.app.db.prepare("SELECT status FROM contacts WHERE email='kiran@example.in'").get().status, 'subscribed');
    // Honeypot field catches bots.
    await t.call('POST', formUrl, 'email=bot%40example.in&website=spam', { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(t.app.db.prepare("SELECT COUNT(*) n FROM contacts WHERE email='bot@example.in'").get().n, 0);
  } finally { t.close(); }
});

test('SES feedback via SNS: complaints suppress, soft bounces are ignored, bad signatures refused', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    await t.call('POST', '/api/contacts/import', { csv: 'email\nz@example.in\n', consent_source: 'Newsletter box', attested: true });
    const c = await t.call('POST', '/api/campaigns', { name: 'n', subject: 'Monthly news', body_md: 'News' });
    await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    await t.drain();
    const pid = t.app.db.prepare('SELECT provider_id FROM messages').get().provider_id;
    const TopicArn = 'arn:aws:sns:ap-south-1:111122223333:ses-events';
    const note = (ev) => JSON.stringify({ Type: 'Notification', TopicArn, Message: JSON.stringify(ev) });
    const ok = { verify: async () => true, topics: [TopicArn] };
    // Amazon signs every customer's topics with the same key, so a good signature is not enough.
    const forged = note({ eventType: 'Complaint', mail: { messageId: pid }, complaint: { complainedRecipients: [{ emailAddress: 'z@example.in' }] } });
    assert.equal((await handleSes(t.app.db, forged, { ...ok, topics: ['arn:aws:sns:ap-south-1:111122223333:other'] })).status, 403);
    assert.equal((await handleSes(t.app.db, forged, { verify: ok.verify })).status, 403, 'no topic set up means no reports accepted');
    let r = await handleSes(t.app.db, note({ eventType: 'Bounce', mail: { messageId: pid }, bounce: { bounceType: 'Transient', bouncedRecipients: [{ emailAddress: 'z@example.in' }] } }), ok);
    assert.equal(r.body.ignored, 'soft bounce');
    r = await handleSes(t.app.db, note({ eventType: 'Complaint', mail: { messageId: pid }, complaint: { complainedRecipients: [{ emailAddress: 'z@example.in' }] } }), ok);
    assert.equal(r.body.applied, 'complaint');
    assert.equal(t.app.db.prepare("SELECT status FROM contacts WHERE email='z@example.in'").get().status, 'complained');
    const bad = await t.call('POST', '/webhooks/ses', JSON.stringify({ Type: 'Notification', SigningCertURL: 'https://evil.example/cert.pem', Signature: 'x' }));
    assert.equal(bad.status, 403);
  } finally { t.close(); }
});
