// Emails about an account: confirming an address, password resets, review results, alerts for admins.
// They are not marketing, so they carry no unsubscribe link.
import { markdownToHtml, markdownToText, renderNotice } from './content.js';
import { buildMime } from './mime.js';
import { log } from './log.js';

export function createNotices({ db, config, provider }) {
  // Never throws, because a notice that can't be sent must not undo what it is about.
  async function send(to, subject, text) {
    if (!to) return;
    const from = config.noticeFrom || `notices@${new URL(config.baseUrl).hostname}`;
    const html = renderNotice({ bodyHtml: markdownToHtml(text), preheader: subject, appName: config.appName, address: config.site?.address });
    const { raw } = buildMime({ fromName: config.appName, fromEmail: from, to, replyTo: config.site?.supportEmail, subject, html, text: markdownToText(text), headers: { 'Auto-Submitted': 'auto-generated' } });
    for (let attempt = 1; ; attempt++) {
      try { await provider.send({ raw, from, to, tags: { kind: 'notice' } }); return; } catch (e) {
        if (attempt >= 3 || e.kind !== 'busy') { log.error('An account email was not sent', { err: e, subject }); return; }
        await new Promise((r) => setTimeout(r, attempt * 2000).unref());
      }
    }
  }
  return {
    send,
    admins: (subject, text) => Promise.all(config.adminEmails.map((a) => send(a, subject, text))),
    owner: (workspaceId, subject, text) => send(db.prepare('SELECT email FROM users WHERE workspace_id=? ORDER BY id LIMIT 1').get(workspaceId)?.email, subject, text),
    // How the reader can answer. "Reply to this email" is only true when replies go somewhere.
    contact: () => (config.site?.supportEmail ? 'Reply to this email' : `Write to us at ${config.baseUrl}/contact`),
  };
}
