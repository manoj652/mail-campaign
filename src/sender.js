// The send queue: checks before a campaign starts, staged sending to new contacts,
// batches, per-message tracking links, and automatic pause or block on bad bounce or complaint rates.
import { markdownToHtml, markdownToText, renderEmail, renderText, lintCampaign, extractUrls } from './content.js';
import { buildMime } from './mime.js';
import { sign } from './security.js';
import { tx } from './db.js';
import { allowance } from './plans.js';

const err = (status, message) => Object.assign(new Error(message), { status });

function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

export function audienceQuery(tag) {
  return `SELECT c.id, c.first_sent_at FROM contacts c
    WHERE c.workspace_id=? AND c.status='subscribed'
      AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.workspace_id=c.workspace_id AND s.email=c.email)
      ${tag ? "AND instr(','||c.tags||',', ','||?||',')>0" : ''}`;
}

export function sentThisMonth(db, workspaceId) {
  return db.prepare(`SELECT COUNT(*) n FROM messages m JOIN campaigns c ON c.id=m.campaign_id
    WHERE c.workspace_id=? AND m.status='sent' AND m.sent_at >= strftime('%Y-%m-01','now')`).get(workspaceId).n;
}

// Everything that has to be true before mail goes out. Returns a list of reasons; empty means ready.
export function preflight(db, config, providerName, ws, campaign, { test = false } = {}) {
  const problems = [];
  if (ws.status !== 'active') problems.push(`Sending is blocked for this workspace: ${ws.blocked_reason || 'contact support'}.`);
  if (!test && ws.review_status === 'new') problems.push('Apply to send (Overview page). We check every new sender before their first campaign.');
  if (!test && ws.review_status === 'pending') problems.push('Your account is waiting for review. You can send once it is approved.');
  if (!test && ws.review_status === 'rejected') problems.push(`Your application was not approved: ${ws.review_note || 'contact support'}.`);
  if (allowance(db, ws).expired) problems.push('Your plan has ended. Renew it in Billing to keep sending.');
  if (!ws.from_email) problems.push('Set a From address in Settings.');
  if (!String(ws.postal_address || '').trim()) problems.push('Add a postal address in Settings. The law requires it in every email (CAN-SPAM).');
  if (providerName !== 'outbox' && !ws.domain_verified) problems.push('Verify your sending domain (SPF, DKIM and DMARC) in Settings.');
  for (const i of lintCampaign(campaign)) if (i.level === 'error') problems.push(i.text);
  return problems;
}

export function createSender({ db, config, provider, now = () => Date.now() }) {
  const base = config.baseUrl;
  const urls = {
    unsub: (w, c, m) => `${base}/u/${sign(config.secret, 'u', { w, c, m })}`,
    open: (m) => `${base}/t/o/${sign(config.secret, 'o', { m })}.gif`,
    click: (m, l) => `${base}/t/c/${sign(config.secret, 'c', { m, l })}`,
  };

  function start(workspaceId, campaignId) {
    const ws = db.prepare('SELECT * FROM workspaces WHERE id=?').get(workspaceId);
    const camp = db.prepare('SELECT * FROM campaigns WHERE id=? AND workspace_id=?').get(campaignId, workspaceId);
    if (!camp) throw err(404, 'Campaign not found.');
    if (camp.status === 'paused') { db.prepare("UPDATE campaigns SET status='sending', status_reason=NULL WHERE id=?").run(campaignId); return { resumed: true }; }
    if (camp.status !== 'draft') throw err(409, `This campaign is already ${camp.status}.`);
    const problems = preflight(db, config, provider.name, ws, camp);
    if (problems.length) throw Object.assign(err(422, problems[0]), { problems });
    const audience = db.prepare(audienceQuery(camp.tag)).all(...(camp.tag ? [workspaceId, camp.tag] : [workspaceId]));
    if (!audience.length) throw err(422, 'Nobody in this audience is subscribed.');
    const left = allowance(db, ws).remaining;
    if (audience.length > left) throw err(402, `This send needs ${audience.length} emails but your plan has ${left} left. Upgrade in Billing.`);

    // Staging: people never mailed before go out in waves so a bad list is caught early.
    const known = audience.filter((a) => a.first_sent_at), fresh = shuffle(audience.filter((a) => !a.first_sent_at));
    const stageOf = new Map(known.map((a) => [a.id, 1]));
    if (fresh.length > config.firstStage) {
      const second = Math.ceil((fresh.length - config.firstStage) * config.secondStagePct / 100);
      fresh.forEach((a, i) => stageOf.set(a.id, i < config.firstStage ? 1 : i < config.firstStage + second ? 2 : 3));
    } else fresh.forEach((a) => stageOf.set(a.id, 1));

    const html = markdownToHtml(camp.body_md);
    tx(db, () => {
      const li = db.prepare('INSERT INTO links (campaign_id, url) VALUES (?,?)');
      for (const u of extractUrls(html)) li.run(campaignId, u);
      const mi = db.prepare('INSERT OR IGNORE INTO messages (campaign_id, contact_id, stage) VALUES (?,?,?)');
      for (const [cid, st] of stageOf) mi.run(campaignId, cid, st);
      db.prepare("UPDATE campaigns SET status='sending', stage=1, stage_started_at=?, started_at=datetime('now') WHERE id=?").run(now(), campaignId);
    });
    const stages = [1, 2, 3].map((s) => [...stageOf.values()].filter((v) => v === s).length);
    return { queued: audience.length, stages };
  }

  function personalise(text, contact) {
    const first = (contact.name || '').trim().split(/\s+/)[0] || 'there';
    return String(text).replaceAll('{{first_name}}', first).replaceAll('{{name}}', contact.name || '').replaceAll('{{email}}', contact.email);
  }

  async function sendOne(ws, camp, msg, contact, links) {
    const unsubscribeUrl = urls.unsub(ws.id, contact.id, msg.id);
    let html = markdownToHtml(personalise(camp.body_md, contact));
    for (const l of links) html = html.replaceAll(`href="${l.url.replace(/&/g, '&amp;')}"`, `href="${urls.click(msg.id, l.id)}"`);
    const full = renderEmail({ bodyHtml: html, preheader: camp.preheader, workspace: ws, unsubscribeUrl, openPixelUrl: urls.open(msg.id) });
    const text = renderText({ bodyText: markdownToText(personalise(camp.body_md, contact)), workspace: ws, unsubscribeUrl });
    const { raw } = buildMime({
      fromName: ws.from_name, fromEmail: ws.from_email, to: contact.email, replyTo: ws.reply_to, subject: personalise(camp.subject, contact),
      html: full, text, unsubscribeUrl, headers: { 'X-Campaign-ID': `${ws.id}-${camp.id}`, 'Feedback-ID': `${camp.id}:${ws.id}:campaign:mc` },
    });
    return provider.send({ raw, from: ws.from_email, to: contact.email, tags: { workspace: ws.id, campaign: camp.id, message: msg.id } });
  }

  // Counts for the rate brakes. Bounce and complaint rates are measured against sent mail.
  function rates(campaignId) {
    const r = db.prepare(`SELECT SUM(status='sent') sent, SUM(bounced_at IS NOT NULL) bounced, SUM(complained_at IS NOT NULL) complained FROM messages WHERE campaign_id=?`).get(campaignId);
    const sent = r.sent || 0;
    return { sent, bounced: r.bounced || 0, complained: r.complained || 0, bouncePct: sent ? (100 * (r.bounced || 0)) / sent : 0, complaintPct: sent ? (100 * (r.complained || 0)) / sent : 0 };
  }

  function checkBrakes(ws, camp) {
    const L = config.limits, r = rates(camp.id);
    const fmt = (x) => x.toFixed(2);
    if ((r.bounced >= L.blockBounceMin && r.bouncePct >= L.blockBouncePct) || (r.complained >= L.blockComplaintMin && r.complaintPct >= L.blockComplaintPct)) {
      const reason = `Stopped automatically: ${fmt(r.bouncePct)}% bounced and ${fmt(r.complaintPct)}% marked as spam. An admin has to review this account.`;
      tx(db, () => {
        db.prepare("UPDATE workspaces SET status='blocked', blocked_reason=? WHERE id=?").run(reason, ws.id);
        db.prepare("UPDATE campaigns SET status='stopped', status_reason=? WHERE workspace_id=? AND status IN ('sending','paused')").run(reason, ws.id);
        db.prepare("UPDATE messages SET status='skipped' WHERE status='queued' AND campaign_id IN (SELECT id FROM campaigns WHERE workspace_id=?)").run(ws.id);
        db.prepare('INSERT INTO events (workspace_id, campaign_id, type, detail) VALUES (?,?,?,?)').run(ws.id, camp.id, 'blocked', reason);
      });
      return 'blocked';
    }
    if ((r.bounced >= L.pauseBounceMin && r.bouncePct >= L.pauseBouncePct) || (r.complained >= L.pauseComplaintMin && r.complaintPct >= L.pauseComplaintPct)) {
      const reason = `Paused automatically: ${fmt(r.bouncePct)}% bounced and ${fmt(r.complaintPct)}% marked as spam. Clean the list before resuming.`;
      db.prepare("UPDATE campaigns SET status='paused', status_reason=? WHERE id=?").run(reason, camp.id);
      db.prepare('INSERT INTO events (workspace_id, campaign_id, type, detail) VALUES (?,?,?,?)').run(ws.id, camp.id, 'paused', reason);
      return 'paused';
    }
    return null;
  }

  // One pass over every campaign that is sending. Call on a timer.
  let running = false;
  async function tick() {
    if (running) return { busy: true };
    running = true;
    let sentCount = 0;
    try {
      for (const camp of db.prepare("SELECT * FROM campaigns WHERE status='sending'").all()) {
        const ws = db.prepare('SELECT * FROM workspaces WHERE id=?').get(camp.workspace_id);
        if (checkBrakes(ws, camp)) continue;
        const batch = db.prepare(`SELECT m.id, m.contact_id FROM messages m WHERE m.campaign_id=? AND m.status='queued' AND m.stage<=? ORDER BY m.stage, m.id LIMIT ?`).all(camp.id, camp.stage, config.batchSize);
        if (!batch.length) {
          const next = db.prepare("SELECT MIN(stage) s FROM messages WHERE campaign_id=? AND status='queued'").get(camp.id).s;
          if (next == null) {
            db.prepare("UPDATE campaigns SET status='sent', finished_at=datetime('now') WHERE id=?").run(camp.id);
          } else if (now() - camp.stage_started_at >= config.stageWaitMs) {
            db.prepare('UPDATE campaigns SET stage=?, stage_started_at=? WHERE id=?').run(next, now(), camp.id);
          }
          continue;
        }
        const links = db.prepare('SELECT id, url FROM links WHERE campaign_id=?').all(camp.id);
        for (const m of batch) {
          const contact = db.prepare('SELECT * FROM contacts WHERE id=?').get(m.contact_id);
          // Someone may have opted out or bounced after the campaign was queued.
          if (contact.status !== 'subscribed' || db.prepare('SELECT 1 FROM suppressions WHERE workspace_id=? AND email=?').get(ws.id, contact.email)) {
            db.prepare("UPDATE messages SET status='skipped' WHERE id=?").run(m.id); continue;
          }
          try {
            const res = await sendOne(ws, camp, m, contact, links);
            db.prepare("UPDATE messages SET status='sent', provider_id=?, sent_at=datetime('now') WHERE id=?").run(res.id, m.id);
            db.prepare("UPDATE contacts SET first_sent_at=COALESCE(first_sent_at, datetime('now')), last_sent_at=datetime('now') WHERE id=?").run(contact.id);
            sentCount++;
          } catch (e) {
            if (e.status === 429 || /throttl|rate/i.test(e.message)) break; // try again next tick
            db.prepare("UPDATE messages SET status='failed', error=? WHERE id=?").run(String(e.message).slice(0, 500), m.id);
          }
        }
      }
    } finally { running = false; }
    return { sent: sentCount };
  }

  return { start, tick, rates, urls, sendOne };
}
