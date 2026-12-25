// The public website: company details come from the settings, and what it promises matches how people can pay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { renderPage } from '../src/pages.js';
import { setup } from './helpers.js';

const FILES = readdirSync('public').filter((f) => f.endsWith('.html'));
const site = (env) => Object.fromEntries(FILES.map((f) => [f, renderPage(readFileSync(`public/${f}`, 'utf8'), loadConfig(env))]));
const DETAILS = { SELLER_NAME: 'Asha & Sons', SELLER_ADDRESS: '12 MG Road, Bengaluru 560001', SELLER_GSTIN: '29ABCDE1234F1Z5', BUSINESS_TYPE: 'sole proprietorship', BUSINESS_CITY: 'Bengaluru', FOUNDER_NAME: 'Asha Rao',
  BUSINESS_PHONE: '+91 80 0000 0000', SUPPORT_EMAIL: 'help@dakbox.test', PRIVACY_OFFICER: 'Ravi Rao', DATA_REGION: 'AWS Mumbai' };
const RAZORPAY = { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'x' }, DODO = { DODO_API_KEY: 'dodo_test_x', DODO_PRODUCTS: 'starter:pdt_1' };

test('company details: blanks stand out until they are filled in, and then nothing is left over', () => {
  const empty = site({}), filled = site(DETAILS), final = site({ ...DETAILS, POLICIES_FINAL: 'true' });
  for (const f of ['about.html', 'contact.html', 'terms.html', 'privacy.html', 'refunds.html']) assert.match(empty[f], /class="blank"/, f);
  for (const f of ['terms.html', 'privacy.html', 'refunds.html', 'acceptable-use.html']) assert.match(filled[f], /class="draft"/, `${f} says it is a draft`);
  for (const f of FILES) {
    assert.doesNotMatch(filled[f], /class="blank"/, `${f} still has a blank`);
    assert.doesNotMatch(final[f], /class="draft"|\{\{|\[[A-Za-z+][^\]]*\]</, `${f} is finished`);
  }
  assert.match(final['terms.html'], /Asha &amp; Sons/);
  assert.match(final['contact.html'], /mailto:help@dakbox\.test/);
  assert.match(final['contact.html'], /29ABCDE1234F1Z5/);
  // Without a GST registration the finished page leaves the line out.
  assert.doesNotMatch(site({ ...DETAILS, SELLER_GSTIN: '', POLICIES_FINAL: 'true' })['contact.html'], /GSTIN/);
});

test('what buyers are promised follows from who sells to them', () => {
  const both = site({ ...DETAILS, ...RAZORPAY, ...DODO }), dodoOnly = site({ ...DETAILS, ...DODO, DODO_PRODUCTS_INR: 'starter:pdt_2' });
  assert.match(both['privacy.html'], /Razorpay \(India\) and Dodo Payments \(outside India\)/);
  assert.match(both['index.html'], /GST tax invoice/);
  assert.match(both['index.html'], /netbanking/);
  // When Dodo sells in rupees too, it is the seller: no netbanking, and the invoice is Dodo's, not our own GST invoice.
  for (const f of FILES) assert.doesNotMatch(dodoOnly[f], /netbanking|Razorpay|GST (tax )?invoice|plus GST/i, f);
  assert.match(dodoOnly['terms.html'], /Dodo Payments, which acts as the seller of record/);
});

test('no page links to something that is not there', async () => {
  const t = await setup();
  try {
    const pages = new Map(['/', '/pricing', '/about', '/contact', '/terms', '/privacy', '/refunds', '/acceptable-use', '/app'].map((p) => [p, null]));
    for (const p of pages.keys()) pages.set(p, (await t.call('GET', p)).data);
    const links = new Set(), ids = (html) => new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
    for (const [p, html] of pages) for (const [, to] of html.matchAll(/(?:href|src)="([^"]+)"/g)) if (!/^(https?:|mailto:|tel:|data:|#$)/.test(to)) links.add(new URL(to, `${t.origin}${p}`).href.slice(t.origin.length));
    assert.ok(links.size > 15);
    for (const to of links) {
      const [path, hash] = to.split('#'), r = await t.call('GET', path);
      assert.equal(r.status, 200, to);
      if (hash && !path.startsWith('/app')) assert.ok(ids(r.data).has(hash), `${to}: no such place on the page`);
    }
  } finally { await t.close(); }
});
