// Limits on how often something may be tried, kept in memory. Right for one server process; counts reset on restart.
import { fail } from './errors.js';

export function createLimiter(now = Date.now) {
  const hits = new Map(); // key -> { times, until }
  return {
    // Counts one use of `key` and refuses it once `max` uses fall within the last `ms`.
    check(key, max, ms, message = 'Too many attempts. Try again later.') {
      const t = now(), times = (hits.get(key)?.times || []).filter((x) => t - x < ms);
      if (times.length >= max) throw fail(429, message, { retryAfter: Math.ceil((times[0] + ms - t) / 1000) });
      times.push(t);
      hits.set(key, { times, until: t + ms });
    },
    clear: (key) => hits.delete(key),
    prune() { const t = now(); for (const [k, v] of hits) if (v.until <= t) hits.delete(k); },
    get size() { return hits.size; },
  };
}

// The address a request came from. X-Forwarded-For can be written by anyone, so it only counts when TRUST_PROXY says
// how many of our own proxies add to it: with one proxy, the last entry is the real one.
export function clientIp(req, trustedProxies = 0) {
  const direct = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!trustedProxies) return direct;
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return (chain.at(-trustedProxies) || chain[0] || direct).replace(/^::ffff:/, '');
}

// One home or office usually holds a whole /64 of IPv6 addresses, so those count as one visitor.
export const ipKey = (ip) => (ip.includes(':') ? `${ip.split(':').slice(0, 4).join(':')}::/64` : ip);
