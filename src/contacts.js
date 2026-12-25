// Audience: importing with proof of consent, sign-up with double opt-in, opt-outs, bounces, complaints, erasure.
import { checkEmail, normalizeEmail, parseCsv } from './validate.js';
import { plain } from './content.js';
import { fail } from './errors.js';
import { tx } from './db.js';

const BLOCKING = new Set(['unsubscribed', 'bounced', 'complained']);
const IMPORT_CHUNK = 2000, SKIPPED_SHOWN = 200;

export function logConsent(db, workspaceId, email, action, source = null, ip = null) {
  db.prepare('INSERT INTO consent_log (workspace_id, email, action, source, ip) VALUES (?,?,?,?,?)').run(workspaceId, email, action, source, ip);
}

export function isSuppressed(db, workspaceId, email) {
  return Boolean(db.prepare('SELECT 1 FROM suppressions WHERE workspace_id=? AND email=?').get(workspaceId, email));
}

// Puts an address on the do-not-mail list. A complaint or bounce is never replaced by a milder reason,
// because an opt-out can be lifted by signing up again and those two can't.
export function suppress(db, workspaceId, email, reason) {
  db.prepare(`INSERT INTO suppressions (workspace_id, email, reason) VALUES (?,?,?)
    ON CONFLICT DO UPDATE SET reason=excluded.reason WHERE suppressions.reason NOT IN ('bounced','complained') OR excluded.reason='complained'`).run(workspaceId, email, reason);
}

// When someone agreed. "05/04/2024" is 5 April, the way dates are written in India.
// A date that can't be read, or is still to come, counts as the day of the import.
function agreedOn(text) {
  const now = new Date(), s = String(text ?? '').trim(), m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b/);
  if (!m) { const at = new Date(s); return at <= now ? at : now; }
  const [day, month] = +m[2] > 12 ? [+m[2], +m[1]] : [+m[1], +m[2]], at = new Date(Date.UTC(+m[3], month - 1, day));
  return at.getUTCDate() === day && at.getUTCMonth() === month - 1 && at <= now ? at : now;
}

// CSV import. The sender has to say where consent came from and tick that they hold it.
// Opted-out, bounced and complained addresses are never brought back by an import.
// Works in chunks, so a big file doesn't hold up everyone else; importing the same file again is harmless.
export async function importContacts(db, workspaceId, { csv, consentSource, attested, tag = '', ip = null }) {
  const source = String(consentSource || '').trim().slice(0, 500);
  if (!attested) throw fail(400, 'Confirm that everyone on this list agreed to hear from you.');
  if (source.length < 5) throw fail(400, 'Say where and how these people signed up.');
  const rows = parseCsv(csv);
  if (!rows.length) throw fail(400, 'The file has no rows.');
  const columns = Object.keys(rows[0]), column = (...names) => columns.find((k) => names.includes(k.replace(/[\s_-]/g, '')));
  const emailKey = column('email', 'emailaddress', 'mail');
  if (!emailKey) throw fail(400, 'The file needs an "email" column.');
  const nameKey = column('name', 'fullname', 'firstname');
  const dateKey = column('consentat', 'consentdate', 'signedup', 'signupdate', 'optindate', 'created');

  const unused = columns.filter((k) => k && ![emailKey, nameKey, dateKey].includes(k)).slice(0, 20).map((k) => k.slice(0, 40));
  const result = { added: 0, updated: 0, skipped: [], skippedTotal: 0, total: rows.length, unused };
  const skip = (line, email, reason, suggestion) => { result.skippedTotal++; if (result.skipped.length < SKIPPED_SHOWN) result.skipped.push({ line, email, reason, suggestion }); };
  const seen = new Set();
  const suppressed = db.prepare('SELECT 1 FROM suppressions WHERE workspace_id=? AND email=?');
  const get = db.prepare('SELECT id, status FROM contacts WHERE workspace_id=? AND email=?');
  const ins = db.prepare("INSERT INTO contacts (workspace_id, email, name, tags, status, consent_source, consent_at, consent_ip) VALUES (?,?,?,?,'subscribed',?,?,?)");
  const consent = db.prepare("INSERT INTO consent_log (workspace_id, email, action, source, ip) VALUES (?,?,'import',?,?)");
  const upd = db.prepare("UPDATE contacts SET name=COALESCE(NULLIF(?,''), name), tags=CASE WHEN ?='' OR instr(','||tags||',', ','||?||',')>0 THEN tags WHEN tags='' THEN ? ELSE tags||','||? END WHERE id=?");

  for (let start = 0; start < rows.length; start += IMPORT_CHUNK) {
    if (start) await new Promise((r) => setImmediate(r));
    tx(db, () => {
      for (const [i, r] of rows.slice(start, start + IMPORT_CHUNK).entries()) {
        const line = start + i + 2, chk = checkEmail(r[emailKey]), email = chk.email;
        if (!chk.ok) { skip(line, email.slice(0, 254), chk.reason, chk.suggestion); continue; }
        if (seen.has(email)) { skip(line, email, 'duplicate'); continue; }
        seen.add(email);
        if (suppressed.get(workspaceId, email)) { skip(line, email, 'suppressed'); continue; }
        const name = plain(nameKey ? r[nameKey] : '').slice(0, 120), existing = get.get(workspaceId, email);
        if (existing) {
          if (BLOCKING.has(existing.status)) { skip(line, email, existing.status); continue; }
          upd.run(name, tag, tag, tag, tag, existing.id); result.updated++;
        } else {
          ins.run(workspaceId, email, name || null, tag, source, agreedOn(dateKey && r[dateKey]).toISOString(), ip);
          consent.run(workspaceId, email, source, ip);
          result.added++;
        }
      }
    });
  }
  return result;
}

// Public sign-up form: the contact stays "pending" until they click the link we email them.
// Someone who opted out stays on the do-not-mail list until then, since anyone can type in another person's address.
export function signupPending(db, workspaceId, { email, name = '', ip = null, source = 'signup form' }) {
  const chk = checkEmail(email);
  if (!chk.ok) throw fail(400, chk.suggestion ? `Did you mean ${chk.suggestion}?` : 'Please enter a valid email address.');
  return tx(db, () => {
    const existing = db.prepare('SELECT id, status FROM contacts WHERE workspace_id=? AND email=?').get(workspaceId, chk.email);
    const reason = db.prepare('SELECT reason FROM suppressions WHERE workspace_id=? AND email=?').get(workspaceId, chk.email)?.reason;
    if (existing?.status === 'subscribed') return { contactId: existing.id, email: chk.email, already: true };
    if (['bounced', 'complained'].includes(existing?.status) || ['bounced', 'complained'].includes(reason)) return { contactId: existing?.id, email: chk.email, blocked: true };
    let id = existing?.id;
    if (id) db.prepare("UPDATE contacts SET status='pending', consent_source=?, consent_at=datetime('now'), consent_ip=? WHERE id=?").run(source, ip, id);
    else id = Number(db.prepare("INSERT INTO contacts (workspace_id, email, name, status, consent_source, consent_at, consent_ip) VALUES (?,?,?,'pending',?,datetime('now'),?)").run(workspaceId, chk.email, plain(name).slice(0, 120) || null, source, ip).lastInsertRowid);
    logConsent(db, workspaceId, chk.email, 'signup', source, ip);
    return { contactId: id, email: chk.email };
  });
}

export function confirmContact(db, contactId, ip = null) {
  return tx(db, () => {
    const c = db.prepare('SELECT * FROM contacts WHERE id=?').get(contactId);
    if (!c || c.status !== 'pending') return c;
    db.prepare("DELETE FROM suppressions WHERE workspace_id=? AND email=? AND reason IN ('unsubscribed','erased')").run(c.workspace_id, c.email);
    db.prepare("UPDATE contacts SET status='subscribed', consent_at=datetime('now'), consent_ip=COALESCE(?, consent_ip) WHERE id=?").run(ip, contactId);
    logConsent(db, c.workspace_id, c.email, 'confirmed', 'double opt-in', ip);
    return { ...c, status: 'subscribed' };
  });
}

export function unsubscribeContact(db, contactId, { source = 'link', ip = null, messageId = null } = {}) {
  return tx(db, () => {
    const c = db.prepare('SELECT * FROM contacts WHERE id=?').get(contactId);
    if (!c) return null;
    if (c.status !== 'unsubscribed' && c.status !== 'erased') {
      db.prepare("UPDATE contacts SET status='unsubscribed' WHERE id=? AND status IN ('subscribed','pending')").run(contactId);
      suppress(db, c.workspace_id, c.email, 'unsubscribed');
      logConsent(db, c.workspace_id, c.email, 'unsubscribed', source, ip);
    }
    if (messageId) db.prepare("UPDATE messages SET unsubscribed_at=COALESCE(unsubscribed_at, datetime('now')) WHERE id=? AND contact_id=?").run(messageId, contactId);
    return c;
  });
}

// Bounce or complaint for one address. Hard bounces and complaints suppress the address for good.
export function recordFeedback(db, { workspaceId, email, messageId = null, type, detail = '' }) {
  const e = normalizeEmail(email), complaint = type === 'complaint', status = complaint ? 'complained' : 'bounced', column = `${status}_at`;
  tx(db, () => {
    db.prepare("UPDATE contacts SET status=? WHERE workspace_id=? AND email=? AND status!='complained'").run(status, workspaceId, e);
    suppress(db, workspaceId, e, status);
    // Providers repeat their reports, so only the first one is counted and logged.
    if (messageId && !db.prepare(`UPDATE messages SET ${column}=datetime('now') WHERE id=? AND ${column} IS NULL`).run(messageId).changes) return;
    const camp = messageId ? db.prepare('SELECT campaign_id FROM messages WHERE id=?').get(messageId)?.campaign_id : null;
    db.prepare('INSERT INTO events (workspace_id, campaign_id, message_id, type, detail) VALUES (?,?,?,?,?)').run(workspaceId, camp ?? null, messageId, type, String(detail).slice(0, 500));
  });
}

// Right to erasure: removes who the person is, and keeps two things we have to keep. The address stays on the
// do-not-mail list so that a later import can't mail them again, and the consent log stays as proof.
// Their past emails stay counted, without a name, so erasing people doesn't refill a plan.
export function eraseContact(db, workspaceId, contactId) {
  return tx(db, () => {
    const c = db.prepare("SELECT id, email FROM contacts WHERE id=? AND workspace_id=? AND status!='erased'").get(contactId, workspaceId);
    if (!c) throw fail(404, 'Contact not found.');
    suppress(db, workspaceId, c.email, 'erased');
    logConsent(db, workspaceId, c.email, 'erased', 'erased by the sender');
    db.prepare("UPDATE messages SET status='skipped' WHERE contact_id=? AND status='queued'").run(c.id);
    db.prepare('UPDATE events SET detail=NULL WHERE message_id IN (SELECT id FROM messages WHERE contact_id=?)').run(c.id); // bounce texts quote the address
    db.prepare("UPDATE contacts SET email=?, name=NULL, tags='', status='erased', consent_source='erased', consent_ip=NULL WHERE id=?").run(`erased-${c.id}@erased.invalid`, c.id);
  });
}
