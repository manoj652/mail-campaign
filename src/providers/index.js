// Pluggable sending. Every provider takes a raw MIME message and returns { id }, the id that bounce reports will carry.
// Real sending needs SENDING_ENABLED=true; otherwise mail goes to the local outbox folder.
//
// An error says what became of the message, in `kind`:
//   busy     nothing can be sent right now (too fast, an outage, a wrong key): safe to try again later
//   later    this one address can't take mail right now: safe to try again later
//   refused  this message will never be accepted
//   unsure   the connection broke halfway, so it may have been sent: trying again could send it twice
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { signRequest } from '../sigv4.js';

const failed = (kind, message, extra) => Object.assign(new Error(message), { kind, ...extra });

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

function smtpKind(e) {
  const aboutThisMail = !e.code || ['EENVELOPE', 'EMESSAGE', 'ESTREAM'].includes(e.code);
  // The server answered. 421 means it is closing down and 454 that we send too fast; neither is about this email.
  if (e.responseCode) return !aboutThisMail || [421, 454].includes(e.responseCode) ? 'busy' : e.responseCode < 500 ? 'later' : 'refused';
  if (aboutThisMail) return 'refused';
  const neverGotIn = e.syscall === 'connect' || ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT'].includes(e.timeoutType) || !e.command; // no command: gave up before sending
  return !neverGotIn && ['ECONNECTION', 'ESOCKET', 'ETIMEDOUT', 'EPROTOCOL'].includes(e.code) ? 'unsure' : 'busy';
}

export async function smtpProvider(cfg) {
  const { default: nodemailer } = await import('nodemailer');
  const t = nodemailer.createTransport({
    host: cfg.host, port: cfg.port, secure: cfg.secure, auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    pool: true, maxConnections: 5, maxRequeues: 1, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000,
  });
  return {
    name: 'smtp',
    async send({ raw, from, to }) {
      try {
        await t.sendMail({ envelope: { from, to }, raw });
      } catch (e) { throw failed(smtpKind(e), e.message, { code: e.code, status: e.responseCode, cause: e }); }
      // Bounce reports quote the Message-ID that is in the email. Nodemailer would return one it made up itself.
      return { id: /^Message-ID: *(<[^>\r\n]+>)/im.exec(raw.slice(0, 20_000))?.[1] ?? null };
    },
    close: () => t.close(),
  };
}

// Errors about our whole AWS account or key, not about one email.
const SES_ACCOUNT = /^(AccountSuspended|SendingPaused|LimitExceeded|TooManyRequests)/;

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
      let res, text;
      try {
        res = await fetchImpl(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(20_000) });
        text = await res.text();
      } catch (e) {
        const code = e.cause?.code || e.name, neverGotIn = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(code);
        throw failed(neverGotIn ? 'busy' : 'unsure', `SES did not answer (${code})`, { cause: e });
      }
      if (!res.ok) {
        const type = (res.headers.get('x-amzn-errortype') || '').split(':')[0];
        const ours = res.status >= 500 || [401, 403, 404, 429].includes(res.status) || SES_ACCOUNT.test(type);
        throw failed(ours ? 'busy' : 'refused', `SES ${res.status}${type ? ` ${type}` : ''}: ${text.slice(0, 300)}`, { status: res.status, code: type || undefined });
      }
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
