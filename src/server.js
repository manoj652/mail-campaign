// HTTP server: the signed-in API, the background jobs, and starting and stopping cleanly.
// Pages and webhooks that work without signing in are in public.js; accounts and sessions are in auth.js.
import http from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config as defaultConfig, checkConfig } from './config.js';
import { openDb } from './db.js';
import { sign } from './security.js';
import { checkEmail } from './validate.js';
import { importContacts, unsubscribeContact, eraseContact } from './contacts.js';
import { createSender, preflight, audienceQuery } from './sender.js';
import { lintCampaign, markdownToHtml, renderEmail, plain } from './content.js';
import { draftCampaign } from './ai.js';
import { makeProvider } from './providers/index.js';
import { checkDomain, ownershipRecord } from './domain.js';
import { PLANS, GST_RATE, paidPlans, priceOf, allowance } from './plans.js';
import { INDIAN_STATES, GSTIN_RE, invoiceBody } from './invoice.js';
import { COUNTRIES, isCountry } from './countries.js';
import { createBilling } from './billing.js';
import { createNotices } from './notices.js';
import { createAuth } from './auth.js';
import { createPublicRoutes } from './public.js';
import { createLimiter, clientIp } from './ratelimit.js';
import { submitApplication, listForAdmin, detailForAdmin, adminAction } from './review.js';
import { baseHeaders, json, refuseOtherSites, sendJson, sendPage, serveFile } from './http.js';
import { AppError, fail } from './errors.js';
import { log } from './log.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const HOUR = 3600_000;
const cut = (v, max) => String(v ?? '').trim().slice(0, max);
const tagOf = (v) => cut(v, 60).toLowerCase().replace(/[^a-z0-9_-]/g, '');

export async function createApp({ config = defaultConfig, db = openDb(config.dbPath), provider, fetchImpl = fetch, aiClient, resolver, sleep } = {}) {
  provider ||= await makeProvider(config);
  const limiter = createLimiter(), ipOf = (req) => clientIp(req, config.trustProxy);
  const notices = createNotices({ db, config, provider });
  const auth = createAuth({ db, config, notices, limiter, ipOf });
  const billing = createBilling({ db, config, fetchImpl, notices, sleep });
  const sender = createSender({ db, config, provider });
  let stopping = false;
  const isReady = () => { try { return !stopping && Boolean(db.prepare('SELECT 1').get()); } catch { return false; } };
  const publicRoute = createPublicRoutes({ db, config, provider, billing, auth, limiter, ipOf, fetchImpl, isReady });

  const ws = (id) => db.prepare('SELECT * FROM workspaces WHERE id=?').get(id);
  const own = ({ reviewed_by, plan_payment_id, ...w }) => w; // what a sender may see of their own account: not which admin reviewed it
  const campaignOf = (u, id) => { const c = db.prepare('SELECT * FROM campaigns WHERE id=? AND workspace_id=?').get(id, u.workspace_id); if (!c) throw fail(404, 'Campaign not found.'); return c; };
  const paidOf = (u, id) => { const p = db.prepare("SELECT * FROM payments WHERE id=? AND workspace_id=? AND status='paid'").get(id, u.workspace_id); if (!p) throw fail(404, 'Invoice not found.'); return p; };

  function statsFor(where, arg) {
    const pct = (n, of) => (of ? Math.round((1000 * n) / of) / 10 : 0);
    const rows = db.prepare(`SELECT campaign_id, COUNT(*) total, SUM(status IN ('queued','sending')) queued, SUM(status='sent') sent, SUM(status='failed') failed, SUM(status='skipped') skipped,
      SUM(opened_at IS NOT NULL) opened, SUM(clicked_at IS NOT NULL) clicked, SUM(bounced_at IS NOT NULL) bounced,
      SUM(complained_at IS NOT NULL) complained, SUM(unsubscribed_at IS NOT NULL) unsubscribed FROM messages WHERE ${where} GROUP BY campaign_id`).all(arg);
    const all = new Map(rows.map(({ campaign_id, ...r }) => [campaign_id, r]));
    return (id) => {
      const r = all.get(id) || { total: 0, queued: 0, sent: 0, failed: 0, skipped: 0, opened: 0, clicked: 0, bounced: 0, complained: 0, unsubscribed: 0 };
      return { ...r, openRate: pct(r.opened, r.sent), clickRate: pct(r.clicked, r.sent), bounceRate: pct(r.bounced, r.sent), complaintRate: pct(r.complained, r.sent), unsubscribeRate: pct(r.unsubscribed, r.sent) };
    };
  }
  const campaignFields = (b, c) => [cut(b.name ?? c.name, 120) || 'Untitled campaign', cut(b.subject ?? c.subject, 300), cut(b.preheader ?? c.preheader, 300), String(b.body_md ?? c.body_md).slice(0, 200_000), tagOf(b.tag ?? c.tag), b.ai_model ? cut(b.ai_model, 80) : c.ai_model];

  // ---------- the signed-in API ----------
  // Each handler gets (req, res, user, query, params). Paths under /api/admin/ are for admins only.
  const api = {
    ...auth.routes,

    'GET /api/me': async (req, res, u) => {
      const w = ws(u.workspace_id);
      return { email: u.email, verified: u.verified, isAdmin: auth.isAdmin(u), appName: config.appName, workspace: own(w), provider: provider.name, sendingEnabled: config.sendingEnabled,
        aiEnabled: config.aiEnabled || Boolean(aiClient), aiModel: config.aiModel, usage: allowance(db, w), signupFormUrl: `${config.baseUrl}/f/${sign(config.secret, 'form', { w: w.id })}` };
    },
    'PUT /api/workspace': async (req, res, u) => {
      const b = await json(req, 20_000), w = ws(u.workspace_id), domain = (email) => (email || '').split('@')[1];
      const from = cut(b.from_email ?? w.from_email, 254).toLowerCase() || null, reply = cut(b.reply_to ?? w.reply_to, 254) || null;
      if (from && checkEmail(from).reason === 'invalid') throw fail(400, 'Enter a valid From address.');
      if (reply && checkEmail(reply).reason === 'invalid') throw fail(400, 'Enter a valid Reply-to address.');
      const same = from && domain(from) === domain(w.from_email); // proof of one domain says nothing about another
      db.prepare('UPDATE workspaces SET name=?, from_name=?, from_email=?, reply_to=?, postal_address=?, domain_verified=?, domain_check=? WHERE id=?')
        .run(cut(b.name ?? w.name, 80) || w.name, cut(b.from_name ?? w.from_name, 80), from, reply, cut(b.postal_address ?? w.postal_address, 300), same ? w.domain_verified : 0, same ? w.domain_check : null, w.id);
      return own(ws(w.id));
    },
    'POST /api/workspace/check-domain': async (req, res, u) => {
      const b = await json(req, 20_000), w = ws(u.workspace_id), domain = w.from_email?.split('@')[1];
      if (!domain) throw fail(400, 'Set a From address first.');
      limiter.check(`dns:${w.id}`, 30, HOUR);
      // People often paste the whole record name instead of the selector.
      const dkimSelectors = String(b.dkim_selectors || '').split(/[\s,]+/).map((s) => s.replace(/\._domainkey.*$/i, '')).filter(Boolean).slice(0, 5);
      const odd = dkimSelectors.find((s) => !/^[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})*$/i.test(s));
      if (odd) throw fail(400, `"${odd.slice(0, 60)}" is not a DKIM selector. Your provider's record is called something like abc123._domainkey.${domain}; the selector is the part before the first dot.`);
      const r = await checkDomain(domain, { dkimSelectors, owner: ownershipRecord(config.secret, w.id, domain), ...(resolver ? { resolver } : {}) });
      // The From address may have changed while we were asking.
      db.prepare('UPDATE workspaces SET domain_verified=?, domain_check=? WHERE id=? AND from_email=?').run(r.ok ? 1 : 0, JSON.stringify(r), w.id, w.from_email);
      return r;
    },
    // The record a sender has to add, before any check has been made.
    'GET /api/workspace/domain-record': async (req, res, u) => {
      const w = ws(u.workspace_id), domain = w.from_email?.split('@')[1];
      return domain ? ownershipRecord(config.secret, w.id, domain) : {};
    },
    'GET /api/usage': async (req, res, u) => allowance(db, ws(u.workspace_id)),
    'PUT /api/workspace/application': async (req, res, u) => {
      auth.requireVerified(u);
      limiter.check(`apply:${u.workspace_id}`, 10, HOUR);
      const w = submitApplication(db, ws(u.workspace_id), await json(req, 20_000));
      notices.admins(`New sender to review: ${w.name}`, `# ${plain(w.name)} applied to send\n\n- **Website:** ${plain(w.website)}\n- **Expected volume:** ${w.expected_volume} a month\n\n[button: Review](${config.baseUrl}/app#admin/${w.id})`);
      return own(w);
    },

    // ---------- billing ----------
    'GET /api/plans': async () => ({ appName: config.appName, plans: Object.values(PLANS), gstRate: GST_RATE, rupeesBy: billing.methods.inr }),
    'GET /api/billing': async (req, res, u) => {
      const w = ws(u.workspace_id);
      return { allowance: allowance(db, w), planNote: w.plan_note, plans: paidPlans().map((p) => ({ ...p, priceINR: priceOf(p.id, 'INR'), priceUSD: priceOf(p.id, 'USD') })), methods: billing.methods, testMode: billing.testMode,
        states: INDIAN_STATES, countries: COUNTRIES, review_status: w.review_status,
        profile: { billing_name: w.billing_name, billing_country: w.billing_country, billing_state: w.billing_state, billing_gstin: w.billing_gstin },
        payments: db.prepare(`SELECT id, provider, plan, currency, total, charged_total, charged_currency, status, refund_state, dispute_state, invoice_no, created_at, paid_at, period_end
          FROM payments WHERE workspace_id=? AND status NOT IN ('created','expired') ORDER BY id DESC LIMIT 50`).all(w.id) };
    },
    'PUT /api/billing/profile': async (req, res, u) => {
      const b = await json(req, 20_000), country = cut(b.billing_country || 'IN', 2).toUpperCase(), india = country === 'IN';
      if (!isCountry(country)) throw fail(400, 'Pick your country.');
      const gstin = india ? cut(b.billing_gstin, 20).toUpperCase() : '', state = india ? cut(b.billing_state, 2).toUpperCase() : '';
      if (gstin && !GSTIN_RE.test(gstin)) throw fail(400, 'That GSTIN does not look right (15 characters, like 29ABCDE1234F1Z5).');
      if (state && !Object.hasOwn(INDIAN_STATES, state)) throw fail(400, 'Pick your state.');
      db.prepare('UPDATE workspaces SET billing_name=?, billing_country=?, billing_state=?, billing_gstin=? WHERE id=?').run(cut(b.billing_name, 120) || null, country, state || null, gstin || null, u.workspace_id);
      return { ok: true };
    },
    'POST /api/billing/checkout': async (req, res, u) => {
      auth.requireVerified(u);
      limiter.check(`checkout:${u.workspace_id}`, 20, HOUR, 'You have opened many checkouts. Try again in an hour, or contact us.');
      return billing.checkout(ws(u.workspace_id), u, await json(req, 20_000));
    },
    'POST /api/billing/razorpay/verify': async (req, res, u) => billing.verifyRazorpayCheckout(ws(u.workspace_id), await json(req, 20_000)),
    'GET /api/billing/payments/:id': async (req, res, u, q, p) => billing.refresh(u.workspace_id, p.id),
    'GET /api/billing/invoices/:id': async (req, res, u, q, p) => { const { title, html } = invoiceBody(paidOf(u, p.id), config); sendPage(res, 200, title, html); },
    'GET /api/billing/invoices/:id/pdf': async (req, res, u, q, p) => {
      const pay = paidOf(u, p.id);
      limiter.check(`pdf:${u.workspace_id}`, 20, HOUR);
      const pdf = await billing.invoicePdf(pay);
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length, 'Content-Disposition': `attachment; filename="${pay.invoice_no.replace(/[^\w-]+/g, '-')}.pdf"`, 'Cache-Control': 'no-store' });
      res.end(pdf);
    },

    // ---------- sender review (admins) ----------
    'GET /api/admin/workspaces': async (req, res, u, q) => listForAdmin(db, q.get('status')),
    'GET /api/admin/workspaces/:id': async (req, res, u, q, p) => detailForAdmin(db, p.id),
    'POST /api/admin/workspaces/:id/action': async (req, res, u, q, p) => {
      const b = await json(req, 20_000), w = adminAction(db, u.email, p.id, b), tell = (subject, text) => notices.owner(p.id, subject, text), app = config.appName;
      if (b.action === 'approve') tell(`You're approved to send on ${app}`, `# You're approved\n\nYou can now send campaigns to your subscribers.${b.note ? `\n\n${b.note}` : ''}\n\n[button: Open the app](${config.baseUrl}/app)`);
      if (b.action === 'reject') tell(`Your ${app} application`, `# We couldn't approve your account\n\n${b.note}\n\n${notices.contact()} if you think we got it wrong.`);
      if (b.action === 'block') tell(`Sending paused on your ${app} account`, `# Sending is paused\n\n${b.note}\n\n${notices.contact()} to talk to us.`);
      return w;
    },
    // Asks Dodo how a payment stands right now, for when a customer says they paid and nothing happened.
    'POST /api/admin/payments/:id/sync': async (req, res, u, q, p) => {
      const pay = db.prepare("SELECT * FROM payments WHERE id=? AND provider='dodo'").get(p.id);
      if (!pay) throw fail(404, 'That is not a Dodo payment.');
      try { const now = await billing.reconcile(pay); return { status: now.status, refund_state: now.refund_state, dispute_state: now.dispute_state }; } catch (e) {
        log.warn('Could not ask Dodo about a payment', { err: e, payment: p.id });
        throw fail(502, e.message);
      }
    },

    // ---------- contacts ----------
    'GET /api/contacts': async (req, res, u, q) => {
      const where = ['workspace_id=?', "status!='erased'"], args = [u.workspace_id], text = cut(q.get('q'), 200), page = Math.min(1e6, Math.max(0, Math.floor(Number(q.get('page')) || 0)));
      if (q.get('status')) { where.push('status=?'); args.push(q.get('status')); }
      if (text) { where.push("(email LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')"); const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`; args.push(like, like); }
      const rows = db.prepare(`SELECT id, email, name, tags, status, consent_source, consent_at, last_sent_at FROM contacts WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 101 OFFSET ?`).all(...args, page * 100);
      const counts = Object.fromEntries(db.prepare("SELECT status, COUNT(*) n FROM contacts WHERE workspace_id=? AND status!='erased' GROUP BY status").all(u.workspace_id).map((r) => [r.status, r.n]));
      return { rows: rows.slice(0, 100), counts, page, more: rows.length > 100 };
    },
    'POST /api/contacts/import': async (req, res, u) => {
      limiter.check(`import:${u.workspace_id}`, 30, HOUR, 'You have imported many files. Try again in an hour.');
      const b = await json(req);
      return importContacts(db, u.workspace_id, { csv: b.csv, consentSource: b.consent_source, attested: b.attested === true, tag: tagOf(b.tag), ip: ipOf(req) });
    },
    'POST /api/contacts/:id/unsubscribe': async (req, res, u, q, p) => {
      const c = db.prepare("SELECT id FROM contacts WHERE id=? AND workspace_id=? AND status!='erased'").get(p.id, u.workspace_id);
      if (!c) throw fail(404, 'Contact not found.');
      unsubscribeContact(db, c.id, { source: 'admin', ip: ipOf(req) });
      return { ok: true };
    },
    'DELETE /api/contacts/:id': async (req, res, u, q, p) => { eraseContact(db, u.workspace_id, p.id); return { ok: true }; },

    // ---------- campaigns ----------
    'GET /api/campaigns': async (req, res, u) => {
      const stats = statsFor('campaign_id IN (SELECT id FROM campaigns WHERE workspace_id=? ORDER BY id DESC LIMIT 200)', u.workspace_id);
      return db.prepare('SELECT id, name, subject, status, status_reason, tag, created_at, started_at, finished_at FROM campaigns WHERE workspace_id=? ORDER BY id DESC LIMIT 200').all(u.workspace_id).map((c) => ({ ...c, stats: stats(c.id) }));
    },
    'POST /api/campaigns': async (req, res, u) => {
      const r = db.prepare('INSERT INTO campaigns (name, subject, preheader, body_md, tag, ai_model, workspace_id) VALUES (?,?,?,?,?,?,?)')
        .run(...campaignFields(await json(req), { name: '', subject: '', preheader: '', body_md: '', tag: '', ai_model: null }), u.workspace_id);
      return campaignOf(u, r.lastInsertRowid);
    },
    'GET /api/campaigns/:id': async (req, res, u, q, p) => {
      const c = campaignOf(u, p.id), w = ws(u.workspace_id);
      const audience = db.prepare(`SELECT COUNT(*) n FROM (${audienceQuery(c.tag)})`).get(...(c.tag ? [w.id, c.tag] : [w.id])).n;
      const sample = c.body_md.replaceAll('{{first_name}}', 'Asha').replaceAll('{{name}}', 'Asha Rao').replaceAll('{{email}}', 'asha@example.com');
      return { ...c, stats: statsFor('campaign_id=?', c.id)(c.id), lint: lintCampaign(c), preflight: preflight(db, config, provider.name, w, c), audience,
        preview: renderEmail({ bodyHtml: markdownToHtml(sample), preheader: c.preheader, workspace: w, unsubscribeUrl: '#unsubscribe' }) };
    },
    'PUT /api/campaigns/:id': async (req, res, u, q, p) => {
      const b = await json(req), c = campaignOf(u, p.id);
      if (c.status !== 'draft') throw fail(409, 'Only drafts can be edited.');
      db.prepare('UPDATE campaigns SET name=?, subject=?, preheader=?, body_md=?, tag=?, ai_model=? WHERE id=?').run(...campaignFields(b, c), c.id);
      return api['GET /api/campaigns/:id'](req, res, u, q, p);
    },
    'POST /api/campaigns/:id/send': async (req, res, u, q, p) => ({ ...sender.start(u.workspace_id, p.id), provider: provider.name }),
    'POST /api/campaigns/:id/pause': async (req, res, u, q, p) => {
      const c = campaignOf(u, p.id);
      if (!db.prepare("UPDATE campaigns SET status='paused', status_reason='Paused by you.' WHERE id=? AND status='sending'").run(c.id).changes) throw fail(409, 'Only a campaign that is sending can be paused.');
      return { ok: true };
    },
    // A test goes only to the signed-in user's own, confirmed address, so it can't be used to mail strangers.
    'POST /api/campaigns/:id/test': async (req, res, u, q, p) => {
      const c = campaignOf(u, p.id), w = ws(u.workspace_id);
      auth.requireVerified(u);
      const problems = preflight(db, config, provider.name, w, c, { test: true });
      if (problems.length) throw fail(422, problems[0], { problems });
      limiter.check(`test:${u.user_id}`, 20, HOUR, 'You have sent many tests. Try again in an hour.');
      try {
        const r = await sender.sendOne(w, { ...c, subject: `[Test] ${c.subject}` }, { id: 0 }, { id: 0, email: u.email, name: 'Test' }, []);
        return { ok: true, to: u.email, provider: provider.name, id: r.id };
      } catch (e) {
        log.warn('A test email was not sent', { err: e, workspace: w.id });
        throw fail(502, e.kind === 'refused' ? `The mail service refused the test: ${e.message.slice(0, 200)}` : 'The mail service is not answering right now. Try again in a few minutes.');
      }
    },
    'POST /api/ai/draft': async (req, res, u) => {
      const b = await json(req, 50_000), w = ws(u.workspace_id);
      // Real drafts cost money, so they need a confirmed address and have a limit. The plain template is free.
      if (config.aiEnabled || aiClient) { auth.requireVerified(u); limiter.check(`ai:${w.id}`, 20, HOUR, 'You have made many drafts. Try again in an hour.'); }
      const links = (Array.isArray(b.links) ? b.links : []).map((l) => cut(l, 500)).filter((l) => /^https?:\/\//.test(l)).slice(0, 5);
      return draftCampaign({ brief: cut(b.brief, 4000), tone: cut(b.tone, 60) || undefined, language: cut(b.language, 60) || undefined, audience: cut(b.audience, 300), businessName: w.from_name || w.name, links }, { config, client: aiClient });
    },
  };

  const open = new Set([...auth.open, '/api/plans']);
  const routes = Object.entries(api).map(([k, fn]) => {
    const [method, path] = k.split(' '), names = [];
    const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, n) => { names.push(n); return '(\\d{1,15})'; })}$`);
    return { method, re, names, fn, open: open.has(path) };
  });

  async function apiRoute(req, res, url) {
    if (req.method !== 'GET') refuseOtherSites(req, config.baseUrl);
    const route = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
    if (!route) throw fail(404, 'Not found.');
    const u = auth.currentUser(req);
    if (!u && !route.open) throw fail(401, 'Sign in first.');
    if (url.pathname.startsWith('/api/admin/') && !auth.isAdmin(u)) throw fail(403, 'Admins only.');
    const ids = url.pathname.match(route.re).slice(1).map(Number);
    const out = await route.fn(req, res, u, url.searchParams, Object.fromEntries(route.names.map((n, i) => [n, ids[i]])));
    if (!res.headersSent) sendJson(res, 200, out); // invoices write their own page or file
  }

  // ---------- every request ----------

  // Links in emails carry tokens. Those stay out of the logs.
  const forLog = (path) => path.replace(/^\/(u|f|confirm|t\/[oc])\/.*/, '/$1/...').slice(0, 200);

  async function handle(req, res) {
    const began = performance.now();
    let path = '';
    res.on('finish', () => {
      log.debug('request', { method: req.method, path: forLog(path), status: res.statusCode, ms: Math.round(performance.now() - began) });
      if (stopping) req.socket.destroySoon(); // once the answer is out; a proxy would keep the connection open and hold up the stop
    });
    baseHeaders(res, config.baseUrl.startsWith('https:'));
    try {
      let url;
      try { url = new URL(req.url.startsWith('/') ? `http://app${req.url}` : req.url); } catch { throw fail(400, 'That address is not valid.'); }
      path = url.pathname;
      if (path.startsWith('/api/')) await apiRoute(req, res, url);
      else if (!(await publicRoute(req, res, url))) await serveFile(req, res, path, PUBLIC_DIR, config);
    } catch (e) { answerError(req, res, path, e); }
  }

  function answerError(req, res, path, e) {
    const ours = e instanceof AppError, status = ours ? e.status : 500, message = ours ? e.message : 'Something went wrong.';
    if (!ours) log.error('A request failed', { err: e, method: req.method, path: forLog(path) });
    if (res.headersSent) { res.destroy(); return; }
    if (e.retryAfter) res.setHeader('Retry-After', e.retryAfter);
    if (/^\/(api|webhooks)\//.test(path) || !/text\/html/.test(req.headers.accept || '')) return sendJson(res, status, { error: message, ...(ours && e.problems ? { problems: e.problems } : {}) });
    sendPage(res, status, status === 404 ? 'Page not found' : 'Something went wrong', `<h2>${status === 404 ? 'This page does not exist' : 'That did not work'}</h2><p>${status === 404 ? 'The link may be old or mistyped.' : message}</p><p><a href="/">Go to the home page</a></p>`);
  }

  // Load balancers keep connections open for about 60 seconds; ours have to stay open longer, or some requests hit a closed one.
  const server = http.createServer({ keepAliveTimeout: 65_000, headersTimeout: 66_000, requestTimeout: 120_000 }, handle);

  // ---------- background jobs ----------

  const timers = [];
  function every(ms, what, job) {
    let busy = false;
    timers.push(setInterval(async () => {
      if (busy) return;
      busy = true;
      try { await job(); } catch (e) { log.error(`${what} failed`, { err: e }); } finally { busy = false; }
    }, ms));
  }
  function cleanUp() {
    auth.cleanUp();
    limiter.prune();
    db.prepare("DELETE FROM webhook_events WHERE created_at<datetime('now','-90 days')").run();
  }

  return {
    server, db, sender, billing, provider, handle,
    startWorker() {
      every(config.tickMs, 'Sending', sender.tick);
      every(60_000, 'Checking payments', () => billing.checkDue());
      every(HOUR, 'Cleaning up', cleanUp);
      cleanUp();
    },
    // Stops taking requests, lets the ones that are running and the emails that are on their way finish, then closes the database.
    async stop(graceMs = 20_000) {
      if (stopping) return;
      stopping = true;
      timers.forEach(clearInterval);
      const closed = new Promise((r) => server.close(r));
      let timer;
      await Promise.race([Promise.all([closed, sender.stop()]), new Promise((r) => { timer = setTimeout(r, graceMs); })]);
      clearTimeout(timer);
      server.closeAllConnections();
      provider.close?.();
      db.close();
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { errors, warnings } = checkConfig(defaultConfig);
  for (const w of warnings) log.warn(w);
  for (const e of errors) log.error(e);
  if (errors.length) { log.error('Not started. Fix the settings above; .env.example explains each one.'); process.exit(1); }

  process.on('uncaughtException', (e) => { log.error('The app crashed', { err: e }); process.exit(1); });
  const app = await createApp();
  app.server.on('error', (e) => { log.error(e.code === 'EADDRINUSE' ? `Port ${defaultConfig.port} is already in use.` : 'The server could not start', { err: e }); process.exit(1); });
  app.server.listen(defaultConfig.port, () => {
    log.info(`${defaultConfig.appName} is running on ${defaultConfig.baseUrl}`);
    log.info(`Sending: ${app.provider.name}${defaultConfig.sendingEnabled ? '' : ` (real sending is off; mail is written to ${defaultConfig.outboxDir})`}`);
    log.info(`AI writing: ${defaultConfig.aiEnabled ? defaultConfig.aiModel : 'template only (no API key set)'}`);
    log.info(`Payments: ${app.billing.methods.inr || 'none'} in rupees, ${app.billing.methods.card || 'none'} from other countries${app.billing.testMode ? ' (test mode)' : ''}`);
    app.startWorker();
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, async () => {
      log.info('Stopping: finishing what is running');
      try { await app.stop(); } catch (e) { log.error('Did not stop cleanly', { err: e }); }
      process.exit(0);
    });
  }
}
