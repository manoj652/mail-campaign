// Fills the {{...}} slots in public/*.html, so the app name, shared header and footer, quoted prices and company details
// live in one place. Company details come from the settings; anything missing shows as a highlighted [blank].
import { esc } from './content.js';
import { PLANS, payMethods } from './plans.js';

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

const blank = (v, hint) => (v ? esc(v) : `<span class="blank">[${hint}]</span>`);
const mailto = (v, hint) => (v ? `<a href="mailto:${esc(v)}">${esc(v)}</a>` : blank(v, hint));

// What buyers in India are told depends on who sells to them: a GST invoice comes with Razorpay payments, which are our own
// sales. When Dodo sells in rupees it is the seller, so it sends its own invoice, and it doesn't offer netbanking.
function payFacts(config) {
  const { inr } = payMethods(config), byDodo = inr === 'dodo';
  return {
    taxName: byDodo ? 'tax' : 'GST',
    payWays: byDodo ? 'UPI or card' : 'UPI, card or netbanking',
    anInvoice: byDodo ? 'an invoice' : 'a GST invoice',
    invoiceLine: byDodo ? 'Every payment comes with an invoice from Dodo Payments, our payment partner.' : 'Indian customers get a GST tax invoice for every payment.',
    payCard: byDodo ? '<h3>Pay by UPI or card</h3><p>In rupees from India, or in dollars from abroad. An invoice for each payment arrives by email.</p>'
      : '<h3>UPI and GST invoices</h3><p>Pay by UPI, card or netbanking and get a GST tax invoice with your GSTIN. Customers abroad pay by card in dollars.</p>',
    payTerms: byDodo ? 'Payments go through our payment partner, Dodo Payments, which acts as the seller of record and adds any tax.'
      : 'Indian customers pay in rupees plus GST. Customers outside India pay through our payment partner, Dodo Payments, which acts as the seller of record and adds any local tax.',
    payPartners: byDodo ? 'Dodo Payments' : 'Razorpay (India) and Dodo Payments (outside India)',
    refundBy: byDodo ? 'Refunds are made by our payment partner, Dodo Payments, to the original payment method, and usually arrive within 3 to 15 working days.'
      : 'Approved refunds go back to the original payment method (UPI, card or bank account) within 5 to 7 working days. Customers outside India are refunded by our payment partner, Dodo Payments, usually within 3 to 15 working days.',
  };
}

export function renderPage(html, config) {
  const s = PLANS.starter, c = config.site || {}, name = { appName: esc(config.appName) };
  const fill = (text, slots) => text.replace(/\{\{(\w+)\}\}/g, (m, k) => slots[k] ?? m);
  return fill(html, {
    ...name, head, currency, plans, logo: LOGO, ...payFacts(config),
    header: fill(header, name), footer: fill(footer, name),
    starterPrice: `₹${s.inr.toLocaleString('en-IN')}`,
    starterRate: `₹${Math.round((s.inr / s.emails) * 1000)}`,
    draft: c.policiesFinal ? '' : '<p class="draft">Draft. Have a lawyer check this page, fill in your company details in the settings, then set POLICIES_FINAL=true to hide this note.</p>',
    company: blank(c.company, 'Legal business name'), address: blank(c.address, 'registered address with PIN code'), city: blank(c.city, 'city'),
    businessType: blank(c.businessType, 'type of business, for example sole proprietorship'), founder: blank(c.founder, 'Founder name'), phone: blank(c.phone, '+91 business phone'),
    // Not every business is registered for GST, so a finished page just leaves it out.
    gstinLine: c.gstin || !c.policiesFinal ? `<p>GSTIN: ${blank(c.gstin, 'GSTIN, once registered')}</p>` : '',
    supportEmail: mailto(c.supportEmail, 'support@yourdomain'), abuseEmail: mailto(c.abuseEmail || c.supportEmail, 'abuse@yourdomain'), privacyEmail: mailto(c.privacyEmail || c.supportEmail, 'privacy@yourdomain'),
    privacyOfficer: blank(c.privacyOfficer, 'name of the grievance officer'), dataRegion: blank(c.dataRegion, 'region, for example AWS Mumbai'), retentionDays: esc(c.retentionDays || '30'),
  });
}
