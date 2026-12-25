// The two command-line helpers: setting up Dodo Payments, and copying the database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { WEBHOOK_EVENTS } from '../src/dodo.js';
import { run } from '../scripts/dodo.js';
import { backup, options } from '../scripts/backup.js';
import { fakeDodo, SECRET } from './fake-dodo.js';

const KEY = 'dodo_test_fake.key', SITE = 'https://mail.example.com';
// Runs the script the way someone with these settings would. Gives back the exit code and what it printed.
async function dodo(fake, args = [], env = {}) {
  const lines = [], config = loadConfig({ DODO_API_KEY: KEY, BASE_URL: SITE, ...env });
  const code = await run(args, { config, fetchImpl: fake.fetchImpl, print: (l) => lines.push(l) });
  const text = lines.join('\n');
  for (const secret of [KEY, SECRET, 'whsec_c']) assert.ok(!text.includes(secret), 'keys and secrets are never printed');
  return { code, text, env: Object.fromEntries([...text.matchAll(/^(DODO_PRODUCTS\w*)=(.+)$/gm)].map((m) => [m[1], m[2]])) };
}

test('Dodo set-up: makes products and a webhook, and a second run makes nothing twice', async () => {
  const fake = fakeDodo();
  let r = await dodo(fake);
  assert.equal(r.code, 1);
  assert.match(r.text, /DODO_PRODUCTS is empty/);
  assert.match(r.text, /No webhook points to https:\/\/mail\.example\.com\/webhooks\/dodo/);
  assert.equal(fake.products.size, 0, 'a check changes nothing');

  r = await dodo(fake, ['setup']);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([...fake.products.values()].map((p) => [p.name, p.price.price, p.price.currency, p.price.type, p.tax_category]), [
    ['Dakbox Starter', 1500, 'USD', 'one_time_price', 'saas'], ['Dakbox Growth', 3500, 'USD', 'one_time_price', 'saas'], ['Dakbox Pro', 6900, 'USD', 'one_time_price', 'saas'], ['Dakbox Scale', 12900, 'USD', 'one_time_price', 'saas']]);
  assert.deepEqual(fake.webhooks.map((w) => [w.url, w.filter_types]), [[`${SITE}/webhooks/dodo`, WEBHOOK_EVENTS]]);
  assert.equal(r.env.DODO_PRODUCTS, [...fake.products.values()].map((p) => `${p.metadata.plan}:${p.product_id}`).join(','));
  assert.match(r.text, /DODO_WEBHOOK_SECRET= .*Overview tab/);

  // Someone who runs it again without copying the line gets the same products.
  const again = await dodo(fake, ['setup']);
  assert.deepEqual([again.env, fake.products.size, fake.webhooks.length], [r.env, 4, 1]);
  // Rupees are only added when asked for.
  const both = await dodo(fake, ['setup', 'inr'], r.env);
  assert.deepEqual([both.env.DODO_PRODUCTS, fake.products.size], [r.env.DODO_PRODUCTS, 8]);
  assert.deepEqual([...fake.products.values()].slice(4).map((p) => [p.price.price, p.price.currency]), [[99900, 'INR'], [249900, 'INR'], [499900, 'INR'], [899900, 'INR']]);

  const done = await dodo(fake, [], { ...both.env, DODO_WEBHOOK_SECRET: SECRET });
  assert.equal(done.code, 0, done.text);
  assert.match(done.text, /All good/);
  // While the secret is being changed there are two.
  assert.equal((await dodo(fake, [], { ...both.env, DODO_WEBHOOK_SECRET: `whsec_bmV3IG9uZSBmb3IgdGVzdHM=,${SECRET}` })).code, 0);
});

test('Dodo check: finds what would cost money or lose payments', async () => {
  const fake = fakeDodo(), { env } = await dodo(fake, ['setup']);
  const [starter, growth, pro, scale] = [...fake.products.values()];
  starter.price.price = 1200; growth.is_recurring = true; pro.price.pay_what_you_want = true; fake.products.delete(scale.product_id);
  Object.assign(fake.webhooks[0], { disabled: true, filter_types: ['payment.succeeded'] });
  const r = await dodo(fake, [], { ...env, DODO_WEBHOOK_SECRET: 'whsec_c29tZSBvdGhlciBzZWNyZXQ=' });
  assert.equal(r.code, 1);
  for (const found of [/Starter, .*costs \$12\.00, but the plan costs \$15\.00/, /Growth, .*renews by itself/, /Pro, .*choose what they pay/, /Scale, .*no such product/, /switched off/, /doesn't send: payment\.failed, .*dispute\.lost/, /not the secret of this webhook/, /7 things to fix/]) assert.match(r.text, found);
  // Setting up again replaces the wrong ones and leaves your line's good ones alone.
  const fixed = await dodo(fake, ['setup'], env);
  assert.notEqual(fixed.env.DODO_PRODUCTS, env.DODO_PRODUCTS);
  assert.equal(fake.products.size, 3 + 4);
});

test('Dodo script: keys that are missing, wrong, limited or live', async () => {
  const fake = fakeDodo();
  assert.match((await dodo(fake, [], { DODO_API_KEY: '' })).text, /DODO_API_KEY is not set.*Developer > API Keys/);
  assert.equal(fake.requests.length, 0);
  assert.match((await dodo(fake, [], { DODO_API_KEY: 'dodo_test_other.key' })).text, /does not accept DODO_API_KEY/);

  // A live key makes nothing unless that is spelled out.
  const live = (url, init) => (url.endsWith('/me') ? Response.json({ business_name: 'Fake', live_mode: true, credential: {} }) : fake.fetchImpl(url.replace('live.', 'test.'), init));
  let r = await dodo({ fetchImpl: live }, ['setup'], { DODO_ENV: 'live' });
  assert.deepEqual([r.code, fake.products.size], [1, 0]);
  assert.match(r.text, /npm run dodo setup live/);
  assert.equal((await dodo({ fetchImpl: live }, ['setup', 'live'], { DODO_ENV: 'live' })).code, 0);
  assert.equal(fake.products.size, 4);
  r = await dodo({ fetchImpl: live }); // DODO_ENV still says test
  assert.match(r.text, /key is for live mode, but DODO_ENV is test/);

  // Dashes are fine too, and a typing mistake is not taken for something else.
  const other = fakeDodo();
  assert.equal((await dodo(other, ['setup', '--inr'])).code, 0);
  assert.equal(other.products.size, 8);
  r = await dodo(other, ['setup', 'irn']);
  assert.deepEqual([r.code, other.products.size], [1, 8]);
  assert.match(r.text, /"irn"/);

  // A key that may only do what the app needs can still be checked.
  const limited = (url, init) => (/\/(products|webhooks)/.test(url) ? Response.json({ code: 'INSUFFICIENT_PERMISSION', message: 'no' }, { status: 403 }) : fake.fetchImpl(url, init));
  r = await dodo({ fetchImpl: limited }, [], { DODO_PRODUCTS: 'starter:a,growth:b,pro:c,scale:d' });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /may not read products[\s\S]*may not read webhooks/);
  assert.match((await dodo({ fetchImpl: limited }, ['setup'])).text, /Write access to Products and Webhooks/);

  // On your own computer there is nothing for a webhook to reach.
  const home = fakeDodo();
  r = await dodo(home, ['setup'], { BASE_URL: 'http://localhost:3000' });
  assert.deepEqual([r.code, home.webhooks.length], [0, 0]);
  assert.match(r.text, /can't reach/);
});

test('backup: a complete copy while the app is running, and old copies are cleared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'backup-')), dbPath = join(dir, 'app.db'), folder = join(dir, 'copies'), db = openDb(dbPath);
  const add = (name) => db.prepare('INSERT INTO workspaces (name, monthly_quota) VALUES (?, 1000)').run(name);
  add('Asha');
  const first = backup({ dbPath, folder, now: new Date('2026-12-01T02:00:00Z') });
  add('Ravi');
  const second = backup({ dbPath, folder, now: new Date('2026-12-02T02:00:00Z') });
  const names = (file) => { const c = new DatabaseSync(file, { readOnly: true }); try { return c.prepare('SELECT name FROM workspaces ORDER BY id').all().map((r) => r.name); } finally { c.close(); } };
  assert.deepEqual([names(first.file), names(second.file)], [['Asha'], ['Asha', 'Ravi']]);

  writeFileSync(join(folder, 'notes.txt'), 'mine'); writeFileSync(join(folder, 'app-before-move.db'), 'mine');
  assert.equal(backup({ dbPath, folder, keep: 2, now: new Date('2026-12-03T02:00:00Z') }).deleted, 1);
  assert.deepEqual(readdirSync(folder).sort(), ['app-2026-12-02T02-00-00-000.db', 'app-2026-12-03T02-00-00-000.db', 'app-before-move.db', 'notes.txt'], 'only copies made by this script are deleted');
  assert.throws(() => backup({ dbPath: join(dir, 'nothing.db'), folder }), /no database/);
  db.close();
});

test('backup: what can be typed after "npm run backup"', () => {
  assert.deepEqual(options([]), { folder: undefined, keep: 0 });
  assert.deepEqual(options(['keep', '7']), { folder: undefined, keep: 7 });
  assert.deepEqual(options(['D:\\copies', 'keep', '14']), { folder: 'D:\\copies', keep: 14 });
  assert.deepEqual(options(['--keep', '14', '/mnt/backups']), { folder: '/mnt/backups', keep: 14 });
  // PowerShell swallows "--keep" on its way through npm. Better to stop than to keep every copy without a word.
  for (const wrong of [['D:\\copies', '14'], ['keep'], ['keep', 'all'], ['keep', '-3'], ['--keep=14'], ['--help']]) assert.throws(() => options(wrong), /npm run backup/, wrong.join(' '));
});
