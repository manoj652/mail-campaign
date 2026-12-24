// HTTP helpers shared by the API and the public pages.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fail } from './errors.js';
import { esc } from './content.js';
import { renderPage } from './pages.js';

// Reads a request's body. The rest of one that is too large is read and thrown away: a browser that is cut off while it is
// still sending shows a network error instead of our answer. Far too large, and we do hang up.
export const readBody = (req, limit = 5_000_000) => new Promise((resolve, reject) => {
  let size = 0, chunks = [];
  const refuse = () => { chunks = null; reject(fail(413, `That is too large (${limit >= 1e6 ? `${limit / 1e6} MB` : `${limit / 1000} KB`} at most).`)); };
  if (Number(req.headers['content-length']) > limit) refuse();
  req.on('data', (c) => {
    size += c.length;
    if (chunks && size > limit) refuse();
    if (chunks) chunks.push(c); else if (size > limit * 5) req.destroy();
  });
  req.on('end', () => { if (chunks) resolve(Buffer.concat(chunks).toString('utf8')); });
  req.on('error', () => reject(fail(400, 'The request was cut off.')));
});
export async function json(req, limit) {
  const text = await readBody(req, limit);
  let b; try { b = text ? JSON.parse(text) : {}; } catch { throw fail(400, 'Bad JSON.'); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw fail(400, 'Bad JSON.');
  return b;
}
export const form = async (req) => Object.fromEntries(new URLSearchParams(await readBody(req, 20_000)));
export const cookie = (req, name) => (req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).find(([k]) => k === name)?.[1];

// Requests that change something have to come from our own pages, not from another website open in the same browser.
export function refuseOtherSites(req, baseUrl) {
  const from = req.headers.origin;
  if (from && from !== new URL(baseUrl).origin) throw fail(403, 'Cross-site request refused.');
}

export function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
// Our own small pages load nothing from anywhere. Only the sign-up form may be shown inside another website.
export function sendPage(res, status, title, inner, { framed = false, forms = "'self'" } = {}) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${forms}; base-uri 'none'${framed ? '' : "; frame-ancestors 'none'"}` });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:460px;margin:12vh auto;padding:0 20px;color:#0f1f1b;line-height:1.5}
input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #8a9a95;width:100%;box-sizing:border-box;margin:6px 0}
button{background:#00463c;color:#fff;border:0;border-radius:999px;font-weight:600;cursor:pointer}.muted{color:#4d615b;font-size:14px}</style></head><body>${inner}</body></html>`);
}

// Headers for every answer.
export function baseHeaders(res, https) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Other sites learn nothing from this. "no-referrer" would also hide the Origin of our own forms from refuseOtherSites.
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (https) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const PAGES = { '/': 'index.html', '/app': 'app.html', '/terms': 'terms.html', '/privacy': 'privacy.html', '/acceptable-use': 'acceptable-use.html', '/about': 'about.html', '/contact': 'contact.html', '/pricing': 'pricing.html', '/refunds': 'refunds.html' };

// The website and the app's own files.
export async function serveFile(req, res, pathname, dir, config) {
  const file = Object.hasOwn(PAGES, pathname) ? PAGES[pathname] : pathname.slice(1), type = TYPES[extname(file)];
  let body = type && /^[\w-][\w.-]*$/.test(file) ? await readFile(join(dir, file)).catch(() => null) : null;
  if (!body) throw fail(404, 'Not found.');
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.setHeader('Allow', 'GET, HEAD'); throw fail(405, 'Method not allowed.'); }
  if (extname(file) === '.html') body = Buffer.from(renderPage(body.toString('utf8'), config));
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 24)}"`;
  // The app page loads Razorpay Checkout when it is set up; nothing else loads outside scripts.
  const rz = file === 'app.html' && config.razorpay.keyId;
  const csp = `default-src 'self'; script-src 'self'${rz ? ' https://checkout.razorpay.com' : ''}; img-src 'self' data:${rz ? ' https://*.razorpay.com' : ''}; frame-src 'self' data:${rz ? ' https://api.razorpay.com https://checkout.razorpay.com' : ''}; connect-src 'self'${rz ? ' https://*.razorpay.com' : ''}; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', extname(file) === '.woff2' ? 'public, max-age=31536000' : 'no-cache');
  if (req.headers['if-none-match'] === etag) { res.writeHead(304); res.end(); return; }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Content-Security-Policy': csp });
  res.end(body);
}
