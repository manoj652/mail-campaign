// Checks the DNS records inbox providers require of bulk senders (SPF, DKIM and DMARC), and that the domain is the sender's.
import { promises as dns } from 'node:dns';
import { createHmac } from 'node:crypto';
import { fail } from './errors.js';

// [] when the record doesn't exist. Any other failure means we don't know, which must not look like "missing".
const lookup = async (ask) => {
  try { return await ask(); } catch (e) {
    if (e.code === 'ENOTFOUND' || e.code === 'ENODATA') return [];
    throw fail(502, 'The domain\'s DNS did not answer. Try again in a few minutes.', { cause: e });
  }
};

// The TXT record that proves a sender controls a domain. Public records alone don't: everyone can see that a domain
// has SPF and DKIM set up, so without this one sender could send in another's name.
export const ownershipRecord = (secret, workspaceId, domain) => ({
  name: `_sender-verify.${domain}`,
  value: `sender-verify=${createHmac('sha256', secret).update(`domain.${workspaceId}.${domain}`).digest('hex').slice(0, 32)}`,
});

// `owner` is the ownershipRecord() of the sender who claims the domain. Without it the answer is never "ok".
export async function checkDomain(domain, { dkimSelectors = [], owner, resolver = new dns.Resolver({ timeout: 4000, tries: 2 }) } = {}) {
  const d = String(domain || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return { ok: false, error: 'Enter a domain like example.com' };
  const txt = async (name) => (await lookup(() => resolver.resolveTxt(name))).map((r) => r.join(''));
  const cname = (name) => lookup(() => resolver.resolveCname(name));

  const [spfRecs, dmarcRecs, ownerRecs, dkim] = await Promise.all([
    txt(d).then((all) => all.filter((t) => /^v=spf1(\s|$)/i.test(t))),
    txt(`_dmarc.${d}`).then((all) => all.filter((t) => /^v=dmarc1/i.test(t))),
    owner ? txt(owner.name) : [],
    Promise.all(dkimSelectors.map(async (s) => {
      const host = `${s}._domainkey.${d}`, c = await cname(host);
      const t = c.length ? [] : (await txt(host)).filter((x) => /v=dkim1|p=/i.test(x));
      return { selector: s, found: c.length > 0 || t.length > 0, via: c.length ? 'CNAME' : t.length ? 'TXT' : null };
    })),
  ]);
  const result = {
    domain: d,
    owner: { found: Boolean(owner) && ownerRecs.some((t) => t.trim() === owner.value), ...owner },
    spf: { found: spfRecs.length === 1, records: spfRecs, note: spfRecs.length > 1 ? 'More than one SPF record: keep exactly one.' : undefined },
    dmarc: { found: dmarcRecs.length > 0, records: dmarcRecs },
    dkim: { found: dkim.length > 0 && dkim.every((x) => x.found), selectors: dkim, note: dkimSelectors.length ? undefined : 'Give your provider\'s DKIM selectors (SES gives three).' },
  };
  result.ok = result.spf.found && result.dmarc.found && result.dkim.found && result.owner.found;
  return result;
}
