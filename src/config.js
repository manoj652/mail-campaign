// Settings come from environment variables. See .env.example. `npm start` also reads a .env file.
import { randomBytes } from 'node:crypto';
import { PLANS, paidPlans } from './plans.js';

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const list = (v) => String(v || '').split(/[\s,]+/).filter(Boolean);

// "starter:pdt_123,growth:pdt_456" -> { starter: 'pdt_123', growth: 'pdt_456' }, plus the entries that can't be used.
function productMap(v) {
  const products = {}, bad = [];
  for (const pair of list(v)) {
    const [plan, id] = pair.split(':');
    if (PLANS[plan]?.days && id) products[plan] = id; else bad.push(pair);
  }
  return { products, bad };
}

// On your own computer, or a name that only exists there.
const isLocal = (url) => { try { return /^(localhost|127\.0\.0\.1|\[::1\]|.+\.(localhost|test))$/.test(new URL(url).hostname); } catch { return true; } };

export function loadConfig(env = process.env) {
  // A public https address counts as production too, so that forgetting NODE_ENV never leaves the practice checkout open to customers.
  const production = env.NODE_ENV ? env.NODE_ENV === 'production' : /^https:/.test(env.BASE_URL || '') && !isLocal(env.BASE_URL), sendingEnabled = env.SENDING_ENABLED === 'true';
  const usd = productMap(env.DODO_PRODUCTS), inr = productMap(env.DODO_PRODUCTS_INR);
  return {
    production,
    port: num(env.PORT, 3000),
    baseUrl: (env.BASE_URL || `http://localhost:${num(env.PORT, 3000)}`).replace(/\/+$/, ''),
    dbPath: env.DB_PATH || 'data/app.db',
    outboxDir: env.OUTBOX_DIR || 'data/outbox',
    // How many of our own proxies (Caddy, Nginx, a load balancer) stand in front of the app.
    trustProxy: num(env.TRUST_PROXY, 0),
    // Signs unsubscribe, tracking and confirmation links. Set a fixed value in production,
    // or every link in sent mail stops working after a restart.
    secret: env.APP_SECRET || randomBytes(32).toString('hex'),
    secretIsEphemeral: !env.APP_SECRET,

    // Real sending is off unless this is "true". With it off, every provider writes to the outbox.
    sendingEnabled,
    provider: env.EMAIL_PROVIDER || 'outbox', // outbox | smtp | ses
    noticeFrom: env.NOTICE_FROM || '',
    smtp: { host: env.SMTP_HOST, port: num(env.SMTP_PORT, 587), user: env.SMTP_USER, pass: env.SMTP_PASS, secure: env.SMTP_SECURE === 'true' },
    ses: {
      region: env.AWS_REGION || 'ap-south-1',
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      sessionToken: env.AWS_SESSION_TOKEN,
      configurationSet: env.SES_CONFIGURATION_SET,
    },
    // Only these SNS topics may report bounces and complaints.
    snsTopics: list(env.SNS_TOPIC_ARN),
    webhookSecret: env.WEBHOOK_SECRET || '',

    // AI writing. Without a key the app uses a plain template so everything still works.
    aiModel: env.AI_MODEL || 'claude-sonnet-5-5',
    aiEnabled: Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.AI_ENABLED === 'true'),

    // Deliverability brakes (percent). Same levels mailcheap publishes; Gmail's hard line is 0.3% spam.
    limits: {
      pauseBouncePct: num(env.PAUSE_BOUNCE_PCT, 2.5), pauseBounceMin: 5,
      pauseComplaintPct: num(env.PAUSE_COMPLAINT_PCT, 0.08), pauseComplaintMin: 2,
      blockBouncePct: num(env.BLOCK_BOUNCE_PCT, 5), blockBounceMin: 10,
      blockComplaintPct: num(env.BLOCK_COMPLAINT_PCT, 0.3), blockComplaintMin: 3,
    },
    // Staged sending to contacts who have never been mailed before.
    firstStage: num(env.FIRST_STAGE, 1000),
    secondStagePct: num(env.SECOND_STAGE_PCT, 30),
    stageWaitMs: num(env.STAGE_WAIT_MINUTES, 30) * 60_000,
    // Speed: each campaign sends up to batchSize emails every tickMs, sendConcurrency at a time.
    batchSize: num(env.BATCH_SIZE, 50),
    sendConcurrency: num(env.SEND_CONCURRENCY, 5),
    tickMs: num(env.TICK_MS, 2000),
    // Free allowance before a plan is bought (only usable once the sender is approved).
    defaultMonthlyQuota: num(env.TRIAL_QUOTA ?? env.MONTHLY_QUOTA, 1000),
    appName: env.APP_NAME || 'Dakbox',

    // People who can review senders. Comma-separated emails.
    adminEmails: list(env.ADMIN_EMAILS).map((s) => s.toLowerCase()),

    // Payments. Razorpay for India (INR, UPI, cards, netbanking). Dodo Payments, as merchant of record, for cards from
    // everywhere else, and for India too when Razorpay is not set up and DODO_PRODUCTS_INR is.
    razorpay: { keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET, webhookSecret: env.RAZORPAY_WEBHOOK_SECRET },
    dodo: {
      apiKey: env.DODO_API_KEY,
      webhookSecret: env.DODO_WEBHOOK_SECRET, // two, separated by a comma, while you change it
      env: env.DODO_ENV || 'test',
      baseUrl: env.DODO_ENV === 'live' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com',
      products: usd.products, productsInr: inr.products, badProducts: [...usd.bad, ...inr.bad],
    },
    // A stand-in checkout that gives plans away, for development. Never on by default once real mail can go out.
    paymentsMock: env.PAYMENTS_MOCK ? env.PAYMENTS_MOCK === 'true' : !production && !sendingEnabled,
    // Seller details printed on GST invoices and the policy pages.
    seller: { name: env.SELLER_NAME || 'Your company name', address: env.SELLER_ADDRESS || 'Registered address', gstin: env.SELLER_GSTIN || '', state: env.SELLER_STATE || 'KA' },
    // Fills the [bracketed] blanks on the website. Anything left out stays visible as a blank.
    site: {
      company: env.SELLER_NAME, address: env.SELLER_ADDRESS, gstin: env.SELLER_GSTIN,
      businessType: env.BUSINESS_TYPE, city: env.BUSINESS_CITY, founder: env.FOUNDER_NAME, phone: env.BUSINESS_PHONE,
      supportEmail: env.SUPPORT_EMAIL, abuseEmail: env.ABUSE_EMAIL, privacyEmail: env.PRIVACY_EMAIL, privacyOfficer: env.PRIVACY_OFFICER,
      dataRegion: env.DATA_REGION, retentionDays: env.RETENTION_DAYS || '30',
      policiesFinal: env.POLICIES_FINAL === 'true',
    },
  };
}

// Looks for settings that would break the app or lose money. Errors stop the start; warnings are printed.
export function checkConfig(c) {
  const errors = [], warnings = [];
  const inProduction = c.production ? errors : warnings;
  const dodo = c.dodo, rz = c.razorpay;

  for (const [name, v] of Object.entries({ PORT: c.port, TRUST_PROXY: c.trustProxy, BATCH_SIZE: c.batchSize, SEND_CONCURRENCY: c.sendConcurrency, TICK_MS: c.tickMs, TRIAL_QUOTA: c.defaultMonthlyQuota, STAGE_WAIT_MINUTES: c.stageWaitMs })) {
    if (!Number.isFinite(v) || v < 0) errors.push(`${name} has to be a number.`);
  }
  let url; try { url = new URL(c.baseUrl); } catch { errors.push('BASE_URL is not a valid address. Example: https://mail.example.com'); }
  const local = url && isLocal(c.baseUrl);
  if (url && c.production && url.protocol !== 'https:' && !local) errors.push('BASE_URL has to start with https:// in production. Sign-in cookies and unsubscribe links depend on it.');
  if (local && c.sendingEnabled) inProduction.push('BASE_URL is still localhost, so the unsubscribe links in sent mail would lead nowhere.');
  if (c.secretIsEphemeral) inProduction.push('APP_SECRET is not set, so unsubscribe links in sent mail stop working after a restart.');
  else if (c.secret.length < 32) inProduction.push('APP_SECRET is too short. Use at least 32 random characters.');

  if (!['outbox', 'smtp', 'ses'].includes(c.provider)) errors.push('EMAIL_PROVIDER has to be outbox, smtp or ses.');
  if (c.sendingEnabled && c.provider === 'ses') {
    if (!c.ses.accessKeyId || !c.ses.secretAccessKey) errors.push('Sending through SES needs AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.');
    if (!c.ses.configurationSet || !c.snsTopics.length) inProduction.push('SES_CONFIGURATION_SET and SNS_TOPIC_ARN are needed, or bounces and complaints never reach the app and bad lists are not stopped.');
  }
  if (c.sendingEnabled && c.provider === 'smtp' && !c.smtp.host) errors.push('Sending through SMTP needs SMTP_HOST.');
  if (c.sendingEnabled && !c.noticeFrom) warnings.push(`NOTICE_FROM is not set, so sign-up and password emails come from notices@${url?.hostname}. That domain has to be verified with your mail provider.`);
  if (c.production && !c.sendingEnabled) warnings.push('SENDING_ENABLED is not "true": no email leaves the server, sign-up confirmations included.');
  if (!c.adminEmails.length) warnings.push('ADMIN_EMAILS is empty, so nobody can approve new senders.');

  if (!['test', 'live'].includes(dodo.env)) errors.push('DODO_ENV has to be test or live.');
  if (dodo.badProducts?.length) errors.push(`DODO_PRODUCTS has entries that don't match a plan: ${dodo.badProducts.join(', ')}. Use plan:product_id, with ${paidPlans().map((p) => p.id).join(', ')}.`);
  if (dodo.apiKey) {
    const mode = /^dodo_(test|live)_/.exec(dodo.apiKey)?.[1];
    if (mode && mode !== dodo.env) errors.push(`DODO_API_KEY is a ${mode} key, but DODO_ENV is ${dodo.env}.`);
    const missing = paidPlans().filter((p) => !dodo.products[p.id]).map((p) => p.id);
    if (missing.length) warnings.push(`Not for sale by card, because DODO_PRODUCTS lacks a product: ${missing.join(', ')}.`);
    const bad = list(dodo.webhookSecret).filter((s) => !/^whsec_[A-Za-z0-9+/=_-]{16,}$/.test(s));
    if (bad.length) errors.push('DODO_WEBHOOK_SECRET should start with whsec_. Copy it from the webhook\'s page in the Dodo dashboard.');
    if (!dodo.webhookSecret) (dodo.env === 'live' ? inProduction : warnings).push('DODO_WEBHOOK_SECRET is not set. Payments are still confirmed when the buyer returns, but refunds and disputes are only noticed once a day.');
  } else if (Object.keys(dodo.products).length || dodo.webhookSecret) warnings.push('Dodo settings are present but DODO_API_KEY is not, so Dodo Payments is off.');
  if (dodo.apiKey && !rz.keyId && !Object.keys(dodo.productsInr || {}).length) warnings.push('Buyers in India can\'t pay yet: set the Razorpay keys or DODO_PRODUCTS_INR.');
  if (rz.keyId && !rz.webhookSecret) warnings.push('RAZORPAY_WEBHOOK_SECRET is not set, so a payment is missed if the buyer closes the window too early.');
  if (rz.keyId?.startsWith('rzp_live_') && !c.site.company) errors.push('SELLER_NAME and SELLER_ADDRESS are needed: they are printed on the GST invoices for live Razorpay payments.');
  if (c.sendingEnabled && ((dodo.apiKey && dodo.env !== 'live') || rz.keyId?.startsWith('rzp_test_'))) warnings.push('Payments are in test mode while real email can go out: anyone you approve can get a plan with a test card.');
  if (c.paymentsMock && (c.production || c.sendingEnabled)) warnings.push('PAYMENTS_MOCK is on: approved accounts can take plans without paying. Turn it off before launch.');
  return { errors, warnings };
}

export const config = loadConfig();
