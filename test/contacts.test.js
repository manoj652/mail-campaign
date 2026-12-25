// The audience: imports, the public sign-up form, opting out, erasing, and proving that a sending domain is yours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, readyAccount, draftFor } from './helpers.js';
import { parseCsv } from '../src/validate.js';
import { buildMime } from '../src/mime.js';

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const importing = (t, csv, over = {}) => t.call('POST', '/api/contacts/import', { csv, consent_source: 'Checkout opt-in box', attested: true, ...over });
const statusOf = (t, email) => t.app.db.prepare('SELECT status FROM contacts WHERE email=?').get(email)?.status;
const formOf = async (t) => new URL((await t.call('GET', '/api/me')).data.signupFormUrl).pathname;
const linkIn = (t, raw, kind) => new RegExp(`${t.origin}(/${kind}/[\\w.-]+)`).exec(t.html(raw))[1];

test('importing: a big file, tags, and a report of what was left out', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    const rows = Array.from({ length: 5000 }, (_, i) => `person${i}@example.in,Person ${i}`);
    let r = await importing(t, `Email,Name\n${rows.join('\n')}\n${'bad-address,x\n'.repeat(300)}`, { tag: 'Diwali 2026!' });
    assert.deepEqual([r.data.added, r.data.updated, r.data.skippedTotal, r.data.skipped.length], [5000, 0, 300, 200]);
    assert.equal(r.data.skipped[0].line, 5002, 'the line number in the file');
    r = await importing(t, 'email\nperson1@example.in\nperson2@example.in\n', { tag: 'vip' });
    assert.deepEqual([r.data.added, r.data.updated], [0, 2]);
    assert.equal(t.app.db.prepare("SELECT tags FROM contacts WHERE email='person1@example.in'").get().tags, 'diwali2026,vip');
    const page = (await t.call('GET', '/api/contacts?q=person49&page=0')).data;
    assert.deepEqual([page.rows.length, page.more, page.counts.subscribed], [100, true, 5000]);
    assert.equal((await t.call('GET', '/api/contacts?q=person49&page=1')).data.rows.length, 11);
    // Signs that mean something in a search pattern are taken as they are, and odd page numbers do no harm.
    assert.equal((await t.call('GET', '/api/contacts?q=%25')).data.rows.length, 0);
    for (const p of ['-1', 'abc', '1e99', '0.5']) assert.equal((await t.call('GET', `/api/contacts?page=${p}`)).status, 200, p);

    assert.equal((await importing(t, 'name\nAsha\n')).status, 400);
    assert.equal((await importing(t, '')).status, 400);
    const big = await importing(t, 'x'.repeat(5_100_000));
    assert.equal(big.status, 413);
    assert.match(big.data.error, /5 MB at most/);
  } finally { await t.close(); }
});

test('importing: the date someone agreed is read the way it is written in India', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    const dates = { a: '05/04/2024', b: '25-12-2024', c: '2024-05-01', d: '12/25/2024', e: '31/02/2024', f: '01/01/2090', g: 'last year', h: '' };
    await importing(t, `email,consent_at\n${Object.entries(dates).map(([k, v]) => `${k}@example.in,${v}`).join('\n')}`);
    const at = Object.fromEntries(t.app.db.prepare("SELECT substr(email,1,1) k, substr(consent_at,1,10) d FROM contacts WHERE email LIKE '_@example.in'").all().map((r) => [r.k, r.d]));
    const today = new Date().toISOString().slice(0, 10); // for dates that can't be right
    assert.deepEqual(at, { a: '2024-04-05', b: '2024-12-25', c: '2024-05-01', d: '2024-12-25', e: today, f: today, g: today, h: today });
  } finally { await t.close(); }
});

test('importing: columns are found however they are written, and the unused ones are named', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    const r = await importing(t, 'City,E-Mail Address,First_Name,Consent Date\nPune,meera@example.in,Meera,05/04/2024\n');
    assert.deepEqual([r.data.added, r.data.unused], [1, ['city']]);
    const { name, consent_at } = t.app.db.prepare("SELECT name, consent_at FROM contacts WHERE email='meera@example.in'").get();
    assert.deepEqual([name, consent_at.slice(0, 10)], ['Meera', '2024-04-05']);
    assert.deepEqual((await importing(t, 'email\nravi@example.in\n')).data.unused, []);
  } finally { await t.close(); }
});

test('CSV: the separator is the one used in the first line', () => {
  assert.deepEqual(parseCsv('email,name\na@x.in,"Rao; Asha"\nb@x.in,Rao; Ravi\n'), [{ email: 'a@x.in', name: 'Rao; Asha' }, { email: 'b@x.in', name: 'Rao; Ravi' }]);
  assert.deepEqual(parseCsv('email\tname\na@x.in\tAsha, R\n'), [{ email: 'a@x.in', name: 'Asha, R' }]);
});

test('the form works only for approved senders, and sends each person one link', async () => {
  const t = await setup();
  try {
    await readyAccount(t, { approve: false });
    const form = await formOf(t), join = (body, headers = {}) => t.client()('POST', form, body, { ...FORM, ...headers });
    assert.equal((await t.call('GET', form)).status, 403, 'otherwise anyone could use us to mail strangers');
    assert.equal((await join('email=kiran%40example.in')).status, 403);
    t.approve('owner@ashasbakery.in');
    const page = await t.call('GET', form);
    assert.doesNotMatch(page.headers.get('content-security-policy'), /frame-ancestors/, 'may be shown inside the sender\'s own website');
    assert.match((await join('email=kiran%40gmial.com')).data, /Did you mean kiran@gmail\.com\?/);
    for (let i = 0; i < 3; i++) assert.match((await join('email=kiran%40example.in&name=Kiran', { origin: 'https://ashasbakery.in' })).data, /Check your inbox/);
    assert.equal(t.emls().length, 1, 'pressing the button again does not send more');
    assert.equal(statusOf(t, 'kiran@example.in'), 'pending');
    assert.equal((await t.call('GET', '/f/made.up')).status, 404);

    // A person who is already subscribed sees the same page, so the form does not tell who is on the list.
    await importing(t, 'email\nasha@example.in\n');
    assert.match((await join('email=asha%40example.in')).data, /Check your inbox/);
    assert.equal(t.emls().length, 1);
    for (let i = 0; i < 40; i++) await join(`email=p${i}%40example.in`);
    assert.equal((await join('email=last%40example.in')).status, 429);
  } finally { await t.close(); }
});

test('an opt-out is lifted only by the person, by clicking the link in a new confirmation', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    const form = await formOf(t), join = () => t.client()('POST', form, 'email=asha%40example.in', FORM);
    const id = await draftFor(t, ['asha@example.in']);
    await t.call('POST', `/api/campaigns/${id}/send`);
    await t.drain();
    const unsubscribe = linkIn(t, t.emls()[0], 'u');
    await t.client()('POST', unsubscribe, 'List-Unsubscribe=One-Click', FORM);
    assert.equal(statusOf(t, 'asha@example.in'), 'unsubscribed');
    assert.match((await t.call('GET', unsubscribe)).data, /already unsubscribed/);

    await join(); // could be anybody
    assert.equal((await importing(t, 'email\nasha@example.in\n')).data.skipped[0].reason, 'suppressed');
    const confirm = linkIn(t, t.emls().at(-1), 'confirm');
    assert.match((await t.call('GET', confirm)).data, /You're subscribed/);
    assert.equal(statusOf(t, 'asha@example.in'), 'subscribed');
    assert.match((await t.call('GET', confirm)).data, /You're subscribed/, 'mail scanners open links too');

    // Opting out again beats the old confirmation link.
    await t.client()('POST', unsubscribe, 'List-Unsubscribe=One-Click', FORM);
    assert.equal((await t.call('GET', confirm)).status, 410);
    assert.equal(statusOf(t, 'asha@example.in'), 'unsubscribed');
  } finally { await t.close(); }
});

test('erasing a person removes who they are and keeps them off the list', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    const id = await draftFor(t, ['asha@example.in', 'ravi@example.in']);
    await t.call('POST', `/api/campaigns/${id}/send`);
    await t.drain();
    const unsubscribe = linkIn(t, t.emls().find((m) => /To: asha/.test(m)), 'u');
    const c = t.app.db.prepare("SELECT id FROM contacts WHERE email='asha@example.in'").get();
    const stranger = t.client();
    await stranger('POST', '/api/signup', { email: 'x@else.in', password: 'longpassword1' });
    assert.equal((await stranger('DELETE', `/api/contacts/${c.id}`)).status, 404);
    assert.equal((await stranger('POST', `/api/contacts/${c.id}/unsubscribe`)).status, 404);
    assert.equal((await t.call('DELETE', `/api/contacts/${c.id}`)).status, 200);
    assert.equal((await t.call('DELETE', `/api/contacts/${c.id}`)).status, 404);
    assert.equal((await t.call('GET', '/api/contacts')).data.rows.length, 1);
    assert.doesNotMatch(JSON.stringify(t.app.db.prepare('SELECT * FROM contacts').all()), /asha@/);
    assert.equal((await t.call('GET', `/api/campaigns/${id}`)).data.stats.sent, 2, 'the numbers stay');
    assert.equal((await importing(t, 'email\nasha@example.in\n')).data.skipped[0].reason, 'suppressed');
    const page = (await t.call('GET', unsubscribe)).data;
    assert.match(page, /already unsubscribed/);
    assert.doesNotMatch(page, /erased-/);
  } finally { await t.close(); }
});

test('a sending domain has to be proven, and the proof does not move to another domain', async () => {
  let records = {};
  const missing = () => Promise.reject(Object.assign(new Error('no'), { code: 'ENOTFOUND' }));
  const resolver = { resolveTxt: async (n) => records[n] || missing(), resolveCname: async (n) => (/^k1\._domainkey\./.test(n) ? ['k1.dkim.amazonses.com'] : missing()) };
  const t = await setup({ resolver });
  try {
    await readyAccount(t);
    const check = (b = { dkim_selectors: 'k1' }) => t.call('POST', '/api/workspace/check-domain', b), verified = async () => (await t.call('GET', '/api/me')).data.workspace.domain_verified;
    const record = (await t.call('GET', '/api/workspace/domain-record')).data;
    assert.equal(record.name, '_sender-verify.ashasbakery.in');
    const all = { 'ashasbakery.in': [['v=spf1 include:amazonses.com -all']], '_dmarc.ashasbakery.in': [['v=DMARC1; p=none']] };
    records = all;
    let r = await check();
    assert.deepEqual([r.data.ok, r.data.owner.found, r.data.owner.value], [false, false, record.value]);
    records = { ...all, [record.name]: [[record.value]] };
    assert.equal((await check({ dkim_selectors: 'k1._domainkey.ashasbakery.in' })).data.ok, true, 'the whole record name works too');
    assert.equal(await verified(), 1);
    assert.match((await check({ dkim_selectors: '<script>' })).data.error, /is not a DKIM selector/);

    await t.call('PUT', '/api/workspace', { from_email: 'offers@ashasbakery.in' });
    assert.equal(await verified(), 1, 'another mailbox on the same domain is fine');
    await t.call('PUT', '/api/workspace', { from_email: '' });
    await t.call('PUT', '/api/workspace', { from_email: 'news@bigbank.in' });
    assert.equal(await verified(), 0);
    assert.equal((await t.call('PUT', '/api/workspace', { from_email: 'not an address' })).status, 400);
    assert.equal((await t.call('PUT', '/api/workspace', { reply_to: 'x@y' })).status, 400);
  } finally { await t.close(); }
});

test('headers: long subjects, names with commas, and nothing smuggled in', () => {
  const head = (over) => buildMime({ fromEmail: 'n@s.in', to: 'a@x.in', subject: 'Hi', html: 'x', text: 'x', ...over }).raw.split('\r\n\r\n')[0];
  assert.match(head({ fromName: 'Asha, Ravi & Co. "Best"' }), /^From: "Asha, Ravi & Co\. \\"Best\\"" <n@s\.in>$/m);
  const subject = 'दिवाली '.repeat(20), lines = /^Subject: ([\s\S]*?)\r\n(?! )/m.exec(head({ subject }))[1].split('\r\n ');
  assert.ok(lines.length > 1 && lines.every((l) => l.length <= 75));
  assert.equal(lines.map((l) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(l)[1], 'base64').toString()).join(''), subject);
  assert.doesNotMatch(head({ fromName: 'A\r\nBcc: x@y.in', replyTo: 'r@s.in\r\nBcc: z@y.in' }), /^Bcc:/m);
  assert.doesNotMatch(head({}), /List-Unsubscribe/, 'account notices have nothing to unsubscribe from');
});
