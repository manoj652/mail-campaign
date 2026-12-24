import { randomBytes } from 'node:crypto';

const clean = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ');

// Header text outside plain ASCII goes into "encoded words" of at most 75 characters (RFC 2047), split between characters.
function encodeWords(s) {
  const words = [];
  let part = '';
  for (const c of s) {
    if (Buffer.byteLength(part + c) > 45) { words.push(part); part = ''; }
    part += c;
  }
  return [...words, part].map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join('\r\n ');
}
const text = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : encodeWords(s));
// A name such as "Asha, Inc." has to be quoted, or the comma makes it two addresses.
const phrase = (s) => (!/^[\x20-\x7e]*$/.test(s) ? encodeWords(s) : /^[\w!#$%&'*+/=?^`{|}~ -]*$/.test(s) ? s : `"${s.replace(/["\\]/g, '\\$&')}"`);
const addr = (name, email) => (name ? `${phrase(clean(name).trim())} <${clean(email)}>` : clean(email));
const b64lines = (s) => Buffer.from(s).toString('base64').replace(/.{76}/g, '$&\r\n');

// Builds a raw RFC 5322 message with HTML and text parts and the RFC 8058 one-click unsubscribe headers.
export function buildMime({ fromName, fromEmail, to, replyTo, subject, html, text: plainText, unsubscribeUrl, unsubscribeMailto, headers = {}, domain }) {
  const boundary = `b_${randomBytes(12).toString('hex')}`;
  const id = `<${randomBytes(16).toString('hex')}@${domain || fromEmail.split('@')[1]}>`;
  const lines = [
    `From: ${addr(fromName, fromEmail)}`,
    `To: ${clean(to)}`,
    ...(replyTo ? [`Reply-To: ${clean(replyTo)}`] : []),
    `Subject: ${text(clean(subject))}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${id}`,
    'MIME-Version: 1.0',
    ...(unsubscribeUrl ? [`List-Unsubscribe: <${unsubscribeUrl}>${unsubscribeMailto ? `, <mailto:${unsubscribeMailto}>` : ''}`, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click'] : []),
    ...Object.entries(headers).map(([k, v]) => `${k}: ${clean(v)}`),
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(plainText),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(html),
    `--${boundary}--`, '',
  ];
  return { raw: lines.join('\r\n'), messageId: id };
}
