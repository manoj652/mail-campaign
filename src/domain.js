// Checks the DNS records inbox providers require of bulk senders: SPF, DKIM and DMARC.
import { promises as dns } from 'node:dns';

const txt = async (name, resolver) => { try { return (await resolver.resolveTxt(name)).map((r) => r.join('')); } catch { return []; } };
const cname = async (name, resolver) => { try { return await resolver.resolveCname(name); } catch { return []; } };

export async function checkDomain(domain, { dkimSelectors = [], resolver = dns } = {}) {
  const d = String(domain || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return { ok: false, error: 'Enter a domain like example.com' };
  const spfRecs = (await txt(d, resolver)).filter((t) => t.toLowerCase().startsWith('v=spf1'));
  const dmarcRecs = (await txt(`_dmarc.${d}`, resolver)).filter((t) => t.toLowerCase().startsWith('v=dmarc1'));
  const dkim = [];
  for (const s of dkimSelectors) {
    const host = `${s}._domainkey.${d}`;
    const c = await cname(host, resolver);
    const t = c.length ? [] : (await txt(host, resolver)).filter((x) => /v=dkim1|p=/i.test(x));
    dkim.push({ selector: s, found: c.length > 0 || t.length > 0, via: c.length ? 'CNAME' : t.length ? 'TXT' : null });
  }
  const result = {
    domain: d,
    spf: { found: spfRecs.length === 1, records: spfRecs, note: spfRecs.length > 1 ? 'More than one SPF record: keep exactly one.' : undefined },
    dmarc: { found: dmarcRecs.length > 0, records: dmarcRecs },
    dkim: { found: dkim.length > 0 && dkim.every((x) => x.found), selectors: dkim, note: dkimSelectors.length ? undefined : 'Give your provider\'s DKIM selectors (SES gives three).' },
  };
  result.ok = result.spf.found && result.dmarc.found && result.dkim.found;
  return result;
}
