// Address checks used at import and signup. They stop typos, throwaway inboxes and role
// accounts before they turn into bounces or complaints.

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

// A short starter list. Replace with a maintained list (for example the
// disposable-email-domains project on GitHub) before launch.
const DISPOSABLE = new Set(['mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com', 'temp-mail.org',
  'yopmail.com', 'trashmail.com', 'getnada.com', 'sharklasers.com', 'dispostable.com', 'throwawaymail.com', 'maildrop.cc']);
const ROLE = new Set(['abuse', 'postmaster', 'noreply', 'no-reply', 'donotreply', 'mailer-daemon', 'hostmaster', 'webmaster', 'root', 'spam']);
const TYPOS = {
  'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.con': 'gmail.com', 'gmaill.com': 'gmail.com',
  'yaho.com': 'yahoo.com', 'yahoo.co': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'hotmial.com': 'hotmail.com', 'hotmail.co': 'hotmail.com',
  'outlok.com': 'outlook.com', 'rediffmail.co': 'rediffmail.com', 'yahoo.co.i': 'yahoo.co.in',
};

export function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

// Returns { ok, email, reason?, suggestion? }
export function checkEmail(raw) {
  const email = normalizeEmail(raw);
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return { ok: false, email, reason: 'invalid' };
  const [local, domain] = email.split('@');
  if (TYPOS[domain]) return { ok: false, email, reason: 'typo', suggestion: `${local}@${TYPOS[domain]}` };
  if (DISPOSABLE.has(domain)) return { ok: false, email, reason: 'disposable' };
  if (ROLE.has(local)) return { ok: false, email, reason: 'role' };
  return { ok: true, email };
}

// Minimal CSV parser with quotes. Returns array of objects keyed by lowercased header.
// The first line shows which separator the file uses, so a semicolon inside a comma-separated file stays text.
export function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  const s = String(text).replace(/^\uFEFF/, ''), first = s.slice(0, 5000).split(/[\r\n]/)[0];
  const sep = [',', ';', '\t'].map((c) => [first.split(c).length, c]).sort((a, b) => b[0] - a[0])[0][1];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  const clean = rows.filter((r) => r.some((x) => x.trim() !== ''));
  if (!clean.length) return [];
  const head = clean[0].map((h) => h.trim().toLowerCase());
  return clean.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}
