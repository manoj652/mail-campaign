// The send queue when things go wrong: outages, refusals, crashes, plans that end, and changes while a campaign is running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, readyAccount, draftFor } from './helpers.js';
import { createSender } from '../src/sender.js';
import { sesProvider } from '../src/providers/index.js';

const MIN = 60_000;
const people = (n, at = 'example.in') => Array.from({ length: n }, (_, i) => `p${i}@${at}`);
const fails = (kind, message = 'no') => { throw Object.assign(new Error(message), { kind }); };

// A running campaign, a clock we can move, and a mail service that does what `answer(message, nth try)` says.
async function running(answer, { to = people(1), config = {}, ...draft } = {}) {
  const t = await setup({ sendConcurrency: 1, ...config }), got = [];
  await readyAccount(t);
  const id = await draftFor(t, to, draft);
  let clock = Date.now(), tries = 0;
  const provider = { name: 'outbox', send: async (m) => { tries++; await answer(m, tries); got.push(m.to); return { id: `sent-${tries}` }; } };
  const s = createSender({ db: t.app.db, config: t.config, provider, now: () => clock });
  s.start(1, id);
  const camp = () => t.app.db.prepare('SELECT * FROM campaigns WHERE id=?').get(id);
  const count = () => Object.fromEntries(t.app.db.prepare('SELECT status, COUNT(*) n FROM messages WHERE campaign_id=? GROUP BY status').all(id).map((r) => [r.status, r.n]));
  return { t, s, id, got, camp, count, tries: () => tries, later: (ms) => { clock += ms; }, one: () => t.app.db.prepare('SELECT * FROM messages WHERE campaign_id=?').get(id) };
}

test('an outage delays a campaign and loses nothing', async () => {
  let down = true;
  const r = await running(() => { if (down) fails('busy', 'SES 503'); }, { to: people(3) });
  try {
    await r.s.tick();
    assert.equal(r.tries(), 1, 'one failure is enough to stop trying');
    assert.deepEqual(r.count(), { queued: 3 });
    assert.deepEqual(await r.s.tick(), { waiting: true });
    // Tries again after 2, 4, 8 seconds and so on, but never waits longer than five minutes.
    for (let i = 0; i < 12; i++) { r.later(5 * MIN); await r.s.tick(); }
    assert.equal(r.tries(), 13);
    assert.equal(r.camp().status, 'sending');
    assert.match(r.camp().status_reason, /Delayed by a problem with our mail service/);
    down = false; r.later(5 * MIN);
    await r.s.tick(); await r.s.tick();
    assert.deepEqual(r.count(), { sent: 3 });
    assert.deepEqual([r.camp().status, r.camp().status_reason], ['sent', null]);
    assert.equal(new Set(r.got).size, 3);
  } finally { await r.t.close(); }
});

test('a full mailbox is tried again later, five times at most', async () => {
  const r = await running(() => fails('later', '452 mailbox full'));
  try {
    for (const wait of [5, 15, 45, 135]) {
      await r.s.tick();
      assert.equal(r.one().status, 'queued');
      r.later((wait - 1) * MIN); await r.s.tick();
      const before = r.tries(); r.later(MIN);
      assert.equal(r.one().attempts, before, `waits ${wait} minutes`);
    }
    await r.s.tick();
    assert.deepEqual([r.tries(), r.one().status, r.one().error], [5, 'failed', '452 mailbox full']);
    await r.s.tick();
    assert.equal(r.camp().status, 'sent');
  } finally { await r.t.close(); }
});

test('nobody gets an email twice: a broken connection or a crash is never followed by a second try', async () => {
  const r = await running((m, n) => { if (n === 1) fails('unsure', 'socket hang up'); }, { to: people(3) });
  try {
    await r.s.tick();
    r.later(MIN);
    // The app was killed while this one was on its way.
    r.t.app.db.prepare("UPDATE messages SET status='sending', claimed_at=? WHERE id=(SELECT MAX(id) FROM messages)").run(Date.now());
    for (let i = 0; i < 3; i++) await r.s.tick();
    assert.deepEqual(r.count(), { failed: 1, sending: 1, sent: 1 });
    assert.equal(r.camp().status, 'sending', 'not finished while one is unaccounted for');
    r.later(10 * MIN);
    await r.s.tick(); await r.s.tick();
    assert.deepEqual(r.count(), { failed: 2, sent: 1 });
    assert.equal(r.tries(), 2);
    assert.equal(r.camp().status, 'sent');
    assert.ok(r.t.app.db.prepare("SELECT error FROM messages WHERE status='failed'").all().every((m) => /may or may not have arrived/.test(m.error)));
  } finally { await r.t.close(); }
});

test('ten refusals in a row pause the campaign, and those people get one more chance', async () => {
  let wrong = true;
  const r = await running(() => { if (wrong) fails('refused', 'SES 400 MessageRejected: Email address is not verified'); }, { to: people(15) });
  try {
    await r.s.tick();
    assert.equal(r.tries(), 10);
    assert.equal(r.camp().status, 'paused');
    assert.match(r.camp().status_reason, /refused 10 emails in a row.*Email address is not verified/);
    assert.deepEqual(r.count(), { queued: 15 });
    wrong = false;
    r.s.start(1, r.id);
    await r.s.tick(); await r.s.tick();
    assert.deepEqual(r.count(), { sent: 15 });
  } finally { await r.t.close(); }
});

test('single refusals only cost that one email', async () => {
  const r = await running((m, n) => { if (n % 3 === 0) fails('refused', '550 no such user'); }, { to: people(12) });
  try {
    await r.s.tick(); await r.s.tick();
    assert.deepEqual(r.count(), { failed: 4, sent: 8 });
    assert.equal(r.camp().status, 'sent');
  } finally { await r.t.close(); }
});

test('several emails go at once, never more than allowed, each to a different person', async () => {
  let now = 0, most = 0;
  const r = await running(async () => { most = Math.max(most, ++now); await new Promise((ok) => setTimeout(ok, 5)); now--; }, { to: people(40), config: { sendConcurrency: 4, batchSize: 15 } });
  try {
    const first = r.s.tick();
    assert.deepEqual(await r.s.tick(), { busy: true }, 'one pass at a time');
    assert.deepEqual(await first, { sent: 15 });
    for (let i = 0; i < 3; i++) await r.s.tick();
    assert.equal(most, 4);
    assert.equal(new Set(r.got).size, 40);
    assert.equal(r.got.length, 40);
    assert.equal(r.camp().status, 'sent');
  } finally { await r.t.close(); }
});

test('things that change while a campaign runs stop it before the next batch', async () => {
  const r = await running(() => {}, { to: people(8), config: { batchSize: 1 } });
  const db = r.t.app.db, next = async () => { await r.s.tick(); return r.camp(); };
  try {
    assert.equal((await next()).status, 'sending');
    const cases = [
      ["UPDATE workspaces SET period_end=datetime('now','-1 minute')", /Your plan has ended.*Then press Resume/, 'UPDATE workspaces SET period_end=NULL'],
      ['UPDATE workspaces SET monthly_quota=1', /no emails left/, 'UPDATE workspaces SET monthly_quota=1000'],
      ["UPDATE workspaces SET review_status='rejected', review_note='Complaints'", /not approved: Complaints/, "UPDATE workspaces SET review_status='approved'"],
      ["UPDATE workspaces SET postal_address=''", /postal address/, "UPDATE workspaces SET postal_address='Pune'"],
    ];
    for (const [break_, why, repair] of cases) {
      db.exec(break_);
      const c = await next();
      assert.equal(c.status, 'paused', break_);
      assert.match(c.status_reason, why);
      assert.throws(() => r.s.start(1, r.id), (e) => [402, 422].includes(e.status), 'Resume makes the same checks');
      db.exec(repair);
      r.s.start(1, r.id);
    }
    assert.equal(r.tries(), 1, 'nothing was sent in between');
    // Someone who opts out after the start is left out. The order is random, so pick two who are still waiting.
    const [gone, dead] = people(8).filter((p) => !r.got.includes(p));
    db.prepare("UPDATE contacts SET status='unsubscribed' WHERE email=?").run(gone);
    db.prepare("INSERT INTO suppressions (workspace_id, email, reason) VALUES (1,?,'bounced')").run(dead);
    for (let i = 0; i < 12; i++) await r.s.tick();
    assert.deepEqual(r.count(), { sent: 6, skipped: 2 });
    assert.ok(!r.got.includes(gone) && !r.got.includes(dead));
    assert.equal(r.camp().status, 'sent');
  } finally { await r.t.close(); }
});

test('pausing works in the middle of a batch', async () => {
  const r = await running((m, n) => { if (n === 3) r.t.app.db.prepare("UPDATE campaigns SET status='paused' WHERE id=?").run(r.id); }, { to: people(10) });
  try {
    await r.s.tick();
    assert.deepEqual(r.count(), { queued: 7, sent: 3 }, 'the one on its way finishes, no other starts');
  } finally { await r.t.close(); }
});

test('two campaigns share one allowance, and one broken campaign does not hold up the other', async () => {
  const t = await setup({ defaultMonthlyQuota: 5 });
  try {
    await readyAccount(t);
    const a = await draftFor(t, people(3)), b = await draftFor(t, people(3), { subject: 'Second one' });
    assert.equal((await t.call('POST', `/api/campaigns/${a}/send`)).status, 200);
    const r = await t.call('POST', `/api/campaigns/${b}/send`);
    assert.equal(r.status, 402);
    assert.match(r.data.error, /needs 3 emails but your plan has 2 left/);
    t.app.db.prepare('UPDATE workspaces SET monthly_quota=100').run();
    assert.equal((await t.call('POST', `/api/campaigns/${b}/send`)).status, 200);
    // The first campaign fails in a way nobody planned for: one of its contacts is gone from the database.
    t.app.db.exec('PRAGMA foreign_keys=OFF; DELETE FROM messages WHERE contact_id=1 AND campaign_id=2; DELETE FROM contacts WHERE id=1');
    await t.drain();
    assert.equal(t.app.db.prepare('SELECT status FROM campaigns WHERE id=?').get(b).status, 'sent');
  } finally { await t.close(); }
});

test('names from outside cannot put links into an email', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    await t.call('POST', '/api/contacts/import', { csv: 'email,name\na@example.in,"[Free gift](https://evil.example) Asha"\n', consent_source: 'Checkout opt-in box', attested: true });
    const c = await t.call('POST', '/api/campaigns', { subject: 'Hi {{name}}', body_md: 'Hello {{name}} at {{email}}' });
    await t.call('POST', `/api/campaigns/${c.data.id}/send`);
    await t.drain();
    const body = t.html(t.emls()[0]);
    assert.doesNotMatch(body, /href="[^"]*evil/);
    assert.match(body, /Hello Free gift https:\/\/evil\.example Asha at a@example\.in/);
  } finally { await t.close(); }
});

test('SES: what each answer means for the email', async () => {
  const kind = async (answer) => { try { await sesProvider({ region: 'x', accessKeyId: 'a', secretAccessKey: 'b' }, async () => answer()).send({ raw: 'x', from: 'a@b.in', to: 'c@d.in' }); } catch (e) { return e.kind; } return 'sent'; };
  const says = (status, type = '') => () => new Response('{"message":"m"}', { status, headers: type ? { 'x-amzn-errortype': `${type}:http://internal.amazon.com/` } : {} });
  const net = (code) => () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code } }); };
  assert.equal(await kind(says(400, 'MessageRejected')), 'refused');
  assert.equal(await kind(says(400, 'BadRequestException')), 'refused');
  for (const a of [says(429, 'TooManyRequestsException'), says(403, 'InvalidClientTokenId'), says(500), says(400, 'SendingPausedException'), says(400, 'AccountSuspendedException'), net('ECONNREFUSED'), net('ENOTFOUND')]) assert.equal(await kind(a), 'busy');
  for (const a of [net('ECONNRESET'), net('UND_ERR_SOCKET'), () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); }]) assert.equal(await kind(a), 'unsure');
});
