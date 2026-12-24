// Checks Dodo Payments against this app, and creates what is missing.
//   npm run dodo                is the key right, do the products match the plans, do webhooks reach us?
//   npm run dodo setup          creates the missing products and the webhook, and prints the lines for .env
//   npm run dodo setup inr      the same, plus products in rupees for selling in India through Dodo
//   npm run dodo setup live     needed with a live key, because real customers can buy what it creates
// Plain words, because npm in PowerShell swallows anything that starts with dashes.
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createDodo, WEBHOOK_EVENTS } from '../src/dodo.js';
import { paidPlans, priceOf } from '../src/plans.js';
import { money } from '../src/invoice.js';

const SETS = { USD: ['DODO_PRODUCTS', 'products'], INR: ['DODO_PRODUCTS_INR', 'productsInr'] };
const MADE_BY = 'mail-campaign'; // on the products we create, so that a second run finds them

export async function run(args, { config, fetchImpl, print = console.log }) {
  const words = args.map((a) => a.replace(/^-+/, '')), odd = args.find((_, i) => !['setup', 'inr', 'live'].includes(words[i]));
  if (odd !== undefined) { print(`"${odd}" means nothing here. Use: npm run dodo, npm run dodo setup, npm run dodo setup inr, or npm run dodo setup live.`); return 1; }
  const dc = config.dodo, live = dc.env === 'live', hook = `${config.baseUrl}/webhooks/dodo`, reachable = /^https:/.test(config.baseUrl);
  let problems = 0;
  const ok = (t) => print(`  ok       ${t}`), note = (t) => print(`  note     ${t}`), bad = (t) => { problems++; print(`  PROBLEM  ${t}`); };
  if (!dc.apiKey) { print('DODO_API_KEY is not set. In the Dodo dashboard, switch to test mode, open Developer > API Keys, create a key and put it in .env.'); return 1; }
  const dodo = createDodo(dc, { fetchImpl });
  // A key can be limited to some parts of the account. What it can't see is no reason to stop.
  const look = async (what, fn) => { try { return await fn(); } catch (e) { if (e.code !== 'INSUFFICIENT_PERMISSION') throw e; note(`This key may not read ${what}, so they were not checked.`); return null; } };

  try {
    const me = await dodo.me(), key = me.credential || {};
    print(`${me.business_name}, ${me.live_mode ? 'LIVE mode' : 'test mode'}`);
    if (me.live_mode !== live) { bad(`The key is for ${me.live_mode ? 'live' : 'test'} mode, but DODO_ENV is ${dc.env}.`); return 1; }
    ok('The key works.');
    if (key.expires_at) note(`The key stops working on ${String(key.expires_at).slice(0, 10)}. Payments stop with it, so replace it before then.`);
    if (key.allowed_cidrs?.length) note(`The key only works from ${key.allowed_cidrs.join(', ')}. The server's address has to be on that list.`);
    return words.includes('setup') ? await setup() : await check();
  } catch (e) {
    bad(e.code === 'INSUFFICIENT_PERMISSION' ? 'This key may not do that. Give it Write access to Products and Webhooks for the set-up; you can take it away afterwards.' : e.httpStatus === 401 ? 'Dodo does not accept DODO_API_KEY. Copy it again, or make a new one.' : e.message);
    return 1;
  }

  // ---------- check ----------

  async function check() {
    for (const [currency, [name, list]] of Object.entries(SETS)) {
      const have = dc[list], some = Object.keys(have).length > 0;
      if (!some && currency === 'INR') continue; // selling in rupees through Dodo is a choice
      if (!some) { bad(`${name} is empty, so nothing is for sale. "npm run dodo setup" makes the products.`); continue; }
      for (const plan of paidPlans()) {
        if (!have[plan.id]) { bad(`${name} has no product for ${plan.name}.`); continue; }
        const p = await look('products', () => find(have[plan.id]));
        if (p === null) break;
        const wrong = p ? differences(p, plan, currency) : ['there is no such product in this account and mode'];
        if (wrong.length) bad(`${plan.name}, ${have[plan.id]}: ${wrong.join('; ')}.`); else ok(`${plan.name}: ${money(p.price.price, currency)}`);
      }
    }
    if (!reachable) note(`BASE_URL is ${config.baseUrl}, which Dodo can't reach. Payments are still confirmed when the buyer comes back.`);
    else {
      const all = await look('webhooks', () => dodo.listWebhooks()), w = all?.find((x) => x.url === hook);
      if (all && !w) bad(`No webhook points to ${hook}. "npm run dodo setup" makes it.`);
      if (w) await checkWebhook(w);
    }
    print(problems ? `\n${problems} ${problems === 1 ? 'thing' : 'things'} to fix.` : '\nAll good.');
    return problems ? 1 : 0;
  }

  async function checkWebhook(w) {
    const before = problems, missing = w.filter_types?.length ? WEBHOOK_EVENTS.filter((t) => !w.filter_types.includes(t)) : []; // no list means every event
    if (w.disabled) bad('The webhook is switched off.');
    if (missing.length) bad(`The webhook doesn't send: ${missing.join(', ')}.`);
    if (!dc.webhookSecret) bad('DODO_WEBHOOK_SECRET is empty, so every webhook is refused. Copy it from the webhook\'s Overview tab.');
    else {
      const real = await look('webhook secrets', () => dodo.webhookSecret(w.id));
      if (real && !dc.webhookSecret.split(/[\s,]+/).includes(real)) bad('DODO_WEBHOOK_SECRET is not the secret of this webhook, so its messages are refused. Copy it from the webhook\'s Overview tab.');
    }
    if (problems === before) ok(`Webhook: ${hook}`);
  }

  // The product, or undefined if this account doesn't have it.
  async function find(id) { try { return await dodo.getProduct(id); } catch (e) { if (e.httpStatus === 404 || e.httpStatus === 422) return undefined; throw e; } }

  function differences({ price: x = {}, is_recurring: renews }, plan, currency) {
    const want = priceOf(plan.id, currency).amount;
    return [
      renews && 'it renews by itself, but plans are paid once',
      (x.price !== want || x.currency !== currency) && `it costs ${x.currency ? money(x.price, x.currency) : 'nothing'}, but the plan costs ${money(want, currency)}`,
      x.pay_what_you_want && 'buyers can choose what they pay',
      (x.discount_bps || x.discount) && 'it has a discount that our website does not show',
      x.tax_inclusive && 'tax is part of its price, but our website says tax is added',
    ].filter(Boolean);
  }

  // ---------- setup ----------

  async function setup() {
    if (live && !words.includes('live')) { bad(`This is a live key: real customers can buy what this makes. If you mean it: npm run dodo setup live${words.includes('inr') ? ' inr' : ''}`); return 1; }
    const lines = [], known = await dodo.listProducts();
    for (const [currency, [name, list]] of Object.entries(SETS)) {
      if (currency === 'INR' && !words.includes('inr') && !Object.keys(dc[list]).length) continue;
      const ids = [];
      for (const plan of paidPlans()) {
        const now = dc[list][plan.id] && await find(dc[list][plan.id]);
        const price = priceOf(plan.id, currency).amount, right = (p) => p && !differences(p, plan, currency).length;
        const made = known.find((p) => p.metadata?.made_by === MADE_BY && p.metadata.plan === plan.id && p.price_detail && right({ ...p, price: p.price_detail })); // a list shows the bare amount as "price"
        let id = right(now) ? dc[list][plan.id] : made?.product_id;
        if (id) ok(`${plan.name} in ${currency}: already there`);
        else {
          ({ product_id: id } = await dodo.createProduct({
            name: `${config.appName} ${plan.name}`, description: `${plan.emails.toLocaleString('en-US')} emails to send within 30 days. Paid once, no renewal.`, tax_category: 'saas',
            price: { type: 'one_time_price', currency, price, discount_bps: 0, purchasing_power_parity: false, tax_inclusive: false }, metadata: { made_by: MADE_BY, plan: plan.id },
          }, randomUUID()));
          ok(`${plan.name} in ${currency}: made, ${money(price, currency)}`);
        }
        ids.push(`${plan.id}:${id}`);
      }
      lines.push(`${name}=${ids.join(',')}`);
    }
    if (!reachable) note(`BASE_URL is ${config.baseUrl}, which Dodo can't reach, so no webhook was made. Run this again on the server.`);
    else if ((await dodo.listWebhooks()).some((w) => w.url === hook)) ok('Webhook: already there');
    else {
      await dodo.createWebhook({ url: hook, description: `${config.appName}: payments, refunds and disputes`, filter_types: WEBHOOK_EVENTS }, randomUUID());
      ok(`Webhook: made, ${hook}`);
    }
    print(`\nPut this in .env, then restart the app:\n${lines.join('\n')}`);
    if (reachable && !dc.webhookSecret) print('DODO_WEBHOOK_SECRET=   <- copy it from Developer > Webhooks, the webhook\'s Overview tab. It starts with whsec_.');
    print('\nThen run "npm run dodo" to check everything.');
    return 0;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exitCode = await run(process.argv.slice(2), { config: loadConfig() });
