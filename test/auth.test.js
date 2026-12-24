// Accounts: confirming an address, passwords, sessions, and the limits on guessing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync, randomBytes } from 'node:crypto';
import { setup, readyAccount } from './helpers.js';

const OWNER = { email: 'owner@shop.in', password: 'longpassword1' };
const linkIn = (t, raw, kind) => new RegExp(`${t.origin}/app#${kind}/([\\w-]+)`).exec(t.html(raw))?.[1];
const mailAbout = (t, subject) => t.waitFor(() => t.mails().filter((m) => m.includes(`Subject: ${subject}`)).at(-1));

test('a new account confirms its address with the link we email', async () => {
  const t = await setup();
  try {
    await t.call('POST', '/api/signup', OWNER);
    assert.equal((await t.call('GET', '/api/me')).data.verified, false);
    const token = linkIn(t, await mailAbout(t, 'Confirm your email for Dakbox'), 'verify');

    // Someone who signs up with your address can't have you confirm it for them.
    assert.equal((await t.client()('POST', '/api/verify-email', { token })).status, 401);
    const other = t.client();
    await other('POST', '/api/signup', { email: 'other@shop.in', password: 'longpassword1' });
    assert.equal((await other('POST', '/api/verify-email', { token })).status, 403);

    assert.equal((await t.call('POST', '/api/verify-email', { token: 'made-up' })).status, 400);
    assert.equal((await t.call('POST', '/api/verify-email', { token })).status, 200);
    assert.equal((await t.call('GET', '/api/me')).data.verified, true);
    assert.equal((await t.call('POST', '/api/verify-email', { token })).status, 200, 'clicking it again does no harm');
    assert.equal(t.app.db.prepare("SELECT COUNT(*) n FROM auth_tokens WHERE kind='verify'").get().n, 1, "only the other account's link is left");
  } finally { await t.close(); }
});

test('without a confirmed address: no application, no test emails, no paid AI drafts', async () => {
  const drafts = [], aiClient = { beta: { messages: { create: async (r) => { drafts.push(r); return { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"subject":"s","preheader":"p","body_md":"b","subject_alternatives":[]}' }] }; } } } };
  const t = await setup({ aiClient });
  try {
    await t.call('POST', '/api/signup', OWNER);
    await t.call('PUT', '/api/workspace', { from_email: 'news@shop.in', postal_address: 'Pune' });
    const c = await t.call('POST', '/api/campaigns', { subject: 'Hello there', body_md: 'Hi' });
    for (const [method, path, body] of [['PUT', '/api/workspace/application', {}], ['POST', `/api/campaigns/${c.data.id}/test`], ['POST', '/api/ai/draft', { brief: 'x' }]]) {
      const r = await t.call(method, path, body);
      assert.equal(r.status, 403, path);
      assert.match(r.data.error, /Confirm your email address first/);
    }
    assert.equal(drafts.length, 0);
    for (let i = 0; i < 5; i++) assert.equal((await t.call('POST', '/api/verify-email/resend')).status, 200);
    assert.equal((await t.call('POST', '/api/verify-email/resend')).status, 429);
    t.verify(OWNER.email);
    assert.equal((await t.call('POST', '/api/ai/draft', { brief: 'x' })).data.subject, 's');
  } finally { await t.close(); }
});

test('a forgotten password: one working link, and everyone else is signed out', async () => {
  const t = await setup();
  try {
    await t.call('POST', '/api/signup', OWNER);
    const stranger = t.client(), forgot = (email) => stranger('POST', '/api/password/forgot', { email });
    assert.deepEqual((await forgot('nobody@shop.in')).data, { ok: true }, 'does not say who has an account');
    await forgot(OWNER.email);
    const first = linkIn(t, await mailAbout(t, 'Reset your Dakbox password'), 'reset');
    await forgot(OWNER.email.toUpperCase());
    const second = await t.waitFor(() => t.mails().filter((m) => /Reset your/.test(m)).map((m) => linkIn(t, m, 'reset')).find((x) => x !== first));
    const reset = (token, password) => stranger('POST', '/api/password/reset', { token, password });
    assert.equal((await reset(first, 'a new long password')).status, 400, 'asking again replaces the first link');
    assert.equal((await reset(second, 'short')).status, 400);
    assert.equal((await reset(second, 'password123')).status, 400, 'too easy to guess');
    assert.equal((await reset(second, 'a new long password')).status, 200);
    assert.equal((await reset(second, 'another long password')).status, 400, 'works once');

    assert.equal((await t.call('GET', '/api/me')).status, 401, 'whoever was signed in is out');
    const me = (await stranger('GET', '/api/me')).data;
    assert.deepEqual([me.email, me.verified], [OWNER.email, true], 'opening the link proved the address');
    assert.equal((await t.call('POST', '/api/login', OWNER)).status, 401);
    assert.equal((await t.call('POST', '/api/login', { ...OWNER, password: 'a new long password' })).status, 200);

    await forgot(OWNER.email);
    t.app.db.prepare('UPDATE auth_tokens SET expires_at=1').run();
    const third = await t.waitFor(() => t.mails().filter((m) => /Reset your/.test(m)).map((m) => linkIn(t, m, 'reset')).find((x) => x !== first && x !== second));
    assert.equal((await reset(third, 'yet another password')).status, 400, 'runs out after an hour');
  } finally { await t.close(); }
});

test('changing the password keeps you signed in here and nowhere else', async () => {
  const t = await setup();
  try {
    await t.call('POST', '/api/signup', OWNER);
    const phone = t.client();
    await phone('POST', '/api/login', OWNER);
    assert.equal((await t.call('POST', '/api/password/change', { current: 'wrong', password: 'a new long password' })).status, 400);
    assert.equal((await t.call('POST', '/api/password/change', { current: OWNER.password, password: OWNER.email })).status, 400);
    assert.equal((await t.call('POST', '/api/password/change', { current: OWNER.password, password: 'a new long password' })).status, 200);
    assert.equal((await t.call('GET', '/api/me')).status, 200);
    assert.equal((await phone('GET', '/api/me')).status, 401);
  } finally { await t.close(); }
});

test('guessing passwords is slowed down per network and per account', async () => {
  const t = await setup();
  try {
    const guess = (email, headers) => t.client()('POST', '/api/login', { email, password: 'x' }, headers);
    const first = await Promise.all(Array.from({ length: 20 }, (_, i) => guess(`a${i}@b.in`, { 'x-forwarded-for': `10.0.0.${i}` })));
    assert.ok(first.every((r) => r.status === 401));
    const r = await guess('a@b.in', { 'x-forwarded-for': '10.0.0.99' });
    assert.equal(r.status, 429, 'a made-up X-Forwarded-For changes nothing');
    assert.ok(Number(r.headers.get('retry-after')) > 0);
  } finally { await t.close(); }

  // Behind one proxy of ours, the last address in the list is the one our proxy saw.
  const p = await setup({ trustProxy: 1 });
  try {
    await p.call('POST', '/api/signup', OWNER, { 'x-forwarded-for': '9.9.9.9' });
    const guess = (ip) => p.client()('POST', '/api/login', { email: OWNER.email, password: 'x' }, { 'x-forwarded-for': `1.1.1.1, ${ip}` });
    assert.ok((await Promise.all(Array.from({ length: 30 }, (_, i) => guess(`10.0.${i}.1`)))).every((r) => r.status === 401));
    const r = await guess('10.0.99.1');
    assert.equal(r.status, 429, 'many networks, one account');
    assert.match(r.data.error, /on this account/);
  } finally { await p.close(); }
});

test('sessions: tokens are stored hashed, sign-out ends them, and cookies are strict', async () => {
  const t = await setup();
  try {
    const r = await t.call('POST', '/api/signup', OWNER), set = r.headers.get('set-cookie');
    assert.match(set, /^sid=[\w-]{32}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=1209600$/);
    const token = set.slice(4, 36), saved = t.app.db.prepare('SELECT token FROM sessions').get().token;
    assert.notEqual(saved, token);
    assert.equal((await t.client()('GET', '/api/me', undefined, { cookie: `sid=${saved}` })).status, 401, 'a copied database does not let anyone in');
    assert.equal((await t.client()('GET', '/api/me', undefined, { cookie: `sid=${token}` })).status, 200);
    await t.call('POST', '/api/logout');
    assert.equal((await t.client()('GET', '/api/me', undefined, { cookie: `sid=${token}` })).status, 401);

    t.config.baseUrl = 'https://mail.example.com';
    const s = await t.client()('POST', '/api/login', OWNER);
    assert.match(s.headers.get('set-cookie'), /^__Host-sid=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=1209600; Secure$/);
    assert.match(s.headers.get('strict-transport-security'), /max-age/);
  } finally { await t.close(); }
});

test('passwords from the first version still work and are stored more safely at the next sign-in', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    const salt = randomBytes(16), old = `scrypt$${salt.toString('base64url')}$${scryptSync('longpassword1', salt, 32).toString('base64url')}`;
    t.app.db.prepare('UPDATE users SET pass_hash=?').run(old);
    assert.equal((await t.client()('POST', '/api/login', { email: 'owner@ashasbakery.in', password: 'longpassword1' })).status, 200);
    assert.match(t.app.db.prepare('SELECT pass_hash FROM users').get().pass_hash, /^scrypt\$16384\$8\$5\$/);
    assert.equal((await t.client()('POST', '/api/login', { email: 'owner@ashasbakery.in', password: 'longpassword1' })).status, 200);
  } finally { await t.close(); }
});
