import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signRequest } from '../src/sigv4.js';
import { checkEmail, parseCsv } from '../src/validate.js';
import { sign, verify, hashPassword, checkPassword } from '../src/security.js';
import { buildMime } from '../src/mime.js';
import { markdownToHtml, lintCampaign } from '../src/content.js';
import { draftCampaign, templateDraft } from '../src/ai.js';
import { checkDomain } from '../src/domain.js';

test('SigV4 matches the AWS documentation example', () => {
  const h = signRequest({
    method: 'GET', url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, region: 'us-east-1', service: 'iam',
    accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', now: new Date('2015-08-30T12:36:00Z'),
  });
  assert.match(h.authorization, /Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7$/);
});

test('email checks catch typos, throwaway and role addresses', () => {
  assert.equal(checkEmail('Asha@Gmail.com').ok, true);
  assert.deepEqual(checkEmail('ravi@gmial.com'), { ok: false, email: 'ravi@gmial.com', reason: 'typo', suggestion: 'ravi@gmail.com' });
  assert.equal(checkEmail('x@mailinator.com').reason, 'disposable');
  assert.equal(checkEmail('abuse@shop.in').reason, 'role');
  assert.equal(checkEmail('not an email').reason, 'invalid');
});

test('CSV parser handles quotes, BOM and semicolons', () => {
  const rows = parseCsv('﻿Email;Name\n"a@x.in";"Shah, Asha"\r\nb@y.in;Ravi\n');
  assert.deepEqual(rows, [{ email: 'a@x.in', name: 'Shah, Asha' }, { email: 'b@y.in', name: 'Ravi' }]);
});

test('signed tokens reject tampering', () => {
  const t = sign('s3cret', 'u', { c: 5 });
  assert.deepEqual(verify('s3cret', 'u', t), { c: 5 });
  assert.equal(verify('s3cret', 'c', t), null);
  assert.equal(verify('other', 'u', t), null);
  assert.equal(verify('s3cret', 'u', t.replace(/^./, 'x')), null);
});

test('passwords hash and verify', () => {
  const h = hashPassword('correct horse battery');
  assert.equal(checkPassword('correct horse battery', h), true);
  assert.equal(checkPassword('wrong', h), false);
});

test('MIME has one-click unsubscribe headers and encodes non-ASCII subjects', () => {
  const { raw } = buildMime({ fromName: 'आशा बेकरी', fromEmail: 'news@shop.in', to: 'a@x.in', subject: 'दिवाली ऑफर', html: '<p>hi</p>', text: 'hi', unsubscribeUrl: 'https://app/u/t' });
  assert.match(raw, /^List-Unsubscribe: <https:\/\/app\/u\/t>$/m);
  assert.match(raw, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);
  assert.match(raw, /^Subject: =\?UTF-8\?B\?/m);
  assert.doesNotMatch(raw.split('\r\n\r\n')[0], /[^\x00-\x7f]/);
});

test('subject line injection is stripped', () => {
  const { raw } = buildMime({ fromEmail: 'n@s.in', to: 'a@x.in', subject: 'Hi\r\nBcc: victim@x.com', html: 'x', text: 'x', unsubscribeUrl: 'https://u' });
  assert.doesNotMatch(raw, /^Bcc:/m);
});

test('markdown escapes HTML and blocks javascript links', () => {
  const h = markdownToHtml('# Hi <script>\n\n[x](javascript:alert(1)) and **bold**\n\n- a\n- b\n\n[button: Order](https://shop.in/o)');
  assert.doesNotMatch(h, /<script>/);
  assert.match(h, /href="#"/);
  assert.match(h, /<strong>bold<\/strong>/);
  assert.match(h, /<ul/);
  assert.match(h, /href="https:\/\/shop.in\/o"/);
});

test('lint flags fake replies, all caps and shorteners', () => {
  const issues = lintCampaign({ subject: 'RE: YOUR ORDER IS READY', body_md: 'see bit.ly/x' }).map((i) => i.text).join(' ');
  assert.match(issues, /reply or forward/);
  assert.match(issues, /all capitals/);
  assert.match(issues, /shorteners/);
  assert.equal(lintCampaign({ subject: 'Diwali boxes are back', body_md: 'Hello' }).length, 0);
});

test('AI falls back to a template with no credentials', async () => {
  const d = await draftCampaign({ brief: 'Diwali boxes are back. Order by Oct 30.' }, { config: { aiEnabled: false } });
  assert.equal(d.source, 'template');
  assert.equal(d.subject, 'Diwali boxes are back');
  assert.deepEqual(Object.keys(templateDraft({ brief: 'x' })).sort(), ['body_md', 'language', 'preheader', 'source', 'subject', 'subject_alternatives']);
});

test('AI request shape: model, fallbacks, structured output; refusals handled', async () => {
  let seen;
  const client = { beta: { messages: { create: async (req) => { seen = req; return { stop_reason: 'end_turn', model: req.model, content: [{ type: 'text', text: JSON.stringify({ subject: 'Diwali boxes', preheader: 'p', body_md: 'Hi', subject_alternatives: ['a', 'b'] }) }], usage: {} }; } } } };
  const d = await draftCampaign({ brief: 'Diwali', language: 'Hindi' }, { config: { aiModel: 'claude-sonnet-5-5' }, client });
  assert.equal(seen.model, 'claude-sonnet-5-5');
  assert.equal(seen.fallbacks, 'default');
  assert.deepEqual(seen.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(seen.output_config.format.type, 'json_schema');
  assert.match(seen.messages[0].content, /Language: Hindi/);
  assert.equal(d.subject, 'Diwali boxes');
  const refuse = { beta: { messages: { create: async () => ({ stop_reason: 'refusal', content: [] }) } } };
  await assert.rejects(draftCampaign({ brief: 'x' }, { config: {}, client: refuse }), /declined/);
});

test('domain check reads SPF, DKIM and DMARC', async () => {
  const resolver = {
    resolveTxt: async (n) => ({ 'shop.in': [['v=spf1 include:amazonses.com ~all']], '_dmarc.shop.in': [['v=DMARC1; p=none']] }[n] || Promise.reject(new Error('ENODATA'))),
    resolveCname: async (n) => (n === 'k1._domainkey.shop.in' ? ['k1.dkim.amazonses.com'] : Promise.reject(new Error('ENODATA'))),
  };
  const ok = await checkDomain('shop.in', { dkimSelectors: ['k1'], resolver });
  assert.equal(ok.ok, true);
  const bad = await checkDomain('shop.in', { dkimSelectors: ['k1', 'k2'], resolver });
  assert.equal(bad.ok, false);
});
