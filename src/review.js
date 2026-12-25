// Sender review: new accounts apply, an admin approves before anything can be sent.
// This is the main defence against spammers, who would otherwise get the shared sending reputation blocked.
import { tx } from './db.js';
import { allowance } from './plans.js';
import { fail } from './errors.js';

const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'hotmail.com', 'outlook.com', 'live.com', 'rediffmail.com', 'icloud.com', 'aol.com', 'proton.me', 'protonmail.com', 'zoho.com']);
const BAD_SOURCE = /\b(bought|buy|purchas|rent|scrap|harvest|extract|data ?base vendor|list vendor|leads? (list|database)|cold)\w*/i;

export function submitApplication(db, ws, b) {
  const website = String(b.website || '').trim(), desc = String(b.business_desc || '').trim(), source = String(b.list_source || '').trim();
  const volume = Math.round(Number(b.expected_volume));
  if (!ws.from_email || !String(ws.postal_address || '').trim()) throw fail(400, 'Set your From address and postal address in Settings first.');
  if (!/^https?:\/\/[^\s.]+\.[^\s]+$/.test(website)) throw fail(400, 'Enter your website, starting with https://');
  if (desc.length < 30) throw fail(400, 'Describe your business and what you will email people about (at least a couple of sentences).');
  if (source.length < 20) throw fail(400, 'Say how people joined your list.');
  if (!Number.isFinite(volume) || volume < 1) throw fail(400, 'Estimate how many emails you will send a month.');
  if (ws.review_status === 'approved') throw fail(409, 'Your account is already approved.');
  db.prepare("UPDATE workspaces SET website=?, business_desc=?, list_source=?, expected_volume=?, applied_at=datetime('now'), review_status='pending' WHERE id=?")
    .run(website.slice(0, 200), desc.slice(0, 2000), source.slice(0, 1000), volume, ws.id);
  return db.prepare('SELECT * FROM workspaces WHERE id=?').get(ws.id);
}

// Signals for the reviewer. None decides on its own.
export function riskFlags(db, ws) {
  const flags = [];
  const fromDomain = (ws.from_email || '').split('@')[1] || '';
  if (FREE_MAIL.has(fromDomain)) flags.push({ level: 'high', text: `Sends from a free mailbox (${fromDomain}). Inbox providers reject bulk mail sent as Gmail or Yahoo addresses.` });
  if (ws.website && fromDomain) {
    let host = ''; try { host = new URL(ws.website).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
    if (host && !fromDomain.endsWith(host) && !host.endsWith(fromDomain)) flags.push({ level: 'medium', text: `Website (${host}) and sending domain (${fromDomain}) differ.` });
  }
  if (BAD_SOURCE.test(ws.list_source || '')) flags.push({ level: 'high', text: 'The list source mentions buying, renting, scraping or cold leads.' });
  const sources = db.prepare("SELECT source, COUNT(*) n FROM consent_log WHERE workspace_id=? AND action='import' GROUP BY source ORDER BY n DESC").all(ws.id);
  if (sources.some((s) => BAD_SOURCE.test(s.source || ''))) flags.push({ level: 'high', text: 'An import\'s consent source mentions buying, renting, scraping or cold leads.' });
  const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM contacts WHERE workspace_id=? GROUP BY status').all(ws.id).map((r) => [r.status, r.n]));
  const contacts = Object.values(counts).reduce((a, b) => a + b, 0);
  if (ws.expected_volume && contacts && ws.expected_volume > contacts * 8) flags.push({ level: 'low', text: `Expects ${ws.expected_volume.toLocaleString('en-IN')} emails a month with ${contacts.toLocaleString('en-IN')} contacts.` });
  if (contacts > 20000 && (Date.now() - Date.parse(ws.created_at.replace(' ', 'T') + 'Z')) < 3 * 864e5) flags.push({ level: 'medium', text: `Imported ${contacts.toLocaleString('en-IN')} contacts within days of signing up.` });
  const r = db.prepare(`SELECT SUM(m.status='sent') sent, SUM(m.bounced_at IS NOT NULL) b, SUM(m.complained_at IS NOT NULL) c FROM messages m JOIN campaigns k ON k.id=m.campaign_id WHERE k.workspace_id=?`).get(ws.id);
  if (r.sent && r.b / r.sent > 0.02) flags.push({ level: 'high', text: `Bounce rate ${(100 * r.b / r.sent).toFixed(1)}%.` });
  if (r.sent && r.c / r.sent > 0.0008) flags.push({ level: 'high', text: `Spam complaint rate ${(100 * r.c / r.sent).toFixed(2)}%.` });
  if (!ws.domain_verified) flags.push({ level: 'low', text: 'Sending domain not verified yet.' });
  return { flags, contacts, counts, sources, sent: r.sent || 0, bounced: r.b || 0, complained: r.c || 0 };
}

export function listForAdmin(db, status) {
  const rows = db.prepare(`SELECT w.*, (SELECT email FROM users u WHERE u.workspace_id=w.id ORDER BY id LIMIT 1) owner FROM workspaces w
    ${status ? 'WHERE w.review_status=?' : ''} ORDER BY CASE w.review_status WHEN 'pending' THEN 0 ELSE 1 END, w.applied_at DESC, w.id DESC LIMIT 200`).all(...(status ? [status] : []));
  return rows.map((w) => { const r = riskFlags(db, w); return { id: w.id, name: w.name, owner: w.owner, review_status: w.review_status, status: w.status, plan: w.plan, applied_at: w.applied_at, created_at: w.created_at, contacts: r.contacts, sent: r.sent, highFlags: r.flags.filter((f) => f.level === 'high').length, flags: r.flags.length }; });
}

export function detailForAdmin(db, id) {
  const w = db.prepare('SELECT * FROM workspaces WHERE id=?').get(id);
  if (!w) throw fail(404, 'Workspace not found.');
  return {
    workspace: w,
    owner: db.prepare('SELECT email, created_at FROM users WHERE workspace_id=? ORDER BY id LIMIT 1').get(id),
    risk: riskFlags(db, w),
    allowance: allowance(db, w),
    campaigns: db.prepare('SELECT id, name, subject, status, status_reason, started_at FROM campaigns WHERE workspace_id=? ORDER BY id DESC LIMIT 10').all(id),
    sample: db.prepare("SELECT email, consent_source, consent_at FROM contacts WHERE workspace_id=? AND status!='erased' ORDER BY RANDOM() LIMIT 10").all(id),
    payments: db.prepare("SELECT id, provider, plan, currency, total, charged_total, charged_currency, status, fail_code, refund_state, dispute_state, invoice_no, provider_payment_id, created_at, paid_at, period_end FROM payments WHERE workspace_id=? ORDER BY id DESC LIMIT 20").all(id),
    disputes: db.prepare('SELECT d.id, d.payment_id, d.state, d.reason, d.respond_by, d.updated_at FROM disputes d JOIN payments p ON p.id=d.payment_id WHERE p.workspace_id=? ORDER BY d.updated_at DESC LIMIT 10').all(id),
    actions: db.prepare('SELECT admin_email, action, note, created_at FROM admin_actions WHERE workspace_id=? ORDER BY id DESC LIMIT 30').all(id),
  };
}

// Approve, reject, block, unblock or change quota. Every action is logged with who did it.
export function adminAction(db, adminEmail, id, { action, note = '', monthly_quota }) {
  const w = db.prepare('SELECT * FROM workspaces WHERE id=?').get(id);
  if (!w) throw fail(404, 'Workspace not found.');
  const n = String(note).trim().slice(0, 1000);
  tx(db, () => {
    if (action === 'approve') db.prepare("UPDATE workspaces SET review_status='approved', review_note=?, reviewed_at=datetime('now'), reviewed_by=? WHERE id=?").run(n || null, adminEmail, id);
    else if (action === 'reject') {
      if (!n) throw fail(400, 'Give a reason; the sender sees it.');
      db.prepare("UPDATE workspaces SET review_status='rejected', review_note=?, reviewed_at=datetime('now'), reviewed_by=? WHERE id=?").run(n, adminEmail, id);
    } else if (action === 'block') {
      if (!n) throw fail(400, 'Give a reason; the sender sees it.');
      db.prepare("UPDATE workspaces SET status='blocked', blocked_reason=? WHERE id=?").run(n, id);
      db.prepare("UPDATE campaigns SET status='stopped', status_reason=? WHERE workspace_id=? AND status IN ('sending','paused')").run(`Stopped by review: ${n}`, id);
      db.prepare("UPDATE messages SET status='skipped' WHERE status='queued' AND campaign_id IN (SELECT id FROM campaigns WHERE workspace_id=?)").run(id);
    } else if (action === 'unblock') db.prepare("UPDATE workspaces SET status='active', blocked_reason=NULL WHERE id=?").run(id);
    else if (action === 'quota') {
      const q = Math.round(Number(monthly_quota));
      if (!Number.isFinite(q) || q < 0 || q > 1e9) throw fail(400, 'Enter a number of emails.');
      db.prepare('UPDATE workspaces SET monthly_quota=? WHERE id=?').run(q, id);
    } else throw fail(400, 'Unknown action.');
    db.prepare('INSERT INTO admin_actions (workspace_id, admin_email, action, note) VALUES (?,?,?,?)').run(id, adminEmail, action, action === 'quota' ? `${monthly_quota}` : n || null);
  });
  return db.prepare('SELECT * FROM workspaces WHERE id=?').get(id);
}
