// Settings come from environment variables. See .env.example.
import { randomBytes } from 'node:crypto';

const env = process.env;
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  port: num(env.PORT, 3000),
  baseUrl: (env.BASE_URL || `http://localhost:${num(env.PORT, 3000)}`).replace(/\/$/, ''),
  dbPath: env.DB_PATH || 'data/app.db',
  outboxDir: env.OUTBOX_DIR || 'data/outbox',
  // Signs unsubscribe, tracking and confirmation links. Set a fixed value in production,
  // or every link in sent mail stops working after a restart.
  secret: env.APP_SECRET || randomBytes(32).toString('hex'),
  secretIsEphemeral: !env.APP_SECRET,

  // Real sending is off unless this is "true". With it off, every provider writes to the outbox.
  sendingEnabled: env.SENDING_ENABLED === 'true',
  provider: env.EMAIL_PROVIDER || 'outbox', // outbox | smtp | ses
  smtp: { host: env.SMTP_HOST, port: num(env.SMTP_PORT, 587), user: env.SMTP_USER, pass: env.SMTP_PASS, secure: env.SMTP_SECURE === 'true' },
  ses: {
    region: env.AWS_REGION || 'ap-south-1',
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    sessionToken: env.AWS_SESSION_TOKEN,
    configurationSet: env.SES_CONFIGURATION_SET,
  },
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
  batchSize: num(env.BATCH_SIZE, 50),
  tickMs: num(env.TICK_MS, 2000),
  // Free allowance before a plan is bought (only usable once the sender is approved).
  defaultMonthlyQuota: num(env.TRIAL_QUOTA ?? env.MONTHLY_QUOTA, 1000),
  appName: env.APP_NAME || 'Mail Campaigns',

  // People who can review senders. Comma-separated emails.
  adminEmails: String(env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),

  // Payments. Razorpay for India (INR, UPI, cards, netbanking); Dodo Payments as merchant of record for foreign cards.
  // Use test-mode keys until launch. With no keys outside production, a local mock checkout stands in.
  razorpay: { keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET, webhookSecret: env.RAZORPAY_WEBHOOK_SECRET },
  dodo: {
    apiKey: env.DODO_API_KEY, webhookSecret: env.DODO_WEBHOOK_SECRET,
    baseUrl: env.DODO_ENV === 'live' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com',
    // plan:product_id pairs, e.g. "starter:pdt_123,growth:pdt_456"
    products: Object.fromEntries(String(env.DODO_PRODUCTS || '').split(',').map((p) => p.split(':').map((x) => x.trim())).filter(([k, v]) => k && v)),
  },
  paymentsMock: env.PAYMENTS_MOCK ? env.PAYMENTS_MOCK === 'true' : env.NODE_ENV !== 'production',
  // Seller details printed on GST invoices.
  seller: { name: env.SELLER_NAME || 'Your company name', address: env.SELLER_ADDRESS || 'Registered address', gstin: env.SELLER_GSTIN || '', state: env.SELLER_STATE || 'KA' },
};
