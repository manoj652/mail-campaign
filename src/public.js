// Everything that works without signing in: tracking, unsubscribe, sign-up forms, confirmations, webhooks, and the pages
// a buyer passes through. Links in emails carry a signed token, so nobody can make one up or change whose it is.
import { sign, verify } from './security.js';
import { signupPending, confirmContact, unsubscribeContact } from './contacts.js';
import { handleSes, handleGeneric } from './webhooks.js';
import { markdownToHtml, markdownToText, renderEmail, renderText, esc, plain } from './content.js';
import { readBody, form, sendJson, sendPage, refuseOtherSites } from './http.js';
import { buildMime } from './mime.js';
import { ipKey } from './ratelimit.js';
import { PLANS } from './plans.js';
import { money } from './invoice.js';
import { fail } from './errors.js';
import { log } from './log.js';

const MIN = 60_000, HOUR = 60 * MIN;
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const TOKEN = '([\\w.-]+)';

export function createPublicRoutes({ db, config, provider, billing, auth, limiter, ipOf, fetchImpl, isReady }) {
  const workspace = (id) => db.prepare('SELECT * FROM workspaces WHERE id=?').get(id);
  const redirect = (res, status, to) => { res.writeHead(status, { Location: to, 'Cache-Control': 'no-store' }); res.end(); };
  const notFound = (res, text) => sendPage(res, 404, 'Not found', `<p>${text}</p>`);

  // ---------- links in emails ----------

  function openPixel(req, res, token) {
    const d = verify(config.secret, 'o', token);
    if (d) db.prepare("UPDATE messages SET opened_at=datetime('now') WHERE id=? AND opened_at IS NULL").run(d.m);
    res.writeHead(200, { 'Content-Type': 'image/gif', 'Content-Length': GIF.length, 'Cache-Control': 'no-store' });
    res.end(GIF);
  }

  // The destination comes from our links table, never from the address itself, so this can't be used as an open redirect.
  function click(req, res, token) {
    const d = verify(config.secret, 'c', token);
    const link = d && db.prepare('SELECT l.url FROM links l JOIN messages m ON m.campaign_id=l.campaign_id WHERE l.id=? AND m.id=?').get(d.l, d.m);
    if (!link) return notFound(res, 'This link is not valid.');
    if (req.method === 'GET') db.prepare("UPDATE messages SET clicked_at=COALESCE(clicked_at, datetime('now')), opened_at=COALESCE(opened_at, datetime('now')) WHERE id=? AND clicked_at IS NULL").run(d.m);
    redirect(res, 302, link.url);
  }

  function subscription(token) {
    const d = verify(config.secret, 'u', token);
    const c = d && db.prepare('SELECT c.*, COALESCE(w.from_name, w.name) sender FROM contacts c JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=? AND c.workspace_id=?').get(d.c, d.w);
    return c && { ...c, messageId: d.m };
  }
  function unsubscribePage(req, res, token) {
    const c = subscription(token);
    if (!c) return notFound(res, 'This unsubscribe link is not valid.');
    if (c.status === 'erased') return sendPage(res, 200, 'Unsubscribed', `<h2>You're already unsubscribed</h2><p>You get no emails from ${esc(c.sender)}, and your details were deleted.</p>`);
    sendPage(res, 200, 'Unsubscribe', c.status === 'unsubscribed'
      ? `<h2>You're already unsubscribed</h2><p>${esc(c.email)} gets no emails from ${esc(c.sender)}.</p>`
      : `<h2>Unsubscribe</h2><p>Stop emails from ${esc(c.sender)} to ${esc(c.email)}?</p><form method="post"><button>Unsubscribe</button></form>`);
  }
  // RFC 8058 one-click (mail apps POST "List-Unsubscribe=One-Click"), or the button on our page.
  async function unsubscribe(req, res, token) {
    const c = subscription(token);
    await readBody(req, 10_000);
    if (!c) return notFound(res, 'This unsubscribe link is not valid.');
    unsubscribeContact(db, c.id, { source: 'unsubscribe link', ip: ipOf(req), messageId: c.messageId });
    sendPage(res, 200, 'Unsubscribed', `<h2>You're unsubscribed</h2><p>${c.status === 'erased' ? 'You' : esc(c.email)} won't get more emails from ${esc(c.sender)}.</p>`);
  }

  // ---------- sign-up forms ----------

  // Only a sender we approved gets a working form. Otherwise anyone could open an account and use the form to make us
  // email strangers.
  const formIsOpen = (w) => w.status === 'active' && w.review_status === 'approved' && w.from_email && (w.domain_verified || provider.name === 'outbox');
  function formOwner(res, token) {
    const d = verify(config.secret, 'form', token), w = d && workspace(d.w);
    if (!w) notFound(res, 'This form does not exist.');
    else if (!formIsOpen(w)) sendPage(res, 403, 'Not open yet', '<h2>This form is not open yet</h2><p>Please come back later.</p>', { framed: true });
    else return w;
    return null;
  }
  function formPage(req, res, token) {
    const w = formOwner(res, token);
    if (!w) return;
    const name = esc(w.from_name || w.name);
    sendPage(res, 200, `Subscribe to ${w.from_name || w.name}`, `<h2>Get emails from ${name}</h2><form method="post"><input name="name" aria-label="Your name" placeholder="Your name" autocomplete="name" maxlength="120"><input name="email" type="email" required aria-label="Your email address" placeholder="you@example.com" autocomplete="email"><input name="website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true"><button>Subscribe</button></form><p class="muted">We'll email you a link to confirm. You can unsubscribe at any time.</p>`, { framed: true });
  }

  async function sendConfirmation(w, contactId, email) {
    const link = `${config.baseUrl}/confirm/${sign(config.secret, 'confirm', { c: contactId })}`;
    const unsub = `${config.baseUrl}/u/${sign(config.secret, 'u', { w: w.id, c: contactId, m: null })}`;
    const sender = w.from_name || w.name;
    const body = `# Please confirm\n\nYou (or someone using your address) asked to get emails from ${plain(sender)}.\n\n[button: Yes, subscribe me](${link})\n\nIf this wasn't you, ignore this email and you won't hear from us again.`;
    const html = renderEmail({ bodyHtml: markdownToHtml(body), preheader: 'One click to confirm', workspace: w, unsubscribeUrl: unsub });
    const { raw } = buildMime({ fromName: w.from_name, fromEmail: w.from_email, to: email, replyTo: w.reply_to, subject: `Confirm your subscription to ${sender}`, html, text: renderText({ bodyText: markdownToText(body), workspace: w, unsubscribeUrl: unsub }), unsubscribeUrl: unsub });
    await provider.send({ raw, from: w.from_email, to: email, tags: { workspace: w.id, kind: 'confirm' } });
  }
  const within = (key, max, ms) => { try { limiter.check(key, max, ms); return true; } catch { return false; } };

  async function formSubmit(req, res, token) {
    const w = formOwner(res, token);
    if (!w) return;
    const b = await form(req), page = (status, title, inner) => sendPage(res, status, title, inner, { framed: true });
    // The same answer for everyone, so the form doesn't tell strangers who is on the list.
    const thanks = () => page(200, 'Check your inbox', `<h2>Check your inbox</h2><p>We sent a link to confirm your subscription to ${esc(w.from_name || w.name)}. If you are already subscribed, there is nothing more to do.</p>`);
    if (b.website) return thanks(); // hidden field that only bots fill in
    try {
      limiter.check(`form:${ipKey(ipOf(req))}`, 30, 15 * MIN, 'Too many sign-ups from your network. Try again in 15 minutes.');
      const r = signupPending(db, w.id, { email: b.email, name: b.name, ip: ipOf(req), source: `sign-up form ${config.baseUrl}/f` });
      if (r.already || r.blocked) return thanks();
      // Someone could type in a stranger's address again and again, or thousands of them.
      const once = `confirm:${w.id}:${r.email}`;
      if (!within(once, 1, 10 * MIN) || !within(`confirms:${r.email}`, 5, 24 * HOUR)) return thanks();
      if (!within(`forms:${w.id}`, 1000, HOUR)) { log.warn('A sign-up form is being flooded', { workspace: w.id }); throw fail(429, 'This form is very busy. Try again in an hour.'); }
      try { await sendConfirmation(w, r.contactId, r.email); } catch (e) {
        limiter.clear(once);
        log.error('A confirmation email was not sent', { err: e, workspace: w.id });
        throw fail(e.kind === 'refused' ? 400 : 503, e.kind === 'refused' ? 'We could not send an email to that address. Check it and try again.' : 'We could not send your confirmation email. Try again in a few minutes.');
      }
      thanks();
    } catch (e) {
      if (e.name !== 'AppError') throw e;
      page(e.status, 'Try again', `<p>${esc(e.message)}</p><p><a href="">Back to the form</a></p>`);
    }
  }

  function confirm(req, res, token) {
    const d = verify(config.secret, 'confirm', token), c = d && confirmContact(db, d.c, ipOf(req));
    if (!c || c.status === 'erased') return notFound(res, 'This link is not valid.');
    if (c.status !== 'subscribed') return sendPage(res, 410, 'Link already used', '<h2>This link was already used</h2><p>You have unsubscribed since then. To get emails again, fill in the sign-up form once more.</p>');
    sendPage(res, 200, 'Confirmed', "<h2>You're subscribed</h2><p>Thanks for confirming.</p>");
  }

  // ---------- webhooks ----------

  const hooks = {
    ses: (body) => handleSes(db, body, { topics: config.snsTopics, fetchImpl }),
    generic: (body, headers) => handleGeneric(db, body, headers['x-signature'], config.webhookSecret),
    razorpay: (body, headers) => billing.razorpayWebhook(body, headers),
    dodo: (body, headers) => billing.dodoWebhook(body, headers),
  };
  async function webhook(req, res, name) {
    const r = await hooks[name](await readBody(req, 1_000_000), req.headers);
    sendJson(res, r.status, r.body);
  }

  // ---------- paying ----------

  // Where Dodo sends the buyer afterwards. What Dodo adds to the address is only a hint, so we ask Dodo itself.
  async function paymentReturn(req, res, _, url) {
    const ref = Number(url.searchParams.get('ref')), u = auth.currentUser(req);
    if (!Number.isSafeInteger(ref) || ref < 1) return redirect(res, 303, '/app#billing');
    if (u) { try { await billing.refresh(u.workspace_id, ref); } catch (e) { if (e.status !== 404) log.warn('Could not check a payment on return', { err: e, payment: ref }); } }
    redirect(res, 303, `/app#billing?paid=${ref}`);
  }

  // A stand-in checkout for development. Off in production unless PAYMENTS_MOCK=true.
  function mockPayment(req, id) {
    const u = config.paymentsMock && auth.currentUser(req);
    return u && db.prepare("SELECT * FROM payments WHERE id=? AND workspace_id=? AND provider='mock'").get(Number(id), u.workspace_id);
  }
  function mockPage(req, res, id) {
    const p = mockPayment(req, id);
    if (!p) return notFound(res, 'Not found.');
    if (p.status !== 'created') return redirect(res, 303, `/app#billing?paid=${p.id}`);
    sendPage(res, 200, 'Test checkout', `<h2>Test checkout</h2><p>No money moves here. This page stands in for ${p.currency === 'INR' ? 'Razorpay' : 'Dodo Payments'} while payments are not set up.</p>
      <p><b>${esc(PLANS[p.plan].name)} plan</b>: ${money(p.total, p.currency)}${p.tax ? ` including ${money(p.tax, p.currency)} GST` : ''}</p>
      <form method="post"><input type="hidden" name="result" value="pay"><button>Simulate a successful payment</button></form>
      <form method="post"><input type="hidden" name="result" value="fail"><button style="background:#78716c">Simulate a failed payment</button></form>`);
  }
  async function mockPay(req, res, id) {
    refuseOtherSites(req, config.baseUrl);
    const p = mockPayment(req, id), b = await form(req);
    if (!p) return notFound(res, 'Not found.');
    if (b.result === 'pay') billing.markPaid(p.id, { providerPaymentId: `mockpay_${p.id}`, total: p.total, currency: p.currency });
    else db.prepare("UPDATE payments SET status='failed' WHERE id=? AND status='created'").run(p.id);
    redirect(res, 303, `/app#billing?paid=${p.id}`);
  }

  // ---------- for the host ----------

  const plainText = (res, status, text) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(text); };

  const routes = [
    ['GET', `/t/o/${TOKEN}\\.gif`, openPixel],
    ['GET', `/t/c/${TOKEN}`, click],
    ['GET', `/u/${TOKEN}`, unsubscribePage],
    ['POST', `/u/${TOKEN}`, unsubscribe],
    ['GET', `/f/${TOKEN}`, formPage],
    ['POST', `/f/${TOKEN}`, formSubmit],
    ['GET', `/confirm/${TOKEN}`, confirm],
    ['POST', '/webhooks/(ses|generic|razorpay|dodo)', webhook],
    ['GET', '/billing/return', paymentReturn],
    ['GET', '/billing/mock/(\\d{1,15})', mockPage],
    ['POST', '/billing/mock/(\\d{1,15})', mockPay],
    ['GET', '/healthz', (req, res) => plainText(res, 200, 'ok')], // the process is up
    ['GET', '/readyz', (req, res) => (isReady() ? plainText(res, 200, 'ready') : plainText(res, 503, 'not ready'))], // and can do its work
  ].map(([method, path, fn]) => ({ method, re: new RegExp(`^${path}$`), fn }));

  // True when the address was one of these.
  return async function publicRoute(req, res, url) {
    const here = routes.filter((r) => r.re.test(url.pathname));
    if (!here.length) return false;
    const route = here.find((r) => r.method === (req.method === 'HEAD' ? 'GET' : req.method));
    if (!route) { res.setHeader('Allow', here.map((r) => r.method).join(', ')); throw fail(405, 'Method not allowed.'); }
    await route.fn(req, res, url.pathname.match(route.re)[1], url);
    return true;
  };
}
