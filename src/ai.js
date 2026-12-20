// AI campaign writing with Claude. Without credentials it falls back to a plain template,
// so the app works end to end with no paid calls.
import { lintCampaign } from './content.js';

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['subject', 'preheader', 'body_md', 'subject_alternatives'],
  properties: {
    subject: { type: 'string', description: 'Under 60 characters, honest, no fake Re:/Fwd:, no all caps.' },
    preheader: { type: 'string', description: 'Under 100 characters, adds to the subject.' },
    body_md: { type: 'string', description: 'Email body in simple Markdown: headings, paragraphs, lists, links, and at most one [button: Label](https://url) line.' },
    subject_alternatives: { type: 'array', items: { type: 'string' }, description: 'Two other subject lines for an A/B test.' },
  },
};

const SYSTEM = `You write marketing and newsletter emails for small businesses that send only to people who signed up.
Write plainly and honestly. Never invent discounts, deadlines, prices, testimonials or facts that the brief does not give.
Never write misleading subject lines (no fake "Re:" or "Fwd:"), never use all caps, and avoid spam-trigger phrases.
Do not add an unsubscribe line or postal address; the app adds the legal footer itself.
Write in the language the brief asks for. Hindi, Tamil, Bengali and other Indian languages are fine, in their own script.`;

export function templateDraft({ brief, businessName = 'our team', language = 'English', links = [] }) {
  const b = String(brief || '').trim();
  const first = b.split(/[.!?\n]/)[0].trim().slice(0, 55) || `News from ${businessName}`;
  return {
    subject: first,
    preheader: `A short update from ${businessName}`,
    body_md: `# ${first}\n\nHi {{first_name}},\n\n${b || 'Write your message here.'}\n\n${links[0] ? `[button: Find out more](${links[0]})\n\n` : ''}Thanks for reading,\n\n${businessName}`,
    subject_alternatives: [`An update from ${businessName}`, `${first} (quick read)`],
    language,
    source: 'template',
  };
}

export async function draftCampaign({ brief, tone = 'friendly', language = 'English', audience = '', businessName = '', links = [] }, { config, client } = {}) {
  if (!String(brief || '').trim()) throw Object.assign(new Error('Describe what the email is about.'), { status: 400 });
  if (!client && !config?.aiEnabled) return templateDraft({ brief, businessName, language, links });
  if (!client) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client = new Anthropic();
  }
  const user = [
    `Business: ${businessName || 'not given'}`,
    `Audience: ${audience || 'subscribers of the business'}`,
    `Tone: ${tone}`,
    `Language: ${language}`,
    links.length ? `Links to use (use only these): ${links.join(', ')}` : 'No links given: do not invent URLs.',
    '',
    `Brief:\n${brief}`,
  ].join('\n');
  const msg = await client.beta.messages.create({
    model: config?.aiModel || 'claude-sonnet-5-5',
    max_tokens: 4000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: user }],
  });
  if (msg.stop_reason === 'refusal') throw Object.assign(new Error('The AI declined to write this email. Try a different brief.'), { status: 422 });
  if (msg.stop_reason === 'max_tokens') throw Object.assign(new Error('The draft was too long. Try a shorter brief.'), { status: 422 });
  const text = msg.content.filter((c) => c.type === 'text').map((c) => c.text).join('');
  let out;
  try { out = JSON.parse(text); } catch { throw Object.assign(new Error('The AI reply could not be read.'), { status: 502 }); }
  return { ...out, language, source: msg.model || config?.aiModel, usage: msg.usage, lint: lintCampaign({ subject: out.subject, body_md: out.body_md }) };
}
