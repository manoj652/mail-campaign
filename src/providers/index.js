// Pluggable sending. Every provider takes a raw MIME message and returns { id }.
// Real sending needs SENDING_ENABLED=true; otherwise mail goes to the local outbox folder.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { signRequest } from '../sigv4.js';

export function outboxProvider(dir) {
  mkdirSync(dir, { recursive: true });
  return {
    name: 'outbox',
    async send({ raw, to }) {
      const id = `outbox-${Date.now()}-${randomBytes(4).toString('hex')}`;
      writeFileSync(join(dir, `${id}.eml`), raw);
      return { id, to };
    },
  };
}

export async function smtpProvider(cfg) {
  const { default: nodemailer } = await import('nodemailer');
  const t = nodemailer.createTransport({ host: cfg.host, port: cfg.port, secure: cfg.secure, auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined, pool: true, maxConnections: 3 });
  return {
    name: 'smtp',
    async send({ raw, from, to }) {
      const info = await t.sendMail({ envelope: { from, to }, raw });
      return { id: info.messageId };
    },
    close: () => t.close(),
  };
}

// Amazon SES v2 SendEmail with a raw message, signed with SigV4. No AWS SDK needed.
export function sesProvider(cfg, fetchImpl = fetch) {
  return {
    name: 'ses',
    async send({ raw, from, to, tags = {} }) {
      const url = `https://email.${cfg.region}.amazonaws.com/v2/email/outbound-emails`;
      const body = JSON.stringify({
        FromEmailAddress: from,
        Destination: { ToAddresses: [to] },
        Content: { Raw: { Data: Buffer.from(raw).toString('base64') } },
        ...(cfg.configurationSet ? { ConfigurationSetName: cfg.configurationSet } : {}),
        EmailTags: Object.entries(tags).map(([Name, Value]) => ({ Name, Value: String(Value) })),
      });
      const headers = signRequest({ method: 'POST', url, headers: { 'content-type': 'application/json' }, body, region: cfg.region, service: 'ses', accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, sessionToken: cfg.sessionToken });
      const res = await fetchImpl(url, { method: 'POST', headers, body });
      const text = await res.text();
      if (!res.ok) { const e = new Error(`SES ${res.status}: ${text.slice(0, 300)}`); e.status = res.status; throw e; }
      return { id: JSON.parse(text).MessageId };
    },
  };
}

export async function makeProvider(config) {
  if (!config.sendingEnabled || config.provider === 'outbox') return outboxProvider(config.outboxDir);
  if (config.provider === 'smtp') return smtpProvider(config.smtp);
  if (config.provider === 'ses') return sesProvider(config.ses);
  throw new Error(`Unknown EMAIL_PROVIDER ${config.provider}`);
}
