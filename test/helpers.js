// Shared test setup: a real HTTP server on a random port, an in-memory database and the outbox provider.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { outboxProvider } from '../src/providers/index.js';

process.env.LOG_LEVEL ??= 'silent'; // set LOG_LEVEL=debug to see what the server says during a test
const base = loadConfig({}); // the settings of someone who has set nothing

// `provider` may be a function that gets the outbox, so a test can make some emails fail and let the rest through.
export async function setup({ fetchImpl, aiClient, resolver, provider, db = openDb(':memory:'), ...over } = {}) {
  const outboxDir = mkdtempSync(join(tmpdir(), 'outbox-')), outbox = outboxProvider(outboxDir);
  const config = { ...base, secret: 'test-secret', outboxDir, webhookSecret: 'hook', stageWaitMs: 0, paymentsMock: true, ...over };
  const noNetwork = async (url) => { throw new Error(`A test tried to reach ${url}`); };
  const app = await createApp({ config, db, provider: provider ? provider(outbox) : outbox, fetchImpl: fetchImpl || noNetwork, aiClient, resolver, sleep: async () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  config.baseUrl = origin;
  // Each client keeps its own session cookie, so a test can act as the sender and as an admin.
  const client = () => {
    let cookie = '';
    return async (method, path, body, headers = {}) => {
      const r = await fetch(origin + path, { method, redirect: 'manual', headers: { ...(body ? { 'content-type': 'application/json' } : {}), cookie, ...headers }, body: body && typeof body !== 'string' ? JSON.stringify(body) : body });
      const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
      const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
      return { status: r.status, data, headers: r.headers };
    };
  };
  const call = client();
  const mails = () => readdirSync(outboxDir).filter((f) => f.endsWith('.eml')).sort().map((f) => readFileSync(join(outboxDir, f), 'utf8'));
  // Everything except the "Confirm your email" notice that every new account gets.
  const emls = () => mails().filter((m) => !/^Subject: Confirm your email for/m.test(m));
  const html = (raw) => { const parts = raw.split(/\r\n--b_[0-9a-f]+/); const h = parts.find((p) => p.includes('text/html')); return Buffer.from(h.split('\r\n\r\n')[1], 'base64').toString(); };
  const drain = async () => { for (let i = 0; i < 50; i++) { await app.sender.tick(); const c = app.db.prepare("SELECT COUNT(*) n FROM campaigns WHERE status='sending'").get().n; if (!c) break; } };
  const approve = (email) => app.db.prepare("UPDATE workspaces SET review_status='approved' WHERE id=(SELECT workspace_id FROM users WHERE email=?)").run(email);
  const verify = (email) => app.db.prepare("UPDATE users SET email_verified_at=datetime('now') WHERE email=?").run(email);
  // Notices go out in the background, so wait for one instead of assuming it is there.
  const waitFor = async (what, ms = 3000) => { for (const end = Date.now() + ms; ;) { const v = await what(); if (v) return v; if (Date.now() > end) throw new Error(`Waited ${ms} ms for: ${what}`); await new Promise((r) => setTimeout(r, 10)); } };
  return { app, config, call, client, mails, emls, html, drain, approve, verify, waitFor, origin, close: () => app.stop(1000) };
}

// A signed-up sender with a confirmed address, From and postal address set, approved by review.
export async function readyAccount(t, { approve = true, call = t.call, email = 'owner@ashasbakery.in', name = "Asha's Bakery" } = {}) {
  assert.equal((await call('POST', '/api/signup', { email, password: 'longpassword1', workspace: name })).status, 200);
  t.verify(email);
  await call('PUT', '/api/workspace', { from_email: `news@${email.split('@')[1]}`, from_name: name, postal_address: '12 MG Road, Bengaluru 560001, India' });
  if (approve) t.approve(email);
}

// Contacts plus a draft campaign to them.
export async function draftFor(t, emails, { call = t.call, ...over } = {}) {
  const r = await call('POST', '/api/contacts/import', { csv: `email\n${emails.join('\n')}\n`, consent_source: 'Checkout opt-in box', attested: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const c = await call('POST', '/api/campaigns', { name: 'News', subject: 'Diwali boxes are back', body_md: 'Hello {{first_name}}', ...over });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  return c.data.id;
}
