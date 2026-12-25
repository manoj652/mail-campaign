# Dakbox: email campaigns priced per email

Email campaigns for small businesses, priced per email sent (the mailcheap.ai model), built to run from India.
Only for people who asked to hear from the sender: every contact carries a record of where their consent came from.

This is our own code. It does not copy mailcheap's AGPL-licensed source, so we are free to keep it closed.

## Try it (nothing leaves your machine)

```bash
npm install
npm start            # landing page at http://localhost:3000, app at /app
npm test             # includes end-to-end sends to the local outbox and test payments
```

With the default settings, real sending is off: every email, test sends and sign-up confirmations included, is written as an
`.eml` file to `data/outbox/`. Open one in any mail app to see exactly what a subscriber would get. The link that confirms a new
account is in there too.
Without a Claude sign-in, "Write with AI" fills a plain template, so the whole app works without paid calls. To use Claude on your own computer:

```bash
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

To change settings, copy `.env.example` to `.env`. It explains every one.

## What it does

| Area | Built |
|---|---|
| Accounts | Sign-up with a confirmed address, sign-in, forgotten and changed passwords, one workspace per account, scrypt passwords, HttpOnly session cookie, limits per account and per network, cross-site request check |
| Audience | CSV import that requires a consent source and a "they agreed" tick; catches typos (gmial.com), throwaway and role addresses; never re-adds anyone who unsubscribed, bounced or complained; tags; erase (keeps the address on the do-not-mail list) |
| Sign-up form | Hosted form per workspace with double opt-in by email and a bot honeypot |
| Consent records | `consent_log` keeps every import, sign-up, confirmation and opt-out with time and IP (GDPR, CAN-SPAM, India's DPDP Act) |
| Writing | Markdown editor with buttons and `{{first_name}}`; AI drafts with Claude (`claude-sonnet-5-5` by default, server-side fallback on, structured JSON output, refusal handling) in English, Hindi, Hinglish and other Indian languages; two alternative subject lines |
| Checks before sending | Blocks fake "Re:/Fwd:" subjects, link shorteners, missing postal address or From address, unverified domain (for real sending), and sends over the plan's quota; warns on all-caps and spammy phrases |
| Sending | Pluggable: local outbox, Amazon SES v2 (signed with SigV4, no AWS SDK), or any SMTP server. Tries again when the mail service is busy or unreachable. When it can't know whether an email got through (a broken connection, a crash), it says so and doesn't send that one twice |
| Safety brakes | New contacts go out in waves (first 1,000, then 30%, then the rest, 30 minutes apart). Pauses at 2.5% bounces or 0.08% spam complaints; blocks the account at 5% or 0.3% |
| Email format | Mobile-friendly HTML plus plain text, preview text, legal footer with postal address, RFC 8058 one-click unsubscribe headers (Gmail and Yahoo require them) |
| Tracking | Opens (pixel), clicks (signed links whose destination is read from the database, so they can't be abused as redirects), unsubscribes, bounces, complaints, per-campaign rates |
| Feedback | `/webhooks/ses` verifies the SNS signature and certificate host, ignores soft bounces, suppresses hard bounces and complaints; `/webhooks/generic` takes HMAC-signed events from other providers |
| Domain | Senders prove that a domain is theirs with a DNS record made for their account; checks SPF, DKIM and DMARC as well |
| Sender review | New accounts fill an application (website, business, how people joined the list, expected volume). Nothing sends until an admin approves; tests to your own address work before that. Admins (`ADMIN_EMAILS`) get a queue with warning signs (free mailbox, bought or scraped lists, website and domain that differ, big imports right after sign-up, high bounces or complaints), a random sample of contacts with their consent source, and approve, reject, block, unblock or change quota. Every decision is logged with who made it and the sender gets an account notice |
| Plans | Trial (1,000 emails), then prepaid 30-day plans: Starter 20k ₹999 / $15, Growth 75k ₹2,499 / $35, Pro 200k ₹4,999 / $69, Scale 500k ₹8,999 / $129. Rupee prices are before 18% GST. No auto-renewal; unused emails do not carry over |
| Dodo Payments | Merchant of record for customers outside India, and for India too if you choose it over Razorpay. Checkout Sessions, so prices always come from the server. A payment counts only if Dodo confirms it for the checkout this app opened, with the right product. Three ways to notice one: the webhook (signature, replay and order of arrival checked), the buyer coming back, and the app asking Dodo itself. A full refund ends the plan, a dispute puts it on hold, and admins get an email about anything odd. `npm run dodo` compares the account with the app; `npm run dodo setup` creates products and webhook |
| Razorpay | Rupee payments (UPI, cards, netbanking) with order creation, checkout signature check, and webhooks for payments, refunds and disputes. Without any keys, a practice checkout stands in for both (`PAYMENTS_MOCK`, on outside production) |
| Invoices | GST tax invoices with CGST + SGST for buyers in your state and IGST otherwise, SAC 998315, buyer GSTIN and place of supply, numbered per financial year (INV/2026-27/0001). For sales through Dodo the app shows a receipt and Dodo's own invoice |
| Operations | Refuses to start with settings that would lose mail or money. Upgrades its database itself, finishes what it is sending when stopped, `/healthz` and `/readyz`, JSON logs without personal data, backups while it runs (`npm run backup`), Docker image that runs without root rights, tests on GitHub for every pull request and for `main` |
| Website | Home page with a sample campaign, features, live pricing in ₹ or $, a plan calculator, who it is for and what is not allowed, FAQ. Pricing, about, contact, terms, privacy, refund and acceptable use pages, with the details still to fill in highlighted. Light and dark. `src/pages.js` adds the shared header, footer, app name (`APP_NAME`) and quoted prices |

Stack: Node 22, built-in `node:sqlite`, two dependencies (`@anthropic-ai/sdk`, `nodemailer`), plain HTML and JavaScript, no build step.

## Not built yet

- Automatic renewal (plans are prepaid; a Razorpay or Dodo subscription can be added later).
- Refunds from the admin screen (do them in the Razorpay or Dodo dashboard; the plan follows by itself).
- Setting up each approved sender's domain in Amazon SES (an admin does it by hand, see `docs/deploy.md`).
- Several users per workspace, API keys, and the MCP server mailcheap offers.
- A durable job queue and Postgres for scale. SQLite and the in-process timer are fine up to roughly a few hundred thousand emails a day on one server.
- Automations (welcome series, drip), A/B test sends, saved segments.
- A maintained list of throwaway domains (the code has a starter list).

## Going live (needs Manoj's yes; each step spends money or opens an account)

1. Ask Dodo's compliance team whether it accepts this product, before anything depends on it: its rules exclude "mass outreach" tools (`docs/dodo-setup.md`, step 1).
2. Domain for the app and a sending domain; add SPF, DKIM and DMARC.
3. A server and an AWS account with SES in `ap-south-1` (Mumbai): `docs/deploy.md`.
4. Your business details in `.env`, and a lawyer's look at the policy pages in `public/`. They are marked as drafts until `POLICIES_FINAL=true`.
5. Payments: `docs/dodo-setup.md` and `docs/razorpay-setup.md`. Razorpay needs a company or proprietorship, PAN, bank account and the live website. Ask your accountant about GST registration and an LUT.
6. One test-mode payment, refund and webhook on each provider. The code follows their documentation and is tested against a stand-in, but has not run against the real test modes yet.
7. Anthropic API key for AI writing.
8. `ADMIN_EMAILS`: the people who review new senders.
