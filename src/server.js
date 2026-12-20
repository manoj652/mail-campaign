// HTTP server: the app's API, the public tracking, unsubscribe and sign-up pages, and webhooks.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config as defaultConfig } from './config.js';
import { openDb, tx } from './db.js';
import { hashPassword, checkPassword, newToken, sign, verify } from './security.js';
import { checkEmail } from './validate.js';
import { importContacts, signupPending, confirmContact, unsubscribeContact } from './contacts.js';
import { createSender, preflight, audienceQuery } from './sender.js';
import { lintCampaign, markdownToHtml, renderEmail, renderText, markdownToText, esc } from './content.js';
import { buildMime } from './mime.js';
import { draftCampaign } from './ai.js';
import { makeProvider } from './providers/index.js';
import { handleSes, handleGeneric } from './webhooks.js';
import { checkDomain } from './domain.js';
import { PLANS, paidPlans, priceOf, allowance } from './plans.js';
import { createBilling, gstLines, INDIAN_STATES, GSTIN_RE } from './billing.js';
import { renderPage } from './pages.js';
import { submitApplication, listForAdmin, detailForAdmin, adminAction } from './review.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const SESSION_DAYS = 14;
const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

function page(title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:460px;margin:12vh auto;padding:0 20px;color:#0f1f1b;line-height:1.5}
input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #8a9a95;width:100%;box-sizing:border-box;margin:6px 0}
button{background:#00463c;color:#fff;border:0;border-radius:999px;font-weight:600;cursor:pointer}.muted{color:#4d615b;font-size:14px}</style></head><body>${inner}</body></html>`;
}

export async function createApp({ config = defaultConfig, db = openDb(config.dbPath), provider, fetchImpl = fetch, aiClient } = {}) {
  provider ||= await makeProvider(config);
  const sender = createSender({ db, config, provider });
  const billing = createBilling({ db, config, fetchImpl });
  const isAdmin = (u) => Boolean(u && config.adminEmails.includes(u.email));
  const requireAdmin = (u) => { if (!isAdmin(u)) throw fail(403, 'Admins only.'); };

  // Account notices (not marketing): review results and new applications.
  async function notify(to, subject, bodyMd) {
    if (!to) return;
    const ws0 = { name: config.appName, from_name: config.appName, postal_address: config.seller.address };
    const html = renderEmail({ bodyHtml: markdownToHtml(bodyMd), preheader: subject, workspace: ws0, unsubscribeUrl: `${config.baseUrl}/app` })
      .replace(/You are receiving this[\s\S]*?<br>/, 'Account notice.<br>');
    const from = process.env.NOTICE_FROM || `notices@${new URL(config.baseUrl).hostname}`;
    const { raw } = buildMime({ fromName: config.appName, fromEmail: from, to, subject, html, text: markdownToText(bodyMd) });
    try { await provider.send({ raw, from, to, tags: { kind: 'notice' } }); } catch (e) { console.error('notice failed', e.message); }
  }
  const loginAttempts = new Map();

  const readBody = (req, limit = 5_000_000) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(fail(413, 'Upload too large (5 MB max).')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
  const json = async (req) => { const t = await readBody(req); try { return t ? JSON.parse(t) : {}; } catch { throw fail(400, 'Bad JSON.'); } };
  const form = async (req) => Object.fromEntries(new URLSearchParams(await readBody(req, 20_000)));
  const ipOf = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  const cookie = (req, name) => (req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).find(([k]) => k === name)?.[1];
  const secure = config.baseUrl.startsWith('https:');

  function currentUser(req) {
    const t = cookie(req, 'sid');
    if (!t) return null;
    const s = db.prepare('SELECT s.user_id, s.expires_at, u.email, u.workspace_id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(t);
    if (!s || s.expires_at < Date.now()) return null;
    return s;
  }
  function startSession(res, userId) {
    const t = newToken();
    db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)').run(t, userId, Date.now() + SESSION_DAYS * 864e5);
    res.setHeader('Set-Cookie', `sid=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure ? '; Secure' : ''}`);
  }
  function throttleLogin(ip) {
    const now = Date.now(), list = (loginAttempts.get(ip) || []).filter((t) => now - t < 15 * 60_000);
    list.push(now); loginAttempts.set(ip, list);
    if (list.length > 20) throw fail(429, 'Too many attempts. Try again in 15 minutes.');
  }
  const ws = (id) => db.prepare('SELECT * FROM workspaces WHERE id=?').get(id);
  const campaignOf = (u, id) => { const c = db.prepare('SELECT * FROM campaigns WHERE id=? AND workspace_id=?').get(id, u.workspace_id); if (!c) throw fail(404, 'Campaign not found.'); return c; };

  function campaignStats(id) {
    const r = db.prepare(`SELECT COUNT(*) total, SUM(status='queued') queued, SUM(status='sent') sent, SUM(status='failed') failed, SUM(status='skipped') skipped,
      SUM(opened_at IS NOT NULL) opened, SUM(clicked_at IS NOT NULL) clicked, SUM(bounced_at IS NOT NULL) bounced,
      SUM(complained_at IS NOT NULL) complained, SUM(unsubscribed_at IS NOT NULL) unsubscribed FROM messages WHERE campaign_id=?`).get(id);
    for (const k in r) r[k] = r[k] || 0;
    const pct = (n) => (r.sent ? Math.round((1000 * n) / r.sent) / 10 : 0);
    return { ...r, openRate: pct(r.opened), clickRate: pct(r.clicked), bounceRate: pct(r.bounced), complaintRate: pct(r.complained), unsubscribeRate: pct(r.unsubscribed) };
  }

  async function sendConfirmation(w, contact) {
    const link = `${config.baseUrl}/confirm/${sign(config.secret, 'confirm', { c: contact.contactId })}`;
    const unsub = `${config.baseUrl}/u/${sign(config.secret, 'u', { w: w.id, c: contact.contactId, m: null })}`;
    const body = `# Please confirm\n\nYou (or someone using your address) asked to get emails from ${w.from_name || w.name}.\n\n[button: Yes, subscribe me](${link})\n\nIf this wasn't you, ignore this email and you won't hear from us again.`;
    const html = renderEmail({ bodyHtml: markdownToHtml(body), preheader: 'One click to confirm', workspace: w, unsubscribeUrl: unsub });
    const { raw } = buildMime({ fromName: w.from_name, fromEmail: w.from_email, to: contact.email, subject: `Confirm your subscription to ${w.from_name || w.name}`, html, text: renderText({ bodyText: markdownToText(body), workspace: w, unsubscribeUrl: unsub }), unsubscribeUrl: unsub });
    return provider.send({ raw, from: w.from_email, to: contact.email, tags: { workspace: w.id, kind: 'confirm' } });
  }

  function invoiceHtml(pay) {
    const money = (n) => `${pay.currency === 'INR' ? '₹' : '$'}${(n / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
    const plan = PLANS[pay.plan];
    const isTax = pay.currency === 'INR';
    const rows = [[`${config.appName} ${plan.name} plan: ${plan.emails.toLocaleString('en-IN')} emails, 30 days (SAC 998315)`, pay.amount], ...gstLines(pay, config.seller.state)];
    return page(`${isTax ? 'Tax invoice' : 'Receipt'} ${pay.invoice_no}`, `<h2>${isTax ? 'Tax invoice' : 'Receipt'}</h2>
      <p><b>${esc(config.seller.name)}</b><br>${esc(config.seller.address)}${config.seller.gstin ? `<br>GSTIN ${esc(config.seller.gstin)}` : ''}</p>
      <p>Invoice ${esc(pay.invoice_no)}<br>Date ${esc(String(pay.paid_at).slice(0, 10))}</p>
      <p>Billed to <b>${esc(pay.buyer_name)}</b>${pay.buyer_gstin ? `<br>GSTIN ${esc(pay.buyer_gstin)}` : ''}${pay.buyer_state ? `<br>Place of supply: ${esc(INDIAN_STATES[pay.buyer_state] || pay.buyer_state)}` : ''}</p>
      <table style="width:100%;border-collapse:collapse">${rows.map(([l, v]) => `<tr><td style="padding:6px 0;border-bottom:1px solid #e7e5e4">${esc(l)}</td><td style="text-align:right">${money(v)}</td></tr>`).join('')}
      <tr><td style="padding:6px 0"><b>Total</b></td><td style="text-align:right"><b>${money(pay.total)}</b></td></tr></table>
      <p class="muted">Paid via ${esc(pay.provider)}, reference ${esc(pay.provider_payment_id || '')}.${isTax ? '' : ' Our payment partner, the merchant of record, emails its own tax invoice.'}</p>`);
  }

  // ---------- API (signed-in) ----------
  const api = {
    'POST /api/signup': async (req, res) => {
      throttleLogin(ipOf(req));
      const b = await json(req);
      const chk = checkEmail(b.email);
      if (!chk.ok) throw fail(400, 'Enter a valid email address.');
      if (String(b.password || '').length < 10) throw fail(400, 'Use a password of at least 10 characters.');
      if (db.prepare('SELECT 1 FROM users WHERE email=?').get(chk.email)) throw fail(409, 'That email already has an account.');
      const userId = tx(db, () => {
        const w = db.prepare('INSERT INTO workspaces (name, from_name, monthly_quota) VALUES (?,?,?)').run(String(b.workspace || 'My business').slice(0, 80), String(b.workspace || '').slice(0, 80) || null, config.defaultMonthlyQuota);
        return Number(db.prepare('INSERT INTO users (workspace_id, email, pass_hash) VALUES (?,?,?)').run(w.lastInsertRowid, chk.email, hashPassword(String(b.password))).lastInsertRowid);
      });
      startSession(res, userId);
      return { ok: true };
    },
    'POST /api/login': async (req, res) => {
      throttleLogin(ipOf(req));
      const b = await json(req);
      const u = db.prepare('SELECT * FROM users WHERE email=?').get(String(b.email || '').trim().toLowerCase());
      if (!u || !checkPassword(String(b.password || ''), u.pass_hash)) throw fail(401, 'Wrong email or password.');
      startSession(res, u.id);
      return { ok: true };
    },
    'POST /api/logout': async (req, res) => {
      const t = cookie(req, 'sid'); if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(t);
      res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0'); return { ok: true };
    },
    'GET /api/me': async (req, res, u) => {
      const w = ws(u.workspace_id);
      const a = allowance(db, w);
      return { email: u.email, isAdmin: isAdmin(u), appName: config.appName, workspace: w, provider: provider.name, sendingEnabled: config.sendingEnabled, aiEnabled: config.aiEnabled || Boolean(aiClient), aiModel: config.aiModel,
        usage: { ...a, sentThisMonth: a.used }, signupFormUrl: `${config.baseUrl}/f/${sign(config.secret, 'form', { w: w.id })}` };
    },
    'PUT /api/workspace': async (req, res, u) => {
      const b = await json(req), w = ws(u.workspace_id);
      const from = b.from_email !== undefined ? String(b.from_email).trim().toLowerCase() : w.from_email;
      if (from && !checkEmail(from).ok && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(from)) throw fail(400, 'Enter a valid From address.');
      const domainChanged = from && w.from_email && from.split('@')[1] !== w.from_email.split('@')[1];
      db.prepare(`UPDATE workspaces SET name=?, from_name=?, from_email=?, reply_to=?, postal_address=?, domain_verified=CASE WHEN ? THEN 0 ELSE domain_verified END WHERE id=?`)
        .run(String(b.name ?? w.name).slice(0, 80), String(b.from_name ?? w.from_name ?? '').slice(0, 80), from || null, String(b.reply_to ?? w.reply_to ?? '').trim() || null, String(b.postal_address ?? w.postal_address ?? '').slice(0, 300), domainChanged ? 1 : 0, w.id);
      return ws(w.id);
    },
    'POST /api/workspace/check-domain': async (req, res, u) => {
      const b = await json(req), w = ws(u.workspace_id);
      if (!w.from_email) throw fail(400, 'Set a From address first.');
      const selectors = String(b.dkim_selectors || '').split(/[\s,]+/).filter(Boolean).slice(0, 5);
      const r = await checkDomain(w.from_email.split('@')[1], { dkimSelectors: selectors });
      db.prepare('UPDATE workspaces SET domain_verified=?, domain_check=? WHERE id=?').run(r.ok ? 1 : 0, JSON.stringify(r), w.id);
      return r;
    },
    'GET /api/usage': async (req, res, u) => allowance(db, ws(u.workspace_id)),
    'PUT /api/workspace/application': async (req, res, u) => {
      const w = submitApplication(db, ws(u.workspace_id), await json(req));
      for (const a of config.adminEmails) notify(a, `New sender to review: ${w.name}`, `# ${w.name} applied to send\n\n- **Website:** ${w.website}\n- **Expected volume:** ${w.expected_volume} a month\n\n[button: Review](${config.baseUrl}/app#admin/${w.id})`);
      return w;
    },

    // ---------- billing ----------
    'GET /api/plans': async () => ({ appName: config.appName, plans: Object.values(PLANS), gstRate: 0.18 }),
    'GET /api/billing': async (req, res, u) => {
      const w = ws(u.workspace_id);
      return { allowance: allowance(db, w), plans: paidPlans().map((p) => ({ ...p, priceINR: priceOf(p.id, 'INR'), priceUSD: priceOf(p.id, 'USD') })), methods: billing.methods, states: INDIAN_STATES,
        profile: { billing_name: w.billing_name, billing_country: w.billing_country, billing_state: w.billing_state, billing_gstin: w.billing_gstin }, review_status: w.review_status,
        payments: db.prepare("SELECT id, provider, plan, currency, total, status, invoice_no, created_at, paid_at FROM payments WHERE workspace_id=? AND status!='created' ORDER BY id DESC LIMIT 50").all(w.id) };
    },
    'PUT /api/billing/profile': async (req, res, u) => {
      const b = await json(req);
      const gstin = String(b.billing_gstin || '').trim().toUpperCase();
      if (gstin && !GSTIN_RE.test(gstin)) throw fail(400, 'That GSTIN does not look right (15 characters, like 29ABCDE1234F1Z5).');
      const country = String(b.billing_country || 'IN').toUpperCase().slice(0, 2);
      const state = country === 'IN' ? String(b.billing_state || '').toUpperCase() : null;
      if (country === 'IN' && state && !INDIAN_STATES[state]) throw fail(400, 'Pick your state.');
      db.prepare('UPDATE workspaces SET billing_name=?, billing_country=?, billing_state=?, billing_gstin=? WHERE id=?').run(String(b.billing_name || '').slice(0, 120) || null, country, state, gstin || null, u.workspace_id);
      return { ok: true };
    },
    'POST /api/billing/checkout': async (req, res, u) => billing.checkout(ws(u.workspace_id), u, await json(req)),
    'POST /api/billing/razorpay/verify': async (req, res, u) => billing.verifyRazorpayCheckout(ws(u.workspace_id), await json(req)),
    'GET /api/billing/invoices/:id': async (req, res, u, q, p) => {
      const pay = db.prepare("SELECT * FROM payments WHERE id=? AND workspace_id=? AND status='paid'").get(p.id, u.workspace_id);
      if (!pay) throw fail(404, 'Invoice not found.');
      return { __html: invoiceHtml(pay) };
    },

    // ---------- sender review (admins) ----------
    'GET /api/admin/workspaces': async (req, res, u, q) => { requireAdmin(u); return listForAdmin(db, q.get('status')); },
    'GET /api/admin/workspaces/:id': async (req, res, u, q, p) => { requireAdmin(u); return detailForAdmin(db, p.id); },
    'POST /api/admin/workspaces/:id/action': async (req, res, u, q, p) => {
      requireAdmin(u);
      const b = await json(req);
      const w = adminAction(db, u.email, p.id, b);
      const owner = db.prepare('SELECT email FROM users WHERE workspace_id=? ORDER BY id LIMIT 1').get(p.id)?.email;
      if (b.action === 'approve') notify(owner, `You're approved to send on ${config.appName}`, `# You're approved\n\nYou can now send campaigns to your subscribers.${b.note ? `\n\n${b.note}` : ''}\n\n[button: Open the app](${config.baseUrl}/app)`);
      if (b.action === 'reject') notify(owner, `Your ${config.appName} application`, `# We couldn't approve your account\n\n${b.note}\n\nReply to this email if you think we got it wrong.`);
      if (b.action === 'block') notify(owner, `Sending paused on your ${config.appName} account`, `# Sending is paused\n\n${b.note}\n\nReply to this email to talk to us.`);
      return w;
    },

    'GET /api/contacts': async (req, res, u, q) => {
      const where = ['workspace_id=?'], args = [u.workspace_id];
      if (q.get('status')) { where.push('status=?'); args.push(q.get('status')); }
      if (q.get('q')) { where.push('(email LIKE ? OR name LIKE ?)'); args.push(`%${q.get('q')}%`, `%${q.get('q')}%`); }
      const pageN = Math.max(0, Number(q.get('page') || 0));
      const rows = db.prepare(`SELECT id, email, name, tags, status, consent_source, consent_at, last_sent_at FROM contacts WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 100 OFFSET ?`).all(...args, pageN * 100);
      const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM contacts WHERE workspace_id=? GROUP BY status').all(u.workspace_id).map((r) => [r.status, r.n]));
      return { rows, counts };
    },
    'POST /api/contacts/import': async (req, res, u) => {
      const b = await json(req);
      return importContacts(db, u.workspace_id, { csv: b.csv, consentSource: b.consent_source, attested: b.attested === true, tag: String(b.tag || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''), ip: ipOf(req) });
    },
    'POST /api/contacts/:id/unsubscribe': async (req, res, u, q, p) => {
      const c = db.prepare('SELECT id FROM contacts WHERE id=? AND workspace_id=?').get(p.id, u.workspace_id);
      if (!c) throw fail(404, 'Contact not found.');
      unsubscribeContact(db, c.id, { source: 'admin', ip: ipOf(req) }); return { ok: true };
    },
    // Right to erasure: delete the person's data but keep the address on the do-not-mail list.
    'DELETE /api/contacts/:id': async (req, res, u, q, p) => {
      const c = db.prepare('SELECT * FROM contacts WHERE id=? AND workspace_id=?').get(p.id, u.workspace_id);
      if (!c) throw fail(404, 'Contact not found.');
      tx(db, () => {
        db.prepare("INSERT OR IGNORE INTO suppressions (workspace_id, email, reason) VALUES (?,?,'erased')").run(u.workspace_id, c.email);
        db.prepare('DELETE FROM messages WHERE contact_id=?').run(c.id);
        db.prepare('DELETE FROM contacts WHERE id=?').run(c.id);
      });
      return { ok: true };
    },

    'GET /api/campaigns': async (req, res, u) => db.prepare('SELECT id, name, subject, status, status_reason, tag, created_at, started_at, finished_at FROM campaigns WHERE workspace_id=? ORDER BY id DESC').all(u.workspace_id)
      .map((c) => ({ ...c, stats: campaignStats(c.id) })),
    'POST /api/campaigns': async (req, res, u) => {
      const b = await json(req);
      const r = db.prepare('INSERT INTO campaigns (workspace_id, name, subject, preheader, body_md, tag, ai_model) VALUES (?,?,?,?,?,?,?)')
        .run(u.workspace_id, String(b.name || 'Untitled campaign').slice(0, 120), String(b.subject || ''), String(b.preheader || ''), String(b.body_md || ''), String(b.tag || ''), b.ai_model || null);
      return campaignOf(u, r.lastInsertRowid);
    },
    'GET /api/campaigns/:id': async (req, res, u, q, p) => {
      const c = campaignOf(u, p.id), w = ws(u.workspace_id);
      const audience = db.prepare(audienceQuery(c.tag)).all(...(c.tag ? [w.id, c.tag] : [w.id])).length;
      return { ...c, stats: campaignStats(c.id), lint: lintCampaign(c), preflight: preflight(db, config, provider.name, w, c), audience,
        preview: renderEmail({ bodyHtml: markdownToHtml(c.body_md.replaceAll('{{first_name}}', 'Asha')), preheader: c.preheader, workspace: w, unsubscribeUrl: '#unsubscribe' }) };
    },
    'PUT /api/campaigns/:id': async (req, res, u, q, p) => {
      const c = campaignOf(u, p.id);
      if (c.status !== 'draft') throw fail(409, 'Only drafts can be edited.');
      const b = await json(req);
      db.prepare('UPDATE campaigns SET name=?, subject=?, preheader=?, body_md=?, tag=?, ai_model=COALESCE(?, ai_model) WHERE id=?')
        .run(String(b.name ?? c.name).slice(0, 120), String(b.subject ?? c.subject), String(b.preheader ?? c.preheader), String(b.body_md ?? c.body_md), String(b.tag ?? c.tag), b.ai_model ?? null, c.id);
      return api['GET /api/campaigns/:id'](req, res, u, q, p);
    },
    'POST /api/campaigns/:id/send': async (req, res, u, q, p) => ({ ...sender.start(u.workspace_id, Number(p.id)), provider: provider.name }),
    'POST /api/campaigns/:id/pause': async (req, res, u, q, p) => {
      const c = campaignOf(u, p.id);
      if (c.status !== 'sending') throw fail(409, 'Only a campaign that is sending can be paused.');
      db.prepare("UPDATE campaigns SET status='paused', status_reason='Paused by you.' WHERE id=?").run(c.id); return { ok: true };
    },
    // A test goes only to the signed-in user's own address, so it can't be used to mail strangers.
    'POST /api/campaigns/:id/test': async (req, res, u, q, p) => {
      const c = campaignOf(u, p.id), w = ws(u.workspace_id);
      const problems = preflight(db, config, provider.name, w, c, { test: true });
      if (problems.length) throw fail(422, problems[0], { problems });
      const fake = { id: 0, email: u.email, name: 'Test' };
      const r = await sender.sendOne(w, { ...c, subject: `[Test] ${c.subject}` }, { id: 0 }, fake, []);
      return { ok: true, to: u.email, provider: provider.name, id: r.id };
    },
    'POST /api/ai/draft': async (req, res, u) => {
      const b = await json(req), w = ws(u.workspace_id);
      return draftCampaign({ brief: String(b.brief || '').slice(0, 4000), tone: b.tone, language: b.language, audience: b.audience, businessName: w.from_name || w.name, links: (b.links || []).filter((l) => /^https?:\/\//.test(l)).slice(0, 5) }, { config, client: aiClient });
    },
  };

  const routes = Object.entries(api).map(([k, fn]) => {
    const [method, path] = k.split(' ');
    const names = []; const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, n) => { names.push(n); return '(\\d+)'; })}$`);
    return { method, re, names, fn, open: ['/api/signup', '/api/login', '/api/logout', '/api/plans'].includes(path) };
  });

  // ---------- public pages ----------
  async function publicRoute(req, res, url) {
    const path = url.pathname;
    let m;
    if ((m = path.match(/^\/t\/o\/([\w.-]+)\.gif$/))) {
      const d = verify(config.secret, 'o', m[1]);
      if (d) db.prepare("UPDATE messages SET opened_at=COALESCE(opened_at, datetime('now')) WHERE id=?").run(d.m);
      res.writeHead(200, { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' }); res.end(GIF); return true;
    }
    if ((m = path.match(/^\/t\/c\/([\w.-]+)$/))) {
      // The destination comes from our links table, never from the URL, so this can't be used as an open redirect.
      const d = verify(config.secret, 'c', m[1]);
      const link = d && db.prepare('SELECT l.url FROM links l JOIN messages m ON m.campaign_id=l.campaign_id WHERE l.id=? AND m.id=?').get(d.l, d.m);
      if (!link) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page('Link not found', '<p>This link is not valid.</p>')); return true; }
      db.prepare("UPDATE messages SET clicked_at=COALESCE(clicked_at, datetime('now')), opened_at=COALESCE(opened_at, datetime('now')) WHERE id=?").run(d.m);
      res.writeHead(302, { Location: link.url, 'Cache-Control': 'no-store' }); res.end(); return true;
    }
    if ((m = path.match(/^\/u\/([\w.-]+)$/))) {
      const d = verify(config.secret, 'u', m[1]);
      const c = d && db.prepare('SELECT c.*, w.name wname, w.from_name FROM contacts c JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=? AND c.workspace_id=?').get(d.c, d.w);
      if (!c) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page('Not found', '<p>This unsubscribe link is not valid.</p>')); return true; }
      if (req.method === 'POST') {
        // RFC 8058 one-click (mail apps POST "List-Unsubscribe=One-Click") or the button on our page.
        await readBody(req, 10_000);
        unsubscribeContact(db, c.id, { source: 'unsubscribe link', ip: ipOf(req), messageId: d.m });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('Unsubscribed', `<h2>You're unsubscribed</h2><p>${esc(c.email)} won't get more emails from ${esc(c.from_name || c.wname)}.</p>`)); return true;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page('Unsubscribe', c.status === 'unsubscribed'
        ? `<h2>You're already unsubscribed</h2><p>${esc(c.email)} gets no emails from ${esc(c.from_name || c.wname)}.</p>`
        : `<h2>Unsubscribe</h2><p>Stop emails from ${esc(c.from_name || c.wname)} to ${esc(c.email)}?</p><form method="post"><button>Unsubscribe</button></form>`));
      return true;
    }
    if ((m = path.match(/^\/f\/([\w.-]+)$/))) {
      const d = verify(config.secret, 'form', m[1]); const w = d && ws(d.w);
      if (!w) { res.writeHead(404); res.end('Not found'); return true; }
      const title = esc(w.from_name || w.name);
      if (req.method === 'POST') {
        const b = await form(req);
        if (b.website) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page('Thanks', '<p>Thanks!</p>')); return true; } // honeypot
        try {
          const r = signupPending(db, w.id, { email: b.email, name: b.name, ip: ipOf(req), source: `sign-up form ${config.baseUrl}/f` });
          if (!r.already && !r.blocked && w.from_email) await sendConfirmation(w, { ...r, email: String(b.email).trim().toLowerCase() });
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(page('Check your inbox', r.already ? `<h2>You're already subscribed</h2>` : `<h2>Check your inbox</h2><p>We sent a link to confirm your subscription to ${title}.</p>`));
        } catch (e) {
          res.writeHead(e.status || 400, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page('Try again', `<p>${esc(e.message)}</p><p><a href="">Back</a></p>`));
        }
        return true;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(`Subscribe to ${title}`, `<h2>Get emails from ${title}</h2><form method="post"><input name="name" placeholder="Your name" autocomplete="name"><input name="email" type="email" required placeholder="you@example.com" autocomplete="email"><input name="website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true"><button>Subscribe</button></form><p class="muted">We'll email you a link to confirm. You can unsubscribe at any time.</p>`));
      return true;
    }
    if ((m = path.match(/^\/confirm\/([\w.-]+)$/))) {
      const d = verify(config.secret, 'confirm', m[1]);
      const c = d && confirmContact(db, d.c, ipOf(req));
      res.writeHead(c ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(c ? 'Confirmed' : 'Not found', c ? "<h2>You're subscribed</h2><p>Thanks for confirming.</p>" : '<p>This link is not valid.</p>'));
      return true;
    }
    if (path === '/webhooks/ses' && req.method === 'POST') {
      const r = await handleSes(db, await readBody(req, 300_000), { fetchImpl });
      res.writeHead(r.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r.body)); return true;
    }
    if (path === '/webhooks/generic' && req.method === 'POST') {
      const r = handleGeneric(db, await readBody(req, 300_000), req.headers['x-signature'], config.webhookSecret);
      res.writeHead(r.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r.body)); return true;
    }
    if (path === '/webhooks/razorpay' && req.method === 'POST') {
      const r = billing.razorpayWebhook(await readBody(req, 300_000), req.headers['x-razorpay-signature']);
      res.writeHead(r.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r.body)); return true;
    }
    if (path === '/webhooks/dodo' && req.method === 'POST') {
      const r = billing.dodoWebhook(await readBody(req, 300_000), req.headers);
      res.writeHead(r.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r.body)); return true;
    }
    // Stand-in checkout for development only. Off in production unless PAYMENTS_MOCK=true.
    if ((m = path.match(/^\/billing\/mock\/(\d+)$/))) {
      const u = currentUser(req);
      const pay = config.paymentsMock && u && db.prepare("SELECT * FROM payments WHERE id=? AND workspace_id=? AND provider='mock'").get(Number(m[1]), u.workspace_id);
      if (!pay) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page('Not found', '<p>Not found.</p>')); return true; }
      if (req.method === 'POST') {
        const b = await form(req);
        if (b.result === 'pay') billing.markPaid(pay.id, { providerPaymentId: `mockpay_${pay.id}`, total: pay.total, currency: pay.currency });
        else db.prepare("UPDATE payments SET status='failed' WHERE id=? AND status='created'").run(pay.id);
        res.writeHead(303, { Location: `/app#billing?paid=${pay.id}` }); res.end(); return true;
      }
      const money = `${pay.currency === 'INR' ? '₹' : '$'}${(pay.total / 100).toFixed(2)}`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page('Test checkout', `<h2>Test checkout</h2><p>No money moves here. This page stands in for ${pay.currency === 'INR' ? 'Razorpay' : 'the card checkout'} while payments are not set up.</p>
        <p><b>${esc(PLANS[pay.plan].name)} plan</b>: ${money}${pay.tax ? ` including ₹${(pay.tax / 100).toFixed(2)} GST` : ''}</p>
        <form method="post"><input type="hidden" name="result" value="pay"><button>Simulate a successful payment</button></form>
        <form method="post"><input type="hidden" name="result" value="fail"><button style="background:#78716c">Simulate a failed payment</button></form>`));
      return true;
    }
    if (path === '/healthz') { res.writeHead(200); res.end('ok'); return true; }
    return false;
  }

  async function handle(req, res) {
    const url = new URL(req.url, config.baseUrl);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      if (url.pathname.startsWith('/api/')) {
        // Requests that change data must come from our own page.
        if (req.method !== 'GET' && req.headers.origin && req.headers.origin !== new URL(config.baseUrl).origin) throw fail(403, 'Cross-site request refused.');
        const route = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
        if (!route) throw fail(404, 'Not found.');
        const u = currentUser(req);
        if (!route.open && !u) throw fail(401, 'Sign in first.');
        const params = Object.fromEntries(route.names.map((n, i) => [n, Number(url.pathname.match(route.re)[i + 1])]));
        const out = await route.fn(req, res, u, url.searchParams, params);
        if (out && out.__html) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(out.__html); return; }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(out));
        return;
      }
      if (await publicRoute(req, res, url)) return;
      // Static files for the app.
      const PAGES = { '/': 'index.html', '/app': 'app.html', '/terms': 'terms.html', '/privacy': 'privacy.html', '/acceptable-use': 'acceptable-use.html', '/about': 'about.html', '/contact': 'contact.html', '/pricing': 'pricing.html', '/refunds': 'refunds.html' };
      const file = PAGES[url.pathname] || url.pathname.slice(1);
      if (!/^[\w.-]+$/.test(file)) throw fail(404, 'Not found.');
      let body = await readFile(join(PUBLIC_DIR, file)).catch(() => null);
      if (!body) throw fail(404, 'Not found.');
      if (extname(file) === '.html') body = renderPage(body.toString('utf8'), config);
      // The app page loads Razorpay Checkout; nothing else loads outside scripts.
      const rzp = file === 'app.html' ? ' https://checkout.razorpay.com' : '';
      const csp = `default-src 'self'; script-src 'self'${rzp}; img-src 'self' data:${rzp ? ' https://*.razorpay.com' : ''}; frame-src 'self' data:${rzp ? ' https://api.razorpay.com https://checkout.razorpay.com' : ''}; connect-src 'self'${rzp ? ' https://*.razorpay.com' : ''}; style-src 'self' 'unsafe-inline'`;
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Content-Security-Policy': csp, ...(extname(file) === '.woff2' ? { 'Cache-Control': 'public, max-age=31536000' } : {}) });
      res.end(body);
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong.' : e.message, problems: e.problems }));
    }
  }

  const server = http.createServer(handle);
  let timer = null;
  return {
    server, db, sender, provider, handle,
    startWorker() { timer = setInterval(() => sender.tick().catch((e) => console.error('send tick failed', e)), config.tickMs); },
    stop() { clearInterval(timer); server.close(); },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const app = await createApp();
  app.server.listen(defaultConfig.port, () => {
    console.log(`Mail app on ${defaultConfig.baseUrl}`);
    console.log(`Sending: ${app.provider.name}${defaultConfig.sendingEnabled ? '' : ' (real sending is off; mail is written to ' + defaultConfig.outboxDir + ')'}`);
    console.log(`AI writing: ${defaultConfig.aiEnabled ? defaultConfig.aiModel : 'template only (no API key set)'}`);
    if (defaultConfig.secretIsEphemeral) console.log('Warning: APP_SECRET is not set, so links in sent mail stop working after a restart.');
  });
  app.startWorker();
}
