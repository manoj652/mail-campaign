// Turns a campaign's Markdown into email HTML and plain text, adds the legally required
// footer, and rewrites links for click tracking.

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Text from outside (a contact's or a business's name) without the characters that would turn into Markdown.
export const plain = (s) => String(s ?? '').replace(/[[\]()<>*#\\\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
const safeUrl = (u) => /^(https?:|mailto:)/i.test(u) ? u : '#';

function inline(s) {
  return esc(s)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => `<a href="${esc(safeUrl(u.replace(/&amp;/g, '&')))}">${t}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
}

// A small, safe Markdown subset: headings, paragraphs, lists, bold, italic, links, buttons.
export function markdownToHtml(md) {
  const out = []; let list = null; let para = [];
  const flushPara = () => { if (para.length) { out.push(`<p style="margin:0 0 16px;line-height:1.6">${inline(para.join(' '))}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<${list.t} style="margin:0 0 16px;padding-left:22px;line-height:1.6">${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.t}>`); list = null; } };
  for (const raw of String(md || '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    let m;
    if (!line.trim()) { flushPara(); flushList(); continue; }
    if ((m = line.match(/^(#{1,3})\s+(.*)$/))) { flushPara(); flushList(); const n = m[1].length; out.push(`<h${n} style="margin:0 0 12px;line-height:1.3">${inline(m[2])}</h${n}>`); continue; }
    if ((m = line.match(/^\[button:\s*([^\]]+)\]\(([^)\s]+)\)$/i))) { flushPara(); flushList(); out.push(`<p style="margin:0 0 16px"><a href="${esc(safeUrl(m[2]))}" style="display:inline-block;background:#1f2937;color:#ffffff;padding:12px 20px;border-radius:6px;text-decoration:none">${esc(m[1])}</a></p>`); continue; }
    if ((m = line.match(/^\s*[-*]\s+(.*)$/))) { flushPara(); if (list?.t !== 'ul') { flushList(); list = { t: 'ul', items: [] }; } list.items.push(m[1]); continue; }
    if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { flushPara(); if (list?.t !== 'ol') { flushList(); list = { t: 'ol', items: [] }; } list.items.push(m[1]); continue; }
    flushList(); para.push(line.trim());
  }
  flushPara(); flushList();
  return out.join('\n');
}

export function markdownToText(md) {
  return String(md || '')
    .replace(/^\[button:\s*([^\]]+)\]\(([^)\s]+)\)$/gim, '$1: $2')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1 ($2)')
    .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/^#{1,3}\s+/gm, '').trim();
}

export function extractUrls(html) {
  return [...new Set([...html.matchAll(/href="(https?:[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&')))];
}

// A simple layout that works in every mail app. `foot` is HTML.
function layout({ bodyHtml, preheader, foot, openPixelUrl }) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;background:#f5f5f4;font-family:-apple-system,Segoe UI,Roboto,Noto Sans,Arial,sans-serif;color:#1c1917">
<div style="display:none;max-height:0;overflow:hidden">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:8px"><tr><td style="padding:32px 28px;font-size:16px">
${bodyHtml}
</td></tr></table>
<p style="max-width:600px;font-size:12px;color:#6b7280;line-height:1.5;margin:16px auto 0">${foot}</p>
</td></tr></table>${openPixelUrl ? `<img src="${esc(openPixelUrl)}" width="1" height="1" alt="" style="display:block">` : ''}
</body></html>`;
}

// A campaign: carries the footer every marketing email must have.
export const renderEmail = ({ bodyHtml, preheader, workspace, unsubscribeUrl, openPixelUrl }) => layout({ bodyHtml, preheader, openPixelUrl,
  foot: `You are receiving this because you signed up for ${esc(workspace.from_name || workspace.name)}.<br>${esc(workspace.postal_address)}<br><a href="${esc(unsubscribeUrl)}" style="color:#6b7280">Unsubscribe</a>` });

// A message about someone's account with us. Not marketing, so there is nothing to unsubscribe from.
export const renderNotice = ({ bodyHtml, preheader, appName, address }) => layout({ bodyHtml, preheader,
  foot: `You are receiving this because this address is used for a ${esc(appName)} account.${address ? `<br>${esc(address)}` : ''}` });

export function renderText({ bodyText, workspace, unsubscribeUrl }) {
  return `${bodyText}\n\n--\nYou are receiving this because you signed up for ${workspace.from_name || workspace.name}.\n${workspace.postal_address}\nUnsubscribe: ${unsubscribeUrl}\n`;
}

// Rules a campaign must pass before it can be sent. Returns a list of problems.
const SPAMMY = ['100% free', 'act now', 'guaranteed', 'risk-free', 'no credit check', 'winner', 'you have been selected', 'click here', 'cash bonus', 'double your', 'earn money fast', 'miracle', 'crypto giveaway'];
export function lintCampaign({ subject, body_md }) {
  const issues = [];
  const s = String(subject || '');
  if (!s.trim()) issues.push({ level: 'error', text: 'Add a subject line.' });
  if (s.length > 120) issues.push({ level: 'warn', text: 'The subject is long; many inboxes cut it after about 60 characters.' });
  if (/^\s*(re|fwd?|fw)\s*:/i.test(s)) issues.push({ level: 'error', text: 'The subject pretends to be a reply or forward. CAN-SPAM forbids misleading subjects.' });
  const letters = s.replace(/[^A-Za-z]/g, '');
  if (letters.length >= 8 && letters === letters.toUpperCase()) issues.push({ level: 'warn', text: 'The subject is all capitals, which spam filters penalise.' });
  if ((s.match(/!/g) || []).length > 1) issues.push({ level: 'warn', text: 'More than one exclamation mark in the subject.' });
  const all = `${s} ${body_md}`.toLowerCase();
  const hits = SPAMMY.filter((w) => all.includes(w));
  if (hits.length) issues.push({ level: 'warn', text: `Phrases spam filters dislike: ${hits.join(', ')}.` });
  if (!String(body_md || '').trim()) issues.push({ level: 'error', text: 'The email body is empty.' });
  if (/bit\.ly|tinyurl|goo\.gl|t\.co\//i.test(body_md)) issues.push({ level: 'error', text: 'Link shorteners are often blocked. Use the full link.' });
  return issues;
}
