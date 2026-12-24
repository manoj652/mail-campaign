import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Each entry upgrades the database by one version (PRAGMA user_version). Never edit an entry that has shipped: add a new one.
const MIGRATIONS = [
  // 1: the first release. IF NOT EXISTS lets databases made before versions were tracked pass straight through.
  `
    CREATE TABLE IF NOT EXISTS workspaces (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL,
      from_name TEXT, from_email TEXT, reply_to TEXT, postal_address TEXT,
      status TEXT NOT NULL DEFAULT 'active',          -- active | blocked
      blocked_reason TEXT, monthly_quota INTEGER NOT NULL,
      domain_verified INTEGER NOT NULL DEFAULT 0, domain_check TEXT,
      -- Plan: prepaid 30-day periods. Usage counts from period_start.
      plan TEXT NOT NULL DEFAULT 'trial', period_start TEXT NOT NULL DEFAULT (datetime('now')), period_end TEXT,
      -- Sender review: new -> pending (application sent) -> approved | rejected. Nothing is sent before approval.
      review_status TEXT NOT NULL DEFAULT 'new', review_note TEXT, reviewed_at TEXT, reviewed_by TEXT,
      website TEXT, business_desc TEXT, list_source TEXT, expected_volume INTEGER, applied_at TEXT,
      -- Billing profile, for GST invoices.
      billing_name TEXT, billing_country TEXT NOT NULL DEFAULT 'IN', billing_state TEXT, billing_gstin TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
      email TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
      email TEXT NOT NULL, name TEXT, tags TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,                           -- pending | subscribed | unsubscribed | bounced | complained | erased
      consent_source TEXT NOT NULL, consent_at TEXT NOT NULL, consent_ip TEXT,
      first_sent_at TEXT, last_sent_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (workspace_id, email)
    );
    CREATE TABLE IF NOT EXISTS suppressions (
      workspace_id INTEGER NOT NULL, email TEXT NOT NULL, reason TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (workspace_id, email)
    );
    -- Proof of consent and of every opt-out (GDPR, CAN-SPAM, DPDP Act).
    CREATE TABLE IF NOT EXISTS consent_log (
      id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL, email TEXT NOT NULL,
      action TEXT NOT NULL, source TEXT, ip TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
      name TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', preheader TEXT NOT NULL DEFAULT '',
      body_md TEXT NOT NULL DEFAULT '', tag TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',           -- draft | sending | paused | sent | stopped
      status_reason TEXT, stage INTEGER NOT NULL DEFAULT 0, stage_started_at INTEGER,
      ai_model TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), started_at TEXT, finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS links (
      id INTEGER PRIMARY KEY, campaign_id INTEGER NOT NULL REFERENCES campaigns(id), url TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
      contact_id INTEGER NOT NULL REFERENCES contacts(id), stage INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'queued',          -- queued | sending | sent | failed | skipped
      provider_id TEXT, error TEXT, sent_at TEXT,
      opened_at TEXT, clicked_at TEXT, bounced_at TEXT, complained_at TEXT, unsubscribed_at TEXT,
      UNIQUE (campaign_id, contact_id)
    );
    CREATE INDEX IF NOT EXISTS messages_provider ON messages(provider_id);
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
      provider TEXT NOT NULL,                         -- razorpay | dodo | mock
      plan TEXT NOT NULL, currency TEXT NOT NULL,
      amount INTEGER NOT NULL, tax INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,  -- our price, in minor units (paise, cents)
      status TEXT NOT NULL DEFAULT 'created',         -- created | processing | review | paid | failed | expired
      provider_order_id TEXT, provider_payment_id TEXT, invoice_no TEXT UNIQUE,
      buyer_name TEXT, buyer_gstin TEXT, buyer_state TEXT, buyer_country TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), paid_at TEXT
    );
    CREATE INDEX IF NOT EXISTS payments_order ON payments(provider_order_id);
    CREATE TABLE IF NOT EXISTS admin_actions (
      id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL, admin_email TEXT NOT NULL,
      action TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL, campaign_id INTEGER, message_id INTEGER,
      type TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `,

  // 2: confirmed emails and password resets, refunds and disputes, safe retries, and indexes for the busy queries.
  `
    ALTER TABLE users ADD COLUMN email_verified_at TEXT;
    -- Session tokens are stored hashed from here on. Old rows can't be converted, so everyone signs in once more.
    DELETE FROM sessions;
    CREATE INDEX sessions_user ON sessions(user_id);
    CREATE TABLE auth_tokens (
      hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL,                             -- verify | reset
      expires_at INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX auth_tokens_user ON auth_tokens(user_id, kind);

    ALTER TABLE messages ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE messages ADD COLUMN claimed_at INTEGER;   -- when "sending" began
    ALTER TABLE messages ADD COLUMN retry_at INTEGER;     -- not before this time
    CREATE INDEX messages_queue ON messages(campaign_id, status, stage, attempts, id);
    CREATE INDEX messages_sent ON messages(campaign_id, sent_at) WHERE status='sent';
    CREATE INDEX messages_sending ON messages(claimed_at) WHERE status='sending';
    CREATE INDEX messages_bounced ON messages(campaign_id) WHERE bounced_at IS NOT NULL;
    CREATE INDEX messages_complained ON messages(campaign_id) WHERE complained_at IS NOT NULL;
    ALTER TABLE campaigns ADD COLUMN resumed_at TEXT; -- after a pause, the pause limits look only at mail sent since then
    CREATE INDEX messages_contact ON messages(contact_id);
    CREATE INDEX links_campaign ON links(campaign_id);
    CREATE INDEX campaigns_workspace ON campaigns(workspace_id);
    CREATE INDEX campaigns_status ON campaigns(status);
    CREATE INDEX contacts_status ON contacts(workspace_id, status);
    CREATE INDEX consent_log_workspace ON consent_log(workspace_id, action);
    CREATE INDEX events_message ON events(message_id);

    -- A payment records what was agreed (amount, tax, total) and, separately, what the provider really charged and settled.
    ALTER TABLE payments ADD COLUMN provider_product TEXT;
    ALTER TABLE payments ADD COLUMN idempotency_key TEXT;
    ALTER TABLE payments ADD COLUMN fail_code TEXT;
    ALTER TABLE payments ADD COLUMN charged_total INTEGER;
    ALTER TABLE payments ADD COLUMN charged_tax INTEGER;
    ALTER TABLE payments ADD COLUMN charged_currency TEXT;
    ALTER TABLE payments ADD COLUMN settled_total INTEGER;
    ALTER TABLE payments ADD COLUMN settled_currency TEXT;
    ALTER TABLE payments ADD COLUMN refund_state TEXT;    -- partial | full
    ALTER TABLE payments ADD COLUMN dispute_state TEXT;   -- open | won | lost
    ALTER TABLE payments ADD COLUMN period_start TEXT;    -- the 30 days this payment bought
    ALTER TABLE payments ADD COLUMN period_end TEXT;
    ALTER TABLE payments ADD COLUMN next_check_at INTEGER; -- when to ask the provider again; NULL = no need
    ALTER TABLE payments ADD COLUMN checks INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX payments_workspace ON payments(workspace_id);
    CREATE INDEX payments_provider_payment ON payments(provider_payment_id);
    CREATE INDEX payments_due ON payments(next_check_at) WHERE next_check_at IS NOT NULL;
    UPDATE payments SET period_start=paid_at, period_end=datetime(paid_at, '+30 days') WHERE status='paid' AND paid_at IS NOT NULL;

    CREATE TABLE refunds (
      id TEXT PRIMARY KEY, payment_id INTEGER NOT NULL REFERENCES payments(id),
      amount INTEGER, currency TEXT, status TEXT NOT NULL, is_partial INTEGER NOT NULL DEFAULT 0, reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX refunds_payment ON refunds(payment_id);
    CREATE TABLE disputes (
      id TEXT PRIMARY KEY, payment_id INTEGER NOT NULL REFERENCES payments(id),
      amount TEXT, currency TEXT, state TEXT NOT NULL, provider_status TEXT, reason TEXT, respond_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX disputes_payment ON disputes(payment_id);
    -- Webhooks can arrive more than once; each id is handled once.
    CREATE TABLE webhook_events (
      provider TEXT NOT NULL, id TEXT NOT NULL, type TEXT, result TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (provider, id)
    );

    -- Which payment gave the current plan, and why a plan ended early.
    ALTER TABLE workspaces ADD COLUMN plan_payment_id INTEGER REFERENCES payments(id);
    ALTER TABLE workspaces ADD COLUMN plan_note TEXT;
    UPDATE workspaces SET plan_payment_id=(SELECT p.id FROM payments p WHERE p.workspace_id=workspaces.id AND p.status='paid' ORDER BY p.paid_at DESC, p.id DESC LIMIT 1) WHERE plan!='trial';
  `,
];
export const SCHEMA_VERSION = MIGRATIONS.length;

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  // busy_timeout: wait for a backup or a second process instead of failing at once.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

export function migrate(db, to = SCHEMA_VERSION) {
  const from = db.prepare('PRAGMA user_version').get().user_version;
  if (from > SCHEMA_VERSION) throw new Error(`This database was upgraded by a newer version of the app (schema ${from}; this code knows ${SCHEMA_VERSION}). Run the newer code, or restore a backup from before the upgrade.`);
  for (let v = from; v < to; v++) tx(db, () => { db.exec(MIGRATIONS[v]); db.exec(`PRAGMA user_version = ${v + 1}`); });
}

// Run fn inside one transaction: all of it is saved, or none. Calls can be nested. fn must not be async,
// because other requests would then write inside the same transaction.
const depth = new WeakMap();
export function tx(db, fn) {
  const d = depth.get(db) || 0;
  db.exec(d ? `SAVEPOINT tx${d}` : 'BEGIN IMMEDIATE');
  depth.set(db, d + 1);
  try {
    const r = fn();
    if (r instanceof Promise) throw new Error('tx() needs a function that is not async');
    db.exec(d ? `RELEASE tx${d}` : 'COMMIT');
    return r;
  } catch (e) {
    db.exec(d ? `ROLLBACK TO tx${d}; RELEASE tx${d}` : 'ROLLBACK');
    throw e;
  } finally { depth.set(db, d); }
}
