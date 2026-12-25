// The server itself: odd requests, errors, headers, starting, stopping, settings, and upgrading an old database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseEnv } from 'node:util';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setup, readyAccount, draftFor } from './helpers.js';
import { loadConfig, checkConfig } from '../src/config.js';
import { openDb, migrate, tx, SCHEMA_VERSION } from '../src/db.js';

const raw = (t, text) => new Promise((ok, bad) => {
  let got = '';
  const s = net.connect(new URL(t.origin).port, '127.0.0.1', () => s.write(text));
  s.on('data', (d) => { got += d; }); s.on('close', () => ok(got)); s.on('error', bad);
  s.setTimeout(3000, () => { s.destroy(); ok(got); });
});

test('odd requests get an answer and never stop the server', async () => {
  const t = await setup();
  try {
    const status = async (line, more = '') => /^HTTP\/1\.1 (\d+)/.exec(await raw(t, `${line} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${more}\r\n`))?.[1];
    assert.equal(await status('GET //'), '404');
    assert.equal(await status('GET /%00'), '404');
    assert.equal(await status('GET /..%2f..%2fpackage.json'), '404');
    assert.equal(await status('GET /../package.json'), '404');
    assert.equal(await status('GET /server.js'), '404');
    assert.equal(await status('GET http://[bad'), '400');
    assert.equal(await status('GET /%zz'), '404');
    assert.equal(await status('OPTIONS *'), '400');
    assert.equal(await status('GET /u/%E0%A4%A'), '404');
    assert.equal(await status('POST /api/login', 'Content-Length: 9999999\r\n'), '413');
    assert.equal((await t.call('GET', '/healthz')).data, 'ok');
  } finally { await t.close(); }
});

test('errors: clear for people, details only in the log', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    assert.equal((await t.call('POST', '/api/campaigns', '{"a":')).status, 400);
    assert.equal((await t.call('POST', '/api/campaigns', '[1]')).status, 400);
    assert.deepEqual((await t.call('GET', '/api/nothing')).data, { error: 'Not found.' });
    assert.equal((await t.call('GET', '/api/campaigns/99')).data.error, 'Campaign not found.');
    const page = await t.call('GET', '/no-such-page', undefined, { accept: 'text/html' });
    assert.equal(page.status, 404);
    assert.match(page.data, /This page does not exist/);
    const wrong = await t.call('DELETE', '/healthz');
    assert.equal(wrong.status, 405);
    assert.equal(wrong.headers.get('allow'), 'GET');
    assert.equal((await t.call('POST', '/pricing', 'x=1')).status, 405);

    t.app.db.exec('ALTER TABLE events RENAME TO gone; ALTER TABLE campaigns RENAME TO also_gone');
    const broken = await t.call('GET', '/api/campaigns');
    assert.equal(broken.status, 500);
    assert.deepEqual(broken.data, { error: 'Something went wrong.' });
  } finally { await t.close(); }
});

test('other websites cannot act for a signed-in user, and headers are strict', async () => {
  const t = await setup();
  try {
    await readyAccount(t);
    const as = (origin) => t.call('PUT', '/api/workspace', { name: 'Changed' }, { origin });
    assert.equal((await as('https://evil.example')).status, 403);
    assert.equal((await as('null')).status, 403);
    assert.equal((await as(t.origin)).status, 200);
    const app = await t.call('GET', '/app');
    assert.match(app.headers.get('content-security-policy'), /default-src 'self'.*frame-ancestors 'none'/);
    assert.doesNotMatch(app.headers.get('content-security-policy'), /razorpay/, 'only when Razorpay is set up');
    assert.equal(app.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await t.call('GET', '/app', undefined, { 'if-none-match': app.headers.get('etag') })).status, 304);
    const head = await t.call('HEAD', '/app');
    assert.deepEqual([head.status, head.data], [200, '']);
    // The admin who reviewed an account is not the sender's business.
    t.app.db.prepare("UPDATE workspaces SET reviewed_by='boss@ourapp.in'").run();
    for (const r of [await t.call('GET', '/api/me'), await as(t.origin)]) assert.doesNotMatch(JSON.stringify(r.data), /boss@ourapp/);
  } finally { await t.close(); }
});

test('stopping: emails on their way finish, no new ones start, and the database closes', async () => {
  let release, sending = 0;
  const gate = new Promise((r) => { release = r; });
  const t = await setup({ sendConcurrency: 2, provider: (outbox) => ({ ...outbox, send: async (m) => { sending++; await gate; return outbox.send(m); } }) });
  await t.call('POST', '/api/signup', { email: 'owner@shop.in', password: 'longpassword1' }); // its notice is held up too
  await t.call('PUT', '/api/workspace', { from_email: 'news@shop.in', postal_address: 'Pune' });
  t.approve('owner@shop.in');
  const id = await draftFor(t, ['a@example.in', 'b@example.in', 'c@example.in', 'd@example.in']);
  assert.equal((await t.call('POST', `/api/campaigns/${id}/send`)).status, 200);
  sending = 0;
  const pass = t.app.sender.tick();
  await t.waitFor(() => sending === 2);
  const stopped = t.app.stop(5000);
  await assert.rejects(fetch(`${t.origin}/readyz`), 'takes no new requests');
  release();
  await pass;
  const counts = t.app.db.prepare('SELECT status, COUNT(*) n FROM messages GROUP BY status ORDER BY status').all().map((r) => `${r.n} ${r.status}`);
  assert.deepEqual(counts, ['2 queued', '2 sent']);
  await stopped;
  assert.throws(() => t.app.db.prepare('SELECT 1'), /not open/);
});

test('stopping: a running request gets its answer, and its connection does not hold things up', async () => {
  const t = await setup(), body = JSON.stringify({ email: 'nobody@example.in', password: 'longpassword1' }), s = net.connect(new URL(t.origin).port, '127.0.0.1');
  let got = ''; s.on('data', (d) => { got += d; });
  const over = new Promise((ok, bad) => { s.on('close', ok); s.on('error', bad); }); // an answer that is cut off ends in an error
  s.write(`POST /api/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 10)}`);
  await new Promise((r) => setTimeout(r, 100));
  const began = Date.now(), stopped = t.app.stop(5000);
  s.write(body.slice(10));
  await Promise.all([stopped, over]);
  assert.match(got, /^HTTP\/1\.1 401[\s\S]*\{"error":"[^"]+"\}/);
  assert.ok(Date.now() - began < 3000, 'it waited for a connection that nobody uses any more'); // proxies keep them open for a minute
});

test('health checks: ready means the database answers', async () => {
  const t = await setup();
  try {
    assert.equal((await t.call('GET', '/readyz')).status, 200);
    const real = t.app.db.prepare;
    t.app.db.prepare = () => { throw new Error('disk I/O error'); };
    assert.equal((await t.call('GET', '/readyz')).status, 503);
    assert.equal((await t.call('GET', '/healthz')).status, 200, 'restarting would not help, so the process counts as alive');
    t.app.db.prepare = real;
  } finally { await t.close(); }
});

// Runs the real program with these settings until it says something that matches, or ends.
function run(env, until) {
  const main = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js'), dir = mkdtempSync(join(tmpdir(), 'run-'));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', main], { cwd: dir, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, PORT: '0', ...env } });
  let out = '';
  const ended = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal, out })));
  const said = new Promise((r) => { for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; if (until?.test(out)) r(out); }); });
  return { child, ended, said };
}

test('starting: refuses settings that would lose money or mail, and says what to fix', async () => {
  const { ended } = run({ NODE_ENV: 'production', BASE_URL: 'http://mail.example.com', DODO_API_KEY: 'dodo_live_abc', DODO_WEBHOOK_SECRET: 'whsec_0123456789abcdef0123' });
  const { code, out } = await ended;
  assert.equal(code, 1);
  for (const what of [/BASE_URL has to start with https/, /APP_SECRET is not set/, /DODO_API_KEY is a live key, but DODO_ENV is test/]) assert.match(out, what);
  assert.doesNotMatch(out, /dodo_live_abc|whsec_0123/, 'keys are never printed');
});

test('starting and stopping the real program', { skip: process.platform === 'win32' && 'Windows has no SIGTERM' }, async () => {
  const { child, ended, said } = run({}, /Payments:/);
  await said;
  child.kill('SIGTERM');
  const { code, out } = await ended;
  assert.equal(code, 0, out);
  assert.match(out, /Stopping/);
});

test('settings: mistakes that are easy to make', () => {
  const find = (env) => checkConfig(loadConfig(env));
  const good = { NODE_ENV: 'production', BASE_URL: 'https://mail.example.com', APP_SECRET: 'x'.repeat(40), ADMIN_EMAILS: 'Boss@Example.com', SENDING_ENABLED: 'true', EMAIL_PROVIDER: 'ses', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b', SES_CONFIGURATION_SET: 'c', SNS_TOPIC_ARN: 'arn:aws:sns:x', NOTICE_FROM: 'hello@example.com',
    DODO_ENV: 'live', DODO_API_KEY: 'dodo_live_abc', DODO_WEBHOOK_SECRET: `whsec_${'a'.repeat(32)}`, DODO_PRODUCTS: 'starter:pdt_1,growth:pdt_2, pro:pdt_3 scale:pdt_4', DODO_PRODUCTS_INR: 'starter:pdt_5' };
  assert.deepEqual(find(good), { errors: [], warnings: [] });
  const c = loadConfig(good);
  assert.equal(c.dodo.baseUrl, 'https://live.dodopayments.com');
  assert.deepEqual(c.dodo.products, { starter: 'pdt_1', growth: 'pdt_2', pro: 'pdt_3', scale: 'pdt_4' });
  assert.deepEqual(c.adminEmails, ['boss@example.com']);
  assert.equal(c.paymentsMock, false, 'plans are never given away in production by default');

  const error = (over, what) => assert.ok(find({ ...good, ...over }).errors.some((e) => what.test(e)), `${JSON.stringify(over)} should fail: ${find({ ...good, ...over }).errors}`);
  error({ DODO_ENV: 'prod' }, /DODO_ENV has to be test or live/);
  error({ DODO_PRODUCTS: 'strater:pdt_1' }, /strater:pdt_1/);
  error({ DODO_PRODUCTS: 'trial:pdt_1' }, /trial:pdt_1/);
  error({ DODO_WEBHOOK_SECRET: 'abc' }, /start with whsec_/);
  error({ DODO_WEBHOOK_SECRET: '' }, /refunds and disputes are only noticed once a day/);
  error({ PORT: 'abc' }, /PORT has to be a number/);
  error({ BASE_URL: '' }, /still localhost/);
  error({ SNS_TOPIC_ARN: '' }, /bounces and complaints never reach the app/);
  error({ RAZORPAY_KEY_ID: 'rzp_live_1', RAZORPAY_KEY_SECRET: 'x' }, /SELLER_NAME/);
  const warns = (over, what) => assert.ok(find({ ...good, ...over }).warnings.some((w) => what.test(w)), `${JSON.stringify(over)} should warn`);
  warns({ PAYMENTS_MOCK: 'true' }, /without paying/);
  warns({ DODO_ENV: 'test', DODO_API_KEY: 'dodo_test_abc' }, /with a test card/);
  warns({ DODO_PRODUCTS: 'starter:pdt_1' }, /lacks a product: growth, pro, scale/);
  warns({ DODO_API_KEY: '' }, /Dodo Payments is off/);
  assert.equal(loadConfig({ SENDING_ENABLED: 'true' }).paymentsMock, false, 'nor once real mail can go out');
  // Docker's --env-file passes the empty "NODE_ENV=" of a copied .env.example on, which hides the value set in the image.
  const open = { NODE_ENV: '', BASE_URL: 'https://mail.example.com' };
  assert.deepEqual([loadConfig(open).production, loadConfig(open).paymentsMock], [true, false], 'nor at a public address');
  assert.match(find(open).errors.join(), /APP_SECRET/);
  assert.equal(loadConfig({ ...open, NODE_ENV: 'development' }).production, false);
  for (const own of ['', 'http://localhost:3000', 'https://localhost:3000', 'https://dakbox.test', 'http://192.168.1.5:3000']) assert.equal(loadConfig({ BASE_URL: own }).production, false, own);
});

test('.env.example lists every setting, and works as it is', () => {
  const example = parseEnv(readFileSync('.env.example', 'utf8'));
  const code = ['src', 'src/providers', 'scripts'].flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(d, f), 'utf8'))).join('\n');
  const read = [...new Set([...code.matchAll(/\benv\.([A-Z][A-Z_]+)/g)].map((m) => m[1]))];
  const special = ['AI_ENABLED', 'ANTHROPIC_AUTH_TOKEN', 'AWS_SESSION_TOKEN', 'MONTHLY_QUOTA']; // for sign-in without a key, and an old name
  assert.deepEqual(read.filter((k) => !(k in example) && !special.includes(k)), [], 'missing from .env.example');
  assert.deepEqual(Object.keys(example).filter((k) => !read.includes(k)), [], 'in .env.example, but nothing reads it');
  assert.deepEqual(checkConfig(loadConfig(example)).errors, []);
  const plain = (env) => JSON.parse(JSON.stringify({ ...loadConfig(env), secret: '' }, (_, v) => (v === '' ? undefined : v))); // empty means not set
  assert.deepEqual(plain(example), plain({}), 'the example shows the defaults');
});

test('a database from the first version is upgraded with everything in it', () => {
  const db = new DatabaseSync(':memory:');
  migrate(db, 1);
  db.exec(`INSERT INTO workspaces (id, name, monthly_quota, plan, period_start, period_end) VALUES (1,'Shop',75000,'growth','2026-12-01 10:00:00','2026-12-31 10:00:00');
    INSERT INTO users (id, workspace_id, email, pass_hash) VALUES (1,1,'owner@shop.in','scrypt$a$b');
    INSERT INTO sessions VALUES ('plain-token',1,99999999999999);
    INSERT INTO payments (id, workspace_id, provider, plan, currency, amount, tax, total, status, invoice_no, paid_at) VALUES (1,1,'razorpay','growth','INR',249900,44982,294882,'paid','INV/2026-27/0001','2026-12-01 10:00:00');
    INSERT INTO campaigns (id, workspace_id, name) VALUES (1,1,'Old');
    INSERT INTO contacts (id, workspace_id, email, status, consent_source, consent_at) VALUES (1,1,'a@example.in','subscribed','Shop','2026-01-01');
    INSERT INTO messages (campaign_id, contact_id, status, sent_at) VALUES (1,1,'sent','2026-12-02 10:00:00');`);
  migrate(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0, 'plain tokens are gone');
  assert.deepEqual({ ...db.prepare('SELECT period_start, period_end FROM payments').get() }, { period_start: '2026-12-01 10:00:00', period_end: '2026-12-31 10:00:00' });
  assert.deepEqual({ ...db.prepare('SELECT plan, plan_payment_id FROM workspaces').get() }, { plan: 'growth', plan_payment_id: 1 });
  assert.equal(db.prepare('SELECT status FROM messages').get().status, 'sent');
  migrate(db); // nothing left to do
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  assert.throws(() => migrate(db), /upgraded by a newer version/);
});

test('a transaction saves everything or nothing, also inside another one', () => {
  const db = openDb(':memory:'), add = (n) => db.prepare('INSERT INTO workspaces (name, monthly_quota) VALUES (?,1)').run(n), names = () => db.prepare('SELECT name FROM workspaces').all().map((r) => r.name);
  assert.throws(() => tx(db, () => { add('a'); throw new Error('no'); }));
  assert.deepEqual(names(), []);
  tx(db, () => { add('b'); try { tx(db, () => { add('c'); throw new Error('no'); }); } catch { /* only the inner part is undone */ } add('d'); });
  assert.deepEqual(names(), ['b', 'd']);
  assert.throws(() => tx(db, async () => {}), /not async/);
});
