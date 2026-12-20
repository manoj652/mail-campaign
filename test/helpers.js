// Shared test setup: a real HTTP server on a random port, an in-memory database and the outbox provider.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config as base } from '../src/config.js';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { outboxProvider } from '../src/providers/index.js';

export async function setup(over = {}) {
  const outboxDir = mkdtempSync(join(tmpdir(), 'outbox-'));
  const config = { ...base, secret: 'test-secret', outboxDir, sendingEnabled: false, aiEnabled: false, webhookSecret: 'hook', stageWaitMs: 0, adminEmails: [], paymentsMock: true, ...over };
  const app = await createApp({ config, db: openDb(':memory:'), provider: outboxProvider(outboxDir), fetchImpl: over.fetchImpl });
  await new Promise((r) => app.server.listen(0, r));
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
  const emls = () => readdirSync(outboxDir).sort().map((f) => readFileSync(join(outboxDir, f), 'utf8'));
  const html = (raw) => { const parts = raw.split(/\r\n--b_[0-9a-f]+/); const h = parts.find((p) => p.includes('text/html')); return Buffer.from(h.split('\r\n\r\n')[1], 'base64').toString(); };
  const drain = async () => { for (let i = 0; i < 50; i++) { await app.sender.tick(); const c = app.db.prepare("SELECT COUNT(*) n FROM campaigns WHERE status='sending'").get().n; if (!c) break; } };
  const approve = (email) => app.db.prepare("UPDATE workspaces SET review_status='approved' WHERE id=(SELECT workspace_id FROM users WHERE email=?)").run(email);
  return { app, config, call, client, emls, html, drain, approve, origin, close: () => app.stop() };
}

// A signed-up sender with From and postal address set, approved by review.
export async function readyAccount(t, { approve = true } = {}) {
  assert.equal((await t.call('POST', '/api/signup', { email: 'owner@ashasbakery.in', password: 'longpassword1', workspace: "Asha's Bakery" })).status, 200);
  await t.call('PUT', '/api/workspace', { from_email: 'news@ashasbakery.in', from_name: "Asha's Bakery", postal_address: '12 MG Road, Bengaluru 560001, India' });
  if (approve) t.approve('owner@ashasbakery.in');
}
