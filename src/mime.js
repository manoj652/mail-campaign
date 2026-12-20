import { randomBytes } from 'node:crypto';

const enc = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);
const addr = (name, email) => (name ? `${enc(String(name).replace(/["\r\n]/g, ''))} <${email}>` : email);
const b64lines = (s) => Buffer.from(s).toString('base64').replace(/.{76}/g, '$&\r\n');
const clean = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ');

// Builds a raw RFC 5322 message with HTML and text parts and the RFC 8058 one-click unsubscribe headers.
export function buildMime({ fromName, fromEmail, to, replyTo, subject, html, text, unsubscribeUrl, unsubscribeMailto, headers = {}, domain }) {
  const boundary = `b_${randomBytes(12).toString('hex')}`;
  const id = `<${randomBytes(16).toString('hex')}@${domain || fromEmail.split('@')[1]}>`;
  const lines = [
    `From: ${addr(fromName, fromEmail)}`,
    `To: ${to}`,
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${enc(clean(subject))}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${id}`,
    'MIME-Version: 1.0',
    ...(unsubscribeUrl ? [`List-Unsubscribe: <${unsubscribeUrl}>${unsubscribeMailto ? `, <mailto:${unsubscribeMailto}>` : ''}`, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click'] : []),
    ...Object.entries(headers).map(([k, v]) => `${k}: ${clean(v)}`),
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(text),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(html),
    `--${boundary}--`, '',
  ];
  return { raw: lines.join('\r\n'), messageId: id };
}
