// Accounts: sign-up, sign-in, sessions, confirming an email address, and passwords.
import { hashPassword, checkPassword, needsRehash, newToken, hashToken } from './security.js';
import { checkEmail, normalizeEmail } from './validate.js';
import { ipKey } from './ratelimit.js';
import { cookie, json } from './http.js';
import { fail } from './errors.js';
import { log } from './log.js';
import { tx } from './db.js';

const HOUR = 3600_000, SESSION_DAYS = 14, VERIFY_HOURS = 72, RESET_HOURS = 1;

export function createAuth({ db, config, notices, limiter, ipOf }) {
  const https = () => config.baseUrl.startsWith('https:');
  const cookieName = () => (https() ? '__Host-sid' : 'sid'); // __Host- stops other subdomains from planting a session
  const setCookie = (res, value, maxAge) => res.setHeader('Set-Cookie', `${cookieName()}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${https() ? '; Secure' : ''}`);

  function currentUser(req) {
    const t = cookie(req, cookieName());
    const s = t && db.prepare('SELECT s.token session, s.user_id, s.expires_at, u.email, u.workspace_id, u.email_verified_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(hashToken(t));
    return s && s.expires_at > Date.now() ? { ...s, verified: Boolean(s.email_verified_at) } : null;
  }
  // The admin list is only names; the account also has to prove it owns that address.
  const isAdmin = (u) => Boolean(u?.verified && config.adminEmails.includes(u.email));
  const requireVerified = (u) => { if (!u.verified) throw fail(403, 'Confirm your email address first. We sent you a link when you signed up; you can get a new one on the Overview page.'); };

  function startSession(req, res, userId) {
    const old = cookie(req, cookieName()), t = newToken();
    if (old) db.prepare('DELETE FROM sessions WHERE token=?').run(hashToken(old));
    db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)').run(hashToken(t), userId, Date.now() + SESSION_DAYS * 24 * HOUR);
    setCookie(res, t, SESSION_DAYS * 86400);
  }

  // One working link of each kind per person; asking again replaces it.
  function newLink(userId, kind, hours) {
    const t = newToken();
    tx(db, () => {
      db.prepare('DELETE FROM auth_tokens WHERE user_id=? AND kind=?').run(userId, kind);
      db.prepare('INSERT INTO auth_tokens (hash, user_id, kind, expires_at) VALUES (?,?,?,?)').run(hashToken(t), userId, kind, Date.now() + hours * HOUR);
    });
    // The token sits after "#", so it stays out of server logs, and mail scanners that open links can't use it up.
    const link = `${config.baseUrl}/app#${kind}/${t}`;
    if (!config.sendingEnabled) log.info(`Real sending is off, so open this ${kind} link yourself: ${link}`);
    return link;
  }
  const findLink = (kind, t) => db.prepare('SELECT hash, user_id FROM auth_tokens WHERE hash=? AND kind=? AND expires_at>?').get(hashToken(t || ''), kind, Date.now());

  const sendVerification = (userId, email) => notices.send(email, `Confirm your email for ${config.appName}`,
    `# Confirm your email\n\nClick the button to finish setting up your ${config.appName} account. The link works for ${VERIFY_HOURS / 24} days.\n\n[button: Confirm my email](${newLink(userId, 'verify', VERIFY_HOURS)})\n\nIf you didn't create this account, ignore this email.`);

  const COMMON = /^(.)\1+$|^(password|passw0rd|qwerty|welcome|letmein|iloveyou|admin)[\W\d_]*$|^(0?123456789\d*|9876543210)$/i;
  function checkNewPassword(pw, email) {
    const p = String(pw || '');
    if (p.length < 10) throw fail(400, 'Use a password of at least 10 characters.');
    if (p.length > 200) throw fail(400, 'Use a password of at most 200 characters.');
    if (COMMON.test(p) || p.toLowerCase() === email) throw fail(400, 'That password is too easy to guess. Try three or four unrelated words.');
    return p;
  }
  const guard = (req, what, max, ms) => limiter.check(`${what}:${ipKey(ipOf(req))}`, max, ms);
  // Checked for addresses without an account too, so that timing doesn't show who has one.
  const nobody = hashPassword(newToken());

  const routes = {
    'POST /api/signup': async (req, res) => {
      guard(req, 'auth', 20, 0.25 * HOUR);
      const b = await json(req, 10_000), chk = checkEmail(b.email);
      if (!chk.ok) throw fail(400, chk.suggestion ? `Did you mean ${chk.suggestion}?` : 'Enter a valid email address.');
      const hash = await hashPassword(checkNewPassword(b.password, chk.email));
      const userId = tx(db, () => {
        if (db.prepare('SELECT 1 FROM users WHERE email=?').get(chk.email)) throw fail(409, 'That email already has an account.');
        const w = db.prepare('INSERT INTO workspaces (name, from_name, monthly_quota) VALUES (?,?,?)').run(String(b.workspace || 'My business').slice(0, 80), String(b.workspace || '').slice(0, 80) || null, config.defaultMonthlyQuota);
        return Number(db.prepare('INSERT INTO users (workspace_id, email, pass_hash) VALUES (?,?,?)').run(w.lastInsertRowid, chk.email, hash).lastInsertRowid);
      });
      startSession(req, res, userId);
      sendVerification(userId, chk.email);
      return { ok: true };
    },
    'POST /api/login': async (req, res) => {
      guard(req, 'auth', 20, 0.25 * HOUR);
      const b = await json(req, 10_000), email = normalizeEmail(b.email), pw = String(b.password || '').slice(0, 200);
      limiter.check(`login:${email}`, 30, 0.25 * HOUR, 'Too many attempts on this account. Try again in 15 minutes, or reset the password.');
      const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
      if (!(await checkPassword(pw, u?.pass_hash ?? await nobody)) || !u) throw fail(401, 'Wrong email or password.');
      limiter.clear(`login:${email}`);
      if (needsRehash(u.pass_hash)) db.prepare('UPDATE users SET pass_hash=? WHERE id=? AND pass_hash=?').run(await hashPassword(pw), u.id, u.pass_hash);
      startSession(req, res, u.id);
      return { ok: true };
    },
    'POST /api/logout': async (req, res) => {
      const t = cookie(req, cookieName());
      if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(hashToken(t));
      setCookie(res, '', 0);
      return { ok: true };
    },
    // Only counts when signed in to that same account. Otherwise someone could sign up with your address and
    // have you confirm it for them with a careless click.
    'POST /api/verify-email': async (req, res, u) => {
      const link = findLink('verify', (await json(req, 10_000)).token);
      if (!link && u.verified) return { ok: true };
      if (!link) throw fail(400, 'This link has expired or was already used. Get a new one on the Overview page.');
      if (link.user_id !== u.user_id) throw fail(403, 'This link belongs to another account. Sign in with the address it was sent to.');
      tx(db, () => {
        db.prepare("UPDATE users SET email_verified_at=COALESCE(email_verified_at, datetime('now')) WHERE id=?").run(u.user_id);
        db.prepare('DELETE FROM auth_tokens WHERE hash=?').run(link.hash);
      });
      return { ok: true };
    },
    'POST /api/verify-email/resend': async (req, res, u) => {
      if (u.verified) return { ok: true };
      limiter.check(`resend:${u.user_id}`, 5, HOUR, 'We have sent several links already. Check your spam folder, or try again in an hour.');
      await sendVerification(u.user_id, u.email);
      return { ok: true };
    },
    // Says the same thing whether or not the address has an account.
    'POST /api/password/forgot': async (req) => {
      guard(req, 'forgot', 10, HOUR);
      const email = normalizeEmail((await json(req, 10_000)).email);
      limiter.check(`forgot:${email}`, 5, HOUR);
      const u = db.prepare('SELECT id FROM users WHERE email=?').get(email);
      if (u) notices.send(email, `Reset your ${config.appName} password`, `# Reset your password\n\nClick the button to choose a new password. The link works once, for one hour.\n\n[button: Choose a new password](${newLink(u.id, 'reset', RESET_HOURS)})\n\nIf you didn't ask for this, ignore this email. Your password stays the same.`);
      return { ok: true };
    },
    'POST /api/password/reset': async (req, res) => {
      guard(req, 'auth', 20, 0.25 * HOUR);
      const b = await json(req, 10_000), link = findLink('reset', b.token);
      if (!link) throw fail(400, 'This link has expired or was already used. Ask for a new one.');
      const u = db.prepare('SELECT id, email FROM users WHERE id=?').get(link.user_id), hash = await hashPassword(checkNewPassword(b.password, u.email));
      tx(db, () => {
        if (!db.prepare('DELETE FROM auth_tokens WHERE hash=?').run(link.hash).changes) throw fail(400, 'This link was already used. Ask for a new one.');
        // Opening the link proves the address is theirs. Everyone who was signed in has to sign in again.
        db.prepare("UPDATE users SET pass_hash=?, email_verified_at=COALESCE(email_verified_at, datetime('now')) WHERE id=?").run(hash, u.id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
      });
      limiter.clear(`login:${u.email}`);
      startSession(req, res, u.id);
      return { ok: true };
    },
    'POST /api/password/change': async (req, res, u) => {
      limiter.check(`change:${u.user_id}`, 10, HOUR);
      const b = await json(req, 10_000), row = db.prepare('SELECT pass_hash FROM users WHERE id=?').get(u.user_id);
      if (!(await checkPassword(String(b.current || '').slice(0, 200), row.pass_hash))) throw fail(400, 'Your current password is not right.');
      const hash = await hashPassword(checkNewPassword(b.password, u.email));
      tx(db, () => {
        db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(hash, u.user_id);
        db.prepare('DELETE FROM sessions WHERE user_id=? AND token!=?').run(u.user_id, u.session);
        db.prepare("DELETE FROM auth_tokens WHERE user_id=? AND kind='reset'").run(u.user_id);
      });
      return { ok: true };
    },
  };
  const open = ['/api/signup', '/api/login', '/api/logout', '/api/password/forgot', '/api/password/reset'];

  // Run now and then: forgets what has run out.
  function cleanUp() {
    db.prepare('DELETE FROM sessions WHERE expires_at<?').run(Date.now());
    db.prepare('DELETE FROM auth_tokens WHERE expires_at<?').run(Date.now());
  }
  return { routes, open, currentUser, isAdmin, requireVerified, cleanUp };
}
