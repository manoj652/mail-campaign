// Bounce and complaint feedback from SES (through SNS) and from any other provider via a signed JSON hook.
import { createVerify } from 'node:crypto';
import { recordFeedback } from './contacts.js';
import { hmacEqual } from './security.js';
import { log } from './log.js';

const certCache = new Map();
const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/;
const onSns = (link) => { try { const u = new URL(link); return u.protocol === 'https:' && SNS_HOST.test(u.hostname) ? u : null; } catch { return null; } };

function snsStringToSign(m) {
  const keys = m.Type === 'Notification'
    ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
    : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  return keys.filter((k) => m[k] !== undefined).map((k) => `${k}\n${m[k]}\n`).join('');
}

export async function verifySns(m, fetchImpl = fetch) {
  const u = onSns(m.SigningCertURL);
  if (!u || !u.pathname.endsWith('.pem')) return false;
  let pem = certCache.get(u.href);
  if (!pem) { const r = await fetchImpl(u.href, { signal: AbortSignal.timeout(10_000) }); if (!r.ok) return false; pem = await r.text(); certCache.set(u.href, pem); }
  const v = createVerify(m.SignatureVersion === '2' ? 'RSA-SHA256' : 'RSA-SHA1');
  v.update(snsStringToSign(m));
  try { return v.verify(pem, m.Signature, 'base64'); } catch { return false; }
}

// Applies one SES event (bounce or complaint) to our records.
export function applySesEvent(db, ev) {
  const type = ev.eventType || ev.notificationType;
  const pid = ev.mail?.messageId;
  const msg = pid ? db.prepare('SELECT m.id, c.workspace_id FROM messages m JOIN campaigns c ON c.id=m.campaign_id WHERE m.provider_id=?').get(pid) : null;
  if (!msg) return { ignored: 'unknown message' };
  if (type === 'Bounce') {
    if (ev.bounce?.bounceType !== 'Permanent') return { ignored: 'soft bounce' };
    for (const r of ev.bounce.bouncedRecipients || []) recordFeedback(db, { workspaceId: msg.workspace_id, email: r.emailAddress, messageId: msg.id, type: 'bounce', detail: r.diagnosticCode || '' });
    return { applied: 'bounce' };
  }
  if (type === 'Complaint') {
    for (const r of ev.complaint?.complainedRecipients || []) recordFeedback(db, { workspaceId: msg.workspace_id, email: r.emailAddress, messageId: msg.id, type: 'complaint', detail: ev.complaint.complaintFeedbackType || '' });
    return { applied: 'complaint' };
  }
  return { ignored: type };
}

// `topics` lists our own SNS topics. Anyone with an AWS account can send correctly signed messages from theirs.
export async function handleSes(db, rawBody, { topics = [], fetchImpl = fetch, verify = verifySns } = {}) {
  let m;
  try { m = JSON.parse(rawBody); } catch { return { status: 400, body: { error: 'bad json' } }; }
  if (!m || typeof m !== 'object') return { status: 400, body: { error: 'bad json' } };
  if (!(await verify(m, fetchImpl))) return { status: 403, body: { error: 'bad signature' } };
  if (!topics.includes(m.TopicArn)) {
    log.warn('SNS message refused: its topic is not listed in SNS_TOPIC_ARN', { topic: String(m.TopicArn).slice(0, 200) });
    return { status: 403, body: { error: 'unknown topic' } };
  }
  if (m.Type === 'SubscriptionConfirmation') {
    // Confirm the subscription only after the signature checks out, and only on AWS's own host.
    const u = onSns(m.SubscribeURL);
    const r = u && await fetchImpl(u.href, { signal: AbortSignal.timeout(10_000) });
    log[r?.ok ? 'info' : 'error'](r?.ok ? 'SNS topic confirmed: bounces and complaints will arrive' : 'The SNS topic could not be confirmed', { topic: m.TopicArn });
    return { status: r?.ok ? 200 : 502, body: { confirmed: Boolean(r?.ok) } };
  }
  if (m.Type !== 'Notification') return { status: 200, body: { ignored: m.Type } };
  let ev; try { ev = JSON.parse(m.Message); } catch { return { status: 200, body: { ignored: 'not json' } }; }
  return { status: 200, body: applySesEvent(db, ev) };
}

// Generic hook for other providers: header X-Signature = hex HMAC-SHA256 of the body with WEBHOOK_SECRET.
// provider_id is the Message-ID of the email (or the id the provider gave back), with or without the angle brackets.
export function handleGeneric(db, rawBody, signature, secret) {
  if (!secret) return { status: 404, body: { error: 'not configured' } };
  if (!hmacEqual(secret, rawBody, signature)) return { status: 403, body: { error: 'bad signature' } };
  let ev; try { ev = JSON.parse(rawBody); } catch { return { status: 400, body: { error: 'bad json' } }; }
  if (!['bounce', 'complaint'].includes(ev?.type) || !ev.provider_id) return { status: 400, body: { error: 'need type and provider_id' } };
  const id = String(ev.provider_id).trim();
  const msg = db.prepare('SELECT m.id, c.workspace_id, ct.email FROM messages m JOIN campaigns c ON c.id=m.campaign_id JOIN contacts ct ON ct.id=m.contact_id WHERE m.provider_id IN (?,?)').get(id, `<${id}>`);
  if (!msg) return { status: 200, body: { ignored: 'unknown message' } };
  recordFeedback(db, { workspaceId: msg.workspace_id, email: msg.email, messageId: msg.id, type: ev.type, detail: ev.detail || '' });
  return { status: 200, body: { applied: ev.type } };
}
