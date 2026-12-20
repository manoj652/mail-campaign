import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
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
      status TEXT NOT NULL,                           -- pending | subscribed | unsubscribed | bounced | complained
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
      status TEXT NOT NULL DEFAULT 'queued',          -- queued | sent | failed | skipped
      provider_id TEXT, error TEXT, sent_at TEXT,
      opened_at TEXT, clicked_at TEXT, bounced_at TEXT, complained_at TEXT, unsubscribed_at TEXT,
      UNIQUE (campaign_id, contact_id)
    );
    CREATE INDEX IF NOT EXISTS messages_provider ON messages(provider_id);
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
      provider TEXT NOT NULL,                         -- razorpay | dodo | mock
      plan TEXT NOT NULL, currency TEXT NOT NULL,
      amount INTEGER NOT NULL, tax INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,  -- minor units (paise, cents)
      status TEXT NOT NULL DEFAULT 'created',         -- created | paid | failed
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
  `);
  return db;
}

// Run fn inside one transaction.
export function tx(db, fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
