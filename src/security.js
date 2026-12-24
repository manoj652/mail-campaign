import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const COST = { N: 16384, r: 8, p: 5 }; // OWASP's scrypt setting that needs 16 MB per check

// Compares without giving away, through timing, how much of a secret was right.
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Stored as "scrypt$N$r$p$salt$hash". The first version stored "scrypt$salt$hash" with p=1; those still work and are renewed at sign-in.
export async function hashPassword(pw) {
  const salt = randomBytes(16);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64url'), (await derive(pw, salt, 32, COST)).toString('base64url')].join('$');
}
export async function checkPassword(pw, stored) {
  const parts = String(stored).split('$');
  const [N, r, p, salt, hash] = parts.length === 6 ? parts.slice(1) : [16384, 8, 1, ...parts.slice(1)];
  if (parts[0] !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64url');
  return timingSafeEqual(await derive(pw, Buffer.from(salt, 'base64url'), want.length, { N: Number(N), r: Number(r), p: Number(p) }), want);
}
export const needsRehash = (stored) => !String(stored).startsWith(`scrypt$${COST.N}$${COST.r}$${COST.p}$`);

export const newToken = () => randomBytes(24).toString('base64url');
// Session and reset tokens are saved hashed, so a leaked database can't be used to sign in.
export const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');

// Signed tokens for links in emails: "<payload>.<sig>". Payload is base64url JSON; the kind is part of the signature.
const signature = (secret, kind, p) => createHmac('sha256', secret).update(`${kind}.${p}`).digest('base64url').slice(0, 22);
export function sign(secret, kind, data) {
  const p = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${p}.${signature(secret, kind, p)}`;
}
export function verify(secret, kind, token) {
  const [p, s] = String(token || '').split('.');
  if (!p || !s || !safeEqual(signature(secret, kind, p), s)) return null;
  try { return JSON.parse(Buffer.from(p, 'base64url').toString()); } catch { return null; }
}
export const hmacEqual = (secret, value, sig) => safeEqual(createHmac('sha256', secret).update(value).digest('hex'), sig);
