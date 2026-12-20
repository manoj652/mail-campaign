// Audience: importing with proof of consent, sign-up with double opt-in, opt-outs, bounces, complaints.
import { checkEmail, normalizeEmail, parseCsv } from './validate.js';
import { tx } from './db.js';

const BLOCKING = new Set(['unsubscribed', 'bounced', 'complained']);

export function logConsent(db, workspaceId, email, action, source = null, ip = null) {
  db.prepare('INSERT INTO consent_log (workspace_id, email, action, source, ip) VALUES (?,?,?,?,?)').run(workspaceId, email, action, source, ip);
}

export function isSuppressed(db, workspaceId, email) {
  return Boolean(db.prepare('SELECT 1 FROM suppressions WHERE workspace_id=? AND email=?').get(workspaceId, email));
}

export function suppress(db, workspaceId, email, reason) {
  db.prepare('INSERT INTO suppressions (workspace_id, email, reason) VALUES (?,?,?) ON CONFLICT DO UPDATE SET reason=excluded.reason').run(workspaceId, email, reason);
}

// CSV import. The sender has to say where consent came from and tick that they hold it.
// Opted-out, bounced and complained addresses are never brought back by an import.
export function importContacts(db, workspaceId, { csv, consentSource, attested, tag = '', ip = null }) {
  if (!attested) throw Object.assign(new Error('Confirm that everyone on this list agreed to hear from you.'), { status: 400 });
  if (!String(consentSource || '').trim() || String(consentSource).trim().length < 5) throw Object.assign(new Error('Say where and how these people signed up.'), { status: 400 });
  const rows = parseCsv(csv);
  if (!rows.length) throw Object.assign(new Error('The file has no rows.'), { status: 400 });
  const emailKey = Object.keys(rows[0]).find((k) => ['email', 'e-mail', 'email address', 'mail'].includes(k));
  if (!emailKey) throw Object.assign(new Error('The file needs an "email" column.'), { status: 400 });
  const nameKey = Object.keys(rows[0]).find((k) => ['name', 'full name', 'first name', 'first_name'].includes(k));
  const dateKey = Object.keys(rows[0]).find((k) => ['consent_at', 'signed up', 'signup_date', 'opt_in_date', 'created'].includes(k));
  const result = { added: 0, updated: 0, skipped: [], total: rows.length };
  const seen = new Set();
  const get = db.prepare('SELECT id, status FROM contacts WHERE workspace_id=? AND email=?');
  const ins = db.prepare('INSERT INTO contacts (workspace_id, email, name, tags, status, consent_source, consent_at, consent_ip) VALUES (?,?,?,?,?,?,?,?)');
  const upd = db.prepare("UPDATE contacts SET name=COALESCE(NULLIF(?,''), name), tags=CASE WHEN ?='' OR instr(','||tags||',', ','||?||',')>0 THEN tags WHEN tags='' THEN ? ELSE tags||','||? END WHERE id=?");
  tx(db, () => {
    for (const [i, r] of rows.entries()) {
      const chk = checkEmail(r[emailKey]);
      const line = i + 2;
      if (!chk.ok) { result.skipped.push({ line, email: chk.email, reason: chk.reason, suggestion: chk.suggestion }); continue; }
      if (seen.has(chk.email)) { result.skipped.push({ line, email: chk.email, reason: 'duplicate' }); continue; }
      seen.add(chk.email);
      if (isSuppressed(db, workspaceId, chk.email)) { result.skipped.push({ line, email: chk.email, reason: 'suppressed' }); continue; }
      const name = nameKey ? r[nameKey] : '';
      const existing = get.get(workspaceId, chk.email);
      if (existing) {
        if (BLOCKING.has(existing.status)) { result.skipped.push({ line, email: chk.email, reason: existing.status }); continue; }
        upd.run(name, tag, tag, tag, tag, existing.id); result.updated++;
      } else {
        const at = dateKey && !Number.isNaN(Date.parse(r[dateKey])) ? new Date(r[dateKey]).toISOString() : new Date().toISOString();
        ins.run(workspaceId, chk.email, name || null, tag, 'subscribed', String(consentSource).trim(), at, ip);
        logConsent(db, workspaceId, chk.email, 'import', String(consentSource).trim(), ip);
        result.added++;
      }
    }
  });
  return result;
}

// Public sign-up form: the contact stays "pending" until they click the confirmation link.
export function signupPending(db, workspaceId, { email, name = '', ip = null, source = 'signup form' }) {
  const chk = checkEmail(email);
  if (!chk.ok) throw Object.assign(new Error(chk.suggestion ? `Did you mean ${chk.suggestion}?` : 'Please enter a valid email address.'), { status: 400 });
  const existing = db.prepare('SELECT id, status FROM contacts WHERE workspace_id=? AND email=?').get(workspaceId, chk.email);
  if (existing) {
    if (existing.status === 'subscribed') return { contactId: existing.id, already: true };
    if (existing.status === 'bounced' || existing.status === 'complained') return { contactId: existing.id, blocked: true };
    db.prepare("UPDATE contacts SET status='pending', consent_source=?, consent_at=datetime('now'), consent_ip=? WHERE id=?").run(source, ip, existing.id);
    db.prepare('DELETE FROM suppressions WHERE workspace_id=? AND email=? AND reason=?').run(workspaceId, chk.email, 'unsubscribed');
    logConsent(db, workspaceId, chk.email, 'signup', source, ip);
    return { contactId: existing.id };
  }
  const r = db.prepare("INSERT INTO contacts (workspace_id, email, name, status, consent_source, consent_at, consent_ip) VALUES (?,?,?,'pending',?,datetime('now'),?)").run(workspaceId, chk.email, name || null, source, ip);
  logConsent(db, workspaceId, chk.email, 'signup', source, ip);
  return { contactId: Number(r.lastInsertRowid) };
}

export function confirmContact(db, contactId, ip = null) {
  const c = db.prepare('SELECT * FROM contacts WHERE id=?').get(contactId);
  if (!c || c.status !== 'pending') return c;
  db.prepare("UPDATE contacts SET status='subscribed', consent_at=datetime('now'), consent_ip=COALESCE(?, consent_ip) WHERE id=?").run(ip, contactId);
  logConsent(db, c.workspace_id, c.email, 'confirmed', 'double opt-in', ip);
  return { ...c, status: 'subscribed' };
}

export function unsubscribeContact(db, contactId, { source = 'link', ip = null, messageId = null } = {}) {
  const c = db.prepare('SELECT * FROM contacts WHERE id=?').get(contactId);
  if (!c) return null;
  tx(db, () => {
    if (c.status !== 'unsubscribed') {
      db.prepare("UPDATE contacts SET status='unsubscribed' WHERE id=? AND status IN ('subscribed','pending')").run(contactId);
      suppress(db, c.workspace_id, c.email, 'unsubscribed');
      logConsent(db, c.workspace_id, c.email, 'unsubscribed', source, ip);
    }
    if (messageId) db.prepare("UPDATE messages SET unsubscribed_at=COALESCE(unsubscribed_at, datetime('now')) WHERE id=?").run(messageId);
  });
  return c;
}

// Bounce or complaint for one address. Hard bounces and complaints suppress the address for good.
export function recordFeedback(db, { workspaceId, email, messageId = null, type, detail = '' }) {
  const e = normalizeEmail(email);
  const status = type === 'complaint' ? 'complained' : 'bounced';
  tx(db, () => {
    db.prepare("UPDATE contacts SET status=? WHERE workspace_id=? AND email=? AND status!='complained'").run(status, workspaceId, e);
    suppress(db, workspaceId, e, status);
    if (messageId) db.prepare(`UPDATE messages SET ${type === 'complaint' ? 'complained_at' : 'bounced_at'}=COALESCE(${type === 'complaint' ? 'complained_at' : 'bounced_at'}, datetime('now')) WHERE id=?`).run(messageId);
    const camp = messageId ? db.prepare('SELECT campaign_id FROM messages WHERE id=?').get(messageId)?.campaign_id : null;
    db.prepare('INSERT INTO events (workspace_id, campaign_id, message_id, type, detail) VALUES (?,?,?,?,?)').run(workspaceId, camp ?? null, messageId, type, String(detail).slice(0, 500));
  });
}
