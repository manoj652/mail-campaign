// Sends one real message through nodemailer to a small SMTP server on this machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { smtpProvider } from '../src/providers/index.js';
import { buildMime } from '../src/mime.js';

test('SMTP delivers the message unchanged, to the given envelope', async () => {
  const got = { commands: [], data: '' };
  const server = net.createServer((s) => {
    let inData = false, buf = '';
    s.write('220 test ESMTP\r\n');
    s.on('error', () => {});
    s.on('data', (d) => {
      buf += d.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          got.data = buf.slice(0, end + 2).replace(/^\.\./gm, '.');
          buf = buf.slice(end + 5); inData = false; s.write('250 queued\r\n');
        } else {
          const nl = buf.indexOf('\r\n');
          if (nl < 0) return;
          const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
          got.commands.push(line);
          if (/^EHLO/i.test(line)) s.write('250 test\r\n');
          else if (/^DATA/i.test(line)) { inData = true; s.write('354 go\r\n'); }
          else if (/^QUIT/i.test(line)) s.end('221 bye\r\n');
          else s.write('250 ok\r\n');
        }
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const p = await smtpProvider({ host: '127.0.0.1', port: server.address().port, secure: false });
  try {
    const { raw } = buildMime({ fromName: "Asha's Bakery", fromEmail: 'news@ashasbakery.in', to: 'meera@example.com', subject: 'दिवाली offer', html: '<p>Hi</p>', text: 'Hi', unsubscribeUrl: 'https://app.example/u/abc' });
    const { id } = await p.send({ raw, from: 'news@ashasbakery.in', to: 'meera@example.com' });
    assert.ok(id, 'returns a message id');
    assert.ok(got.commands.some((c) => /^MAIL FROM:<news@ashasbakery\.in>/.test(c)));
    assert.deepEqual(got.commands.filter((c) => /^RCPT/.test(c)), ['RCPT TO:<meera@example.com>']);
    assert.equal(got.data, raw);
    assert.match(got.data, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  } finally { p.close(); server.close(); }
});
