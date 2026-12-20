import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export function hashPassword(pw) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64url')}$${scryptSync(pw, salt, 32).toString('base64url')}`;
}
export function checkPassword(pw, stored) {
  const [, salt, hash] = String(stored).split('$');
  if (!salt || !hash) return false;
  const a = scryptSync(pw, Buffer.from(salt, 'base64url'), 32), b = Buffer.from(hash, 'base64url');
  return a.length === b.length && timingSafeEqual(a, b);
}
export const newToken = () => randomBytes(24).toString('base64url');

// Signed tokens for links in emails: "<kind>.<payload>.<sig>". Payload is base64url JSON.
export function sign(secret, kind, data) {
  const p = Buffer.from(JSON.stringify(data)).toString('base64url');
  const s = createHmac('sha256', secret).update(`${kind}.${p}`).digest('base64url').slice(0, 22);
  return `${p}.${s}`;
}
export function verify(secret, kind, token) {
  const [p, s] = String(token || '').split('.');
  if (!p || !s) return null;
  const want = createHmac('sha256', secret).update(`${kind}.${p}`).digest('base64url').slice(0, 22);
  if (want.length !== s.length || !timingSafeEqual(Buffer.from(want), Buffer.from(s))) return null;
  try { return JSON.parse(Buffer.from(p, 'base64url').toString()); } catch { return null; }
}
export function hmacEqual(secret, value, sig) {
  const want = createHmac('sha256', secret).update(value).digest('hex');
  return typeof sig === 'string' && sig.length === want.length && timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}
