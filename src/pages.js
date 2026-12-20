// Fills the {{...}} slots in public/*.html, so the app name, shared header and footer, and quoted prices live in one place.
import { esc } from './content.js';
import { PLANS } from './plans.js';

const LOGO = '<svg width="34" height="34" viewBox="0 0 34 34" aria-hidden="true"><rect x="2" y="6" width="30" height="22" rx="4" fill="#e6f5c8" stroke="#00463c" stroke-width="1.5"/><path d="M3 9l14 10 14-10" fill="none" stroke="#00463c" stroke-width="2.4"/><circle cx="28" cy="8" r="5" fill="#ff6f59"/></svg>';

const head = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="fonts.css">`;

const header = `<header><div class="in">
  <a class="logo" href="/">${LOGO}{{appName}}</a>
  <nav><a class="hide" href="/#features">Features</a><a class="hide" href="/#pricing">Pricing</a><a class="hide" href="/#faq">Questions</a><a class="hide" href="/about">About</a><a href="/app">Sign in</a><a class="btn" href="/app?signup">Start free</a></nav>
</div></header>`;

const footer = `<footer class="band"><div class="in">
  <div><a class="logo" href="/">{{appName}}</a><p>Email campaigns priced per email, run from India.</p></div>
  <div><h3>Product</h3><a href="/#features">Features</a><a href="/pricing">Pricing</a><a href="/#faq">Questions</a></div>
  <div><h3>Company</h3><a href="/about">About us</a><a href="/contact">Contact us</a></div>
  <div><h3>Policies</h3><a href="/terms">Terms of service</a><a href="/privacy">Privacy policy</a><a href="/refunds">Refund policy</a><a href="/acceptable-use">Acceptable use</a></div>
</div></footer>`;

const currency = '<div class="tog" id="curToggle" role="group" aria-label="Currency"><button type="button" data-cur="INR" aria-pressed="true">₹ India</button><button type="button" data-cur="USD" aria-pressed="false">$ Outside India</button></div>';

// Filled in by public/landing.js from /api/plans.
const plans = `<div class="plans" id="plans"><p class="muted">Loading prices…</p></div>
    <p class="muted pnote" id="priceNote"></p>
    <div class="calc" id="calc" hidden>
      <div>
        <h3>Which plan do you need?</h3>
        <label for="ct">Contacts on your list</label>
        <input type="range" id="ct" min="500" max="100000" step="500" value="8000"><output id="cto" for="ct"></output>
        <label for="fq">Emails to each contact a month</label>
        <input type="range" id="fq" min="1" max="12" step="1" value="2"><output id="fqo" for="fq"></output>
      </div>
      <div class="res" id="res" aria-live="polite"></div>
    </div>`;

export function renderPage(html, config) {
  const s = PLANS.starter;
  const name = { appName: esc(config.appName) };
  const fill = (text, slots) => text.replace(/\{\{(\w+)\}\}/g, (m, k) => slots[k] ?? m);
  return fill(html, {
    ...name, head, currency, plans, logo: LOGO,
    header: fill(header, name), footer: fill(footer, name),
    starterPrice: `₹${s.inr.toLocaleString('en-IN')}`,
    starterRate: `₹${Math.round((s.inr / s.emails) * 1000)}`,
  });
}
