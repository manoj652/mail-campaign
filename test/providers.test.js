import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { sesProvider, makeProvider } from '../src/providers/index.js';
import { draftCampaign } from '../src/ai.js';

test('SES provider sends a signed SendEmail v2 request with raw MIME', async () => {
  let req;
  const fetchImpl = async (url, init) => { req = { url, ...init }; return new Response(JSON.stringify({ MessageId: 'ses-123' }), { status: 200 }); };
  const p = sesProvider({ region: 'ap-south-1', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', configurationSet: 'tracking' }, fetchImpl);
  const r = await p.send({ raw: 'Subject: hi\r\n\r\nbody', from: 'n@shop.in', to: 'a@x.in', tags: { campaign: 7 } });
  assert.equal(r.id, 'ses-123');
  assert.equal(req.url, 'https://email.ap-south-1.amazonaws.com/v2/email/outbound-emails');
  assert.match(req.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ap-south-1\/ses\/aws4_request/);
  const body = JSON.parse(req.body);
  assert.equal(Buffer.from(body.Content.Raw.Data, 'base64').toString(), 'Subject: hi\r\n\r\nbody');
  assert.equal(body.ConfigurationSetName, 'tracking');
  assert.deepEqual(body.EmailTags, [{ Name: 'campaign', Value: '7' }]);
});

test('SES throttling surfaces as status 429 so the queue retries', async () => {
  const p = sesProvider({ region: 'ap-south-1', accessKeyId: 'a', secretAccessKey: 'b' }, async () => new Response('{"message":"Maximum sending rate exceeded"}', { status: 429 }));
  await assert.rejects(p.send({ raw: 'x', from: 'a@b.in', to: 'c@d.in' }), (e) => e.status === 429);
});

test('real providers are never used unless SENDING_ENABLED is true', async () => {
  const p = await makeProvider({ sendingEnabled: false, provider: 'ses', outboxDir: '/tmp/outbox-guard' });
  assert.equal(p.name, 'outbox');
});

test('the real Anthropic SDK sends the expected request (local mock server, no paid call)', async () => {
  let got;
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      got = { path: req.url, headers: req.headers, body: JSON.parse(b) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: got.body.model, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 20 },
        content: [{ type: 'text', text: JSON.stringify({ subject: 'दिवाली बॉक्स वापस आ गए', preheader: 'p', body_md: 'नमस्ते {{first_name}}', subject_alternatives: ['a', 'b'] }) }] }));
    });
  });
  await new Promise((r) => server.listen(0, r));
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: 'test-not-a-real-key', baseURL: `http://127.0.0.1:${server.address().port}`, maxRetries: 0 });
    const d = await draftCampaign({ brief: 'Diwali boxes are back', language: 'Hindi' }, { config: { aiModel: 'claude-sonnet-5-5' }, client });
    assert.equal(d.subject, 'दिवाली बॉक्स वापस आ गए');
    assert.match(got.path, /^\/v1\/messages/);
    assert.match(got.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
    assert.equal(got.body.model, 'claude-sonnet-5-5');
    assert.equal(got.body.fallbacks, 'default');
    assert.equal(got.body.output_config.format.type, 'json_schema');
    assert.equal(got.body.betas, undefined, 'betas go in the header, not the body');
  } finally { server.close(); }
});
