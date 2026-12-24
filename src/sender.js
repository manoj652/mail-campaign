// The send queue: checks before a campaign starts, staged sending to new contacts,
// batches, per-message tracking links, and automatic pause or block on bad bounce or complaint rates.
//
// A message goes queued -> sending -> sent or failed. It is marked "sending" before the mail service is called, so if the
// app dies in between, it is never sent twice: after a while it counts as failed instead.
import { markdownToHtml, markdownToText, renderEmail, renderText, lintCampaign, extractUrls, plain } from './content.js';
import { buildMime } from './mime.js';
import { sign } from './security.js';
import { isSuppressed } from './contacts.js';
import { tx } from './db.js';
import { allowance } from './plans.js';
import { fail } from './errors.js';
import { log } from './log.js';

const MIN = 60_000;
const LOST_AFTER = 10 * MIN;  // longer than any provider's time limit
const MAX_TRIES = 5;          // for an address that can't take mail right now
const REFUSED_IN_A_ROW = 10;  // then something is wrong with the campaign or its From address, not with the people

function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

export function audienceQuery(tag) {
  return `SELECT c.id, c.first_sent_at FROM contacts c
    WHERE c.workspace_id=? AND c.status='subscribed'
      AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.workspace_id=c.workspace_id AND s.email=c.email)
      ${tag ? "AND instr(','||c.tags||',', ','||?||',')>0" : ''}`;
}

// Everything that has to be true before mail goes out. Returns a list of reasons; empty means ready.
export function preflight(db, config, providerName, ws, campaign, { test = false, plan = allowance(db, ws) } = {}) {
  const problems = [];
  if (ws.status !== 'active') problems.push(`Sending is blocked for this workspace: ${ws.blocked_reason || 'contact support'}.`);
  if (!test && ws.review_status === 'new') problems.push('Apply to send (Overview page). We check every new sender before their first campaign.');
  if (!test && ws.review_status === 'pending') problems.push('Your account is waiting for review. You can send once it is approved.');
  if (!test && ws.review_status === 'rejected') problems.push(`Your application was not approved: ${ws.review_note || 'contact support'}.`);
  if (!test && plan.expired) problems.push('Your plan has ended. Renew it in Billing to keep sending.');
  if (!ws.from_email) problems.push('Set a From address in Settings.');
  if (!String(ws.postal_address || '').trim()) problems.push('Add a postal address in Settings. The law requires it in every email (CAN-SPAM).');
  if (providerName !== 'outbox' && !ws.domain_verified) problems.push('Verify your sending domain (SPF, DKIM and DMARC) in Settings.');
  for (const i of lintCampaign(campaign)) if (i.level === 'error') problems.push(i.text);
  return problems;
}

export function createSender({ db, config, provider, now = () => Date.now() }) {
  const urls = {
    unsub: (w, c, m) => `${config.baseUrl}/u/${sign(config.secret, 'u', { w, c, m })}`,
    open: (m) => `${config.baseUrl}/t/o/${sign(config.secret, 'o', { m })}.gif`,
    click: (m, l) => `${config.baseUrl}/t/c/${sign(config.secret, 'c', { m, l })}`,
  };
  const workspace = (id) => db.prepare('SELECT * FROM workspaces WHERE id=?').get(id);
  const event = (camp, type, detail) => db.prepare('INSERT INTO events (workspace_id, campaign_id, type, detail) VALUES (?,?,?,?)').run(camp.workspace_id, camp.id, type, detail);

  // Starts a draft, or resumes a paused campaign after the same checks.
  function start(workspaceId, campaignId) {
    return tx(db, () => {
      const ws = workspace(workspaceId);
      const camp = db.prepare('SELECT * FROM campaigns WHERE id=? AND workspace_id=?').get(campaignId, workspaceId);
      if (!camp) throw fail(404, 'Campaign not found.');
      if (camp.status !== 'draft' && camp.status !== 'paused') throw fail(409, `This campaign is already ${camp.status}.`);
      const problems = preflight(db, config, provider.name, ws, camp);
      if (problems.length) throw fail(422, problems[0], { problems });
      const left = allowance(db, ws).remaining;
      const needs = (n) => { if (n > left) throw fail(402, `This send needs ${n.toLocaleString('en-IN')} emails but your plan has ${left.toLocaleString('en-IN')} left. Upgrade in Billing.`); };

      if (camp.status === 'paused') {
        needs(db.prepare("SELECT COUNT(*) n FROM messages WHERE campaign_id=? AND status='queued'").get(campaignId).n);
        db.prepare("UPDATE campaigns SET status='sending', status_reason=NULL, resumed_at=datetime('now') WHERE id=?").run(campaignId);
        return { resumed: true };
      }

      const audience = db.prepare(audienceQuery(camp.tag)).all(...(camp.tag ? [workspaceId, camp.tag] : [workspaceId]));
      if (!audience.length) throw fail(422, 'Nobody in this audience is subscribed.');
      needs(audience.length);

      // Staging: people never mailed before go out in waves so a bad list is caught early.
      const known = audience.filter((a) => a.first_sent_at), fresh = shuffle(audience.filter((a) => !a.first_sent_at));
      const stageOf = new Map(known.map((a) => [a.id, 1]));
      if (fresh.length > config.firstStage) {
        const second = Math.ceil((fresh.length - config.firstStage) * config.secondStagePct / 100);
        fresh.forEach((a, i) => stageOf.set(a.id, i < config.firstStage ? 1 : i < config.firstStage + second ? 2 : 3));
      } else fresh.forEach((a) => stageOf.set(a.id, 1));

      const li = db.prepare('INSERT INTO links (campaign_id, url) VALUES (?,?)');
      for (const u of extractUrls(markdownToHtml(camp.body_md))) li.run(campaignId, u);
      const mi = db.prepare('INSERT OR IGNORE INTO messages (campaign_id, contact_id, stage) VALUES (?,?,?)');
      for (const [cid, st] of stageOf) mi.run(campaignId, cid, st);
      db.prepare("UPDATE campaigns SET status='sending', stage=1, stage_started_at=?, started_at=datetime('now') WHERE id=?").run(now(), campaignId);
      const stages = [0, 0, 0];
      for (const st of stageOf.values()) stages[st - 1]++;
      return { queued: audience.length, stages };
    });
  }

  function pause(camp, reason) {
    if (db.prepare("UPDATE campaigns SET status='paused', status_reason=? WHERE id=? AND status='sending'").run(reason, camp.id).changes) event(camp, 'paused', reason);
  }

  function personalise(text, contact) {
    const name = plain(contact.name), first = name.split(' ')[0] || 'there';
    return String(text).replaceAll('{{first_name}}', () => first).replaceAll('{{name}}', () => name).replaceAll('{{email}}', () => contact.email);
  }

  async function sendOne(ws, camp, msg, contact, links) {
    const unsubscribeUrl = urls.unsub(ws.id, contact.id, msg.id);
    let html = markdownToHtml(personalise(camp.body_md, contact));
    for (const l of links) html = html.replaceAll(`href="${l.url.replace(/&/g, '&amp;')}"`, () => `href="${urls.click(msg.id, l.id)}"`);
    const full = renderEmail({ bodyHtml: html, preheader: camp.preheader, workspace: ws, unsubscribeUrl, openPixelUrl: urls.open(msg.id) });
    const text = renderText({ bodyText: markdownToText(personalise(camp.body_md, contact)), workspace: ws, unsubscribeUrl });
    const { raw } = buildMime({
      fromName: ws.from_name, fromEmail: ws.from_email, to: contact.email, replyTo: ws.reply_to, subject: personalise(camp.subject, contact),
      html: full, text, unsubscribeUrl, headers: { 'X-Campaign-ID': `${ws.id}-${camp.id}`, 'Feedback-ID': `${camp.id}:${ws.id}:campaign:mc` },
    });
    return provider.send({ raw, from: ws.from_email, to: contact.email, tags: { workspace: ws.id, campaign: camp.id, message: msg.id } });
  }

  // Counts for the rate brakes. Bounce and complaint rates are measured against sent mail.
  function rates(campaignId, since = '') {
    const count = (what) => db.prepare(`SELECT COUNT(*) n FROM messages WHERE campaign_id=? AND ${what} AND sent_at>=?`).get(campaignId, since).n;
    const sent = count("status='sent'"), bounced = count('bounced_at IS NOT NULL'), complained = count('complained_at IS NOT NULL');
    return { sent, bounced, complained, bouncePct: sent ? (100 * bounced) / sent : 0, complaintPct: sent ? (100 * complained) / sent : 0 };
  }

  function checkBrakes(ws, camp) {
    const L = config.limits, r = rates(camp.id);
    const says = (x) => `${x.bouncePct.toFixed(2)}% bounced and ${x.complaintPct.toFixed(2)}% marked as spam`;
    if ((r.bounced >= L.blockBounceMin && r.bouncePct >= L.blockBouncePct) || (r.complained >= L.blockComplaintMin && r.complaintPct >= L.blockComplaintPct)) {
      const reason = `Stopped automatically: ${says(r)}. An admin has to review this account.`;
      tx(db, () => {
        db.prepare("UPDATE workspaces SET status='blocked', blocked_reason=? WHERE id=?").run(reason, ws.id);
        db.prepare("UPDATE campaigns SET status='stopped', status_reason=? WHERE workspace_id=? AND status IN ('sending','paused')").run(reason, ws.id);
        db.prepare("UPDATE messages SET status='skipped' WHERE status='queued' AND campaign_id IN (SELECT id FROM campaigns WHERE workspace_id=?)").run(ws.id);
        event(camp, 'blocked', reason);
      });
      return true;
    }
    // Once someone has resumed a campaign, only mail sent after that can pause it again.
    const p = camp.resumed_at ? rates(camp.id, camp.resumed_at) : r;
    if ((p.bounced >= L.pauseBounceMin && p.bouncePct >= L.pauseBouncePct) || (p.complained >= L.pauseComplaintMin && p.complaintPct >= L.pauseComplaintPct)) {
      pause(camp, `Paused automatically: ${says(p)}. Clean the list before resuming.`);
      return true;
    }
    return false;
  }

  // ---------- the queue ----------

  // When the mail service itself is the problem, everything waits: 2 seconds at first, then longer, up to 5 minutes.
  let failures = 0, waitUntil = 0;
  function holdOff(e, camp) {
    if (now() < waitUntil) return; // several were on their way when it broke; that counts once
    const wait = Math.min(1000 * 2 ** ++failures, 5 * MIN);
    waitUntil = now() + wait;
    log[failures > 3 ? 'error' : 'warn']('The mail service is not taking mail', { err: e, tryingAgainIn: `${wait / 1000}s`, timesInARow: failures });
    if (failures > 3) db.prepare("UPDATE campaigns SET status_reason='Delayed by a problem with our mail service. Sending continues by itself.' WHERE id=? AND status='sending'").run(camp.id);
  }
  function working(camp) {
    if (failures > 3) db.prepare("UPDATE campaigns SET status_reason=NULL WHERE status='sending' AND status_reason LIKE 'Delayed by%'").run();
    failures = 0; refused.delete(camp.id);
  }
  const refused = new Map(); // campaign -> messages refused in a row

  // Sends one message. True when it went out.
  async function deliver(ws, camp, m, links) {
    const contact = db.prepare('SELECT * FROM contacts WHERE id=?').get(m.contact_id);
    // Someone may have opted out or bounced after the campaign was queued.
    if (contact.status !== 'subscribed' || isSuppressed(db, ws.id, contact.email)) { db.prepare("UPDATE messages SET status='skipped' WHERE id=? AND status='queued'").run(m.id); return false; }
    // Claims the message, unless the campaign was paused or stopped a moment ago.
    const claimed = db.prepare(`UPDATE messages SET status='sending', claimed_at=?, attempts=attempts+1 WHERE id=? AND status='queued'
      AND EXISTS (SELECT 1 FROM campaigns c WHERE c.id=messages.campaign_id AND c.status='sending')`).run(now(), m.id).changes;
    if (!claimed) return false;

    let res;
    try { res = await sendOne(ws, camp, m, contact, links); } catch (e) { notSent(camp, m, e); return false; }
    tx(db, () => {
      db.prepare("UPDATE messages SET status='sent', provider_id=?, sent_at=datetime('now'), claimed_at=NULL, retry_at=NULL, error=NULL WHERE id=?").run(res.id, m.id);
      db.prepare("UPDATE contacts SET first_sent_at=COALESCE(first_sent_at, datetime('now')), last_sent_at=datetime('now') WHERE id=?").run(contact.id);
    });
    working(camp);
    return true;
  }

  // See providers/index.js for what each kind of error means.
  function notSent(camp, m, e) {
    const requeue = (id, retryAt, tried) => db.prepare("UPDATE messages SET status='queued', claimed_at=NULL, retry_at=?, attempts=attempts-? WHERE id=? AND status!='sent'").run(retryAt, tried ? 0 : 1, id);
    if (e.kind === 'busy') { requeue(m.id, null, false); holdOff(e, camp); return; }
    if (e.kind === 'later' && m.attempts + 1 < MAX_TRIES) { requeue(m.id, now() + 5 * MIN * 3 ** m.attempts, true); return; }

    const why = e.kind === 'unsure' ? `The connection broke halfway, so this may or may not have arrived. Not sent again, to avoid sending it twice. (${e.message})` : e.message;
    db.prepare("UPDATE messages SET status='failed', claimed_at=NULL, error=? WHERE id=?").run(String(why).slice(0, 500), m.id);
    if (e.kind === 'unsure') { holdOff(e, camp); return; }
    log.warn('An email was refused', { campaign: camp.id, message: m.id, error: e.message });

    const row = [...(refused.get(camp.id) || []), m];
    refused.set(camp.id, row);
    if (row.length < REFUSED_IN_A_ROW) return;
    // Give these people another chance once the cause is fixed, but only once.
    for (const r of row) if (r.attempts === 0) requeue(r.id, null, true);
    refused.delete(camp.id);
    pause(camp, `Paused: the mail service refused ${row.length} emails in a row. Its last answer was: ${String(e.message).slice(0, 200)}`);
  }

  async function sendBatch(campaignId) {
    const camp = db.prepare("SELECT * FROM campaigns WHERE id=? AND status='sending'").get(campaignId);
    if (!camp) return 0; // paused or stopped a moment ago
    const ws = workspace(camp.workspace_id);
    if (checkBrakes(ws, camp)) return 0;

    const left = db.prepare(`SELECT COUNT(*) n, MIN(CASE WHEN stage>? THEN stage END) next FROM messages WHERE campaign_id=? AND status IN ('queued','sending')`).get(camp.stage, camp.id);
    if (!left.n) {
      db.prepare("UPDATE campaigns SET status='sent', status_reason=NULL, finished_at=datetime('now') WHERE id=?").run(camp.id);
      return 0;
    }
    // Checked again before every batch: while a campaign is on its way the plan can end, an admin can withdraw the
    // approval, and the From address can change to a domain that is not verified.
    const a = allowance(db, ws), problems = preflight(db, config, provider.name, ws, camp, { plan: a });
    if (a.used >= a.quota) problems.push('Your plan has no emails left. Buy a plan in Billing.');
    if (problems.length) { pause(camp, `Paused. ${problems[0]} Then press Resume.`); return 0; }

    const batch = db.prepare(`SELECT id, contact_id, attempts FROM messages WHERE campaign_id=? AND status='queued' AND stage<=? AND (retry_at IS NULL OR retry_at<=?)
      ORDER BY stage, attempts, id LIMIT ?`).all(camp.id, camp.stage, now(), Math.min(config.batchSize, a.quota - a.used));
    if (!batch.length) {
      if (left.next && now() - camp.stage_started_at >= config.stageWaitMs) db.prepare('UPDATE campaigns SET stage=?, stage_started_at=? WHERE id=?').run(left.next, now(), camp.id);
      return 0;
    }
    const links = db.prepare('SELECT id, url FROM links WHERE campaign_id=?').all(camp.id);
    let next = 0, sent = 0;
    const line = async () => { while (next < batch.length && !stopping && now() >= waitUntil) if (await deliver(ws, camp, batch[next++], links)) sent++; };
    // After a failure, one email at a time tests whether the mail service works again.
    const lines = await Promise.allSettled(Array.from({ length: failures ? 1 : Math.max(1, config.sendConcurrency || 1) }, line));
    const broken = lines.find((r) => r.status === 'rejected');
    if (broken) throw broken.reason;
    return sent;
  }

  // One pass over every campaign that is sending. Call on a timer.
  let running = null, stopping = false;
  function tick() {
    if (running) return Promise.resolve({ busy: true });
    if (stopping || now() < waitUntil) return Promise.resolve({ waiting: true });
    running = (async () => {
      let sent = 0;
      // Left behind by a crash or a forced restart.
      const lost = db.prepare("UPDATE messages SET status='failed', claimed_at=NULL, error='The app stopped while sending this, so it may or may not have arrived. Not sent again, to avoid sending it twice.' WHERE status='sending' AND claimed_at<?").run(now() - LOST_AFTER).changes;
      if (lost) log.warn('Some emails were cut off by a restart and will not be sent again', { emails: lost });
      for (const { id } of db.prepare("SELECT id FROM campaigns WHERE status='sending' ORDER BY id").all()) {
        if (stopping || now() < waitUntil) break;
        try { sent += await sendBatch(id); } catch (e) { log.error('A campaign could not be sent', { err: e, campaign: id }); }
      }
      return { sent };
    })().finally(() => { running = null; });
    return running;
  }
  // Finishes the emails that are on their way and starts no new ones.
  async function stop() { stopping = true; try { await running; } catch { /* logged where it was started */ } }

  return { start, tick, stop, rates, urls, sendOne };
}
