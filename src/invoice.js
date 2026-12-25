// Invoices and receipts: numbering, the GST split and the printable page.
import { PLANS } from './plans.js';
import { esc } from './content.js';

export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const INDIAN_STATES = { AN: 'Andaman and Nicobar', AP: 'Andhra Pradesh', AR: 'Arunachal Pradesh', AS: 'Assam', BR: 'Bihar', CH: 'Chandigarh', CG: 'Chhattisgarh', DN: 'Dadra and Nagar Haveli and Daman and Diu', DL: 'Delhi', GA: 'Goa', GJ: 'Gujarat', HR: 'Haryana', HP: 'Himachal Pradesh', JK: 'Jammu and Kashmir', JH: 'Jharkhand', KA: 'Karnataka', KL: 'Kerala', LA: 'Ladakh', LD: 'Lakshadweep', MP: 'Madhya Pradesh', MH: 'Maharashtra', MN: 'Manipur', ML: 'Meghalaya', MZ: 'Mizoram', NL: 'Nagaland', OD: 'Odisha', PY: 'Puducherry', PB: 'Punjab', RJ: 'Rajasthan', SK: 'Sikkim', TN: 'Tamil Nadu', TS: 'Telangana', TR: 'Tripura', UP: 'Uttar Pradesh', UK: 'Uttarakhand', WB: 'West Bengal' };

// The database keeps UTC. Invoices use Indian time, or one paid at 1 am on 1 April would land in the wrong financial year.
const inIndia = (ms) => new Date(ms + 5.5 * 3600_000);
const parseUtc = (s) => Date.parse(`${String(s).replace(' ', 'T')}Z`);

// The Indian financial year runs April to March: INV/2026-27/0001. GST needs numbers in sequence with no repeats,
// so this counts on from the highest number used and has to run inside the transaction that saves it.
export function nextInvoiceNo(db, prefix, now = Date.now()) {
  const d = inIndia(now), y = d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  const series = `${prefix}/${y}-${String(y + 1).slice(2)}/`;
  const last = db.prepare('SELECT MAX(CAST(substr(invoice_no, ?) AS INTEGER)) n FROM payments WHERE invoice_no LIKE ?').get(series.length + 1, `${series}%`).n || 0;
  return series + String(last + 1).padStart(4, '0');
}

// An amount in minor units (paise, cents) as text. Some currencies, such as the yen, have no minor unit.
export function money(minor, currency) {
  const f = new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency });
  return f.format(minor / 10 ** f.resolvedOptions().maximumFractionDigits);
}

// GST split: same state as the seller -> CGST + SGST; otherwise IGST.
export function gstLines(payment, sellerState) {
  if (payment.currency !== 'INR' || !payment.tax) return [];
  if (payment.buyer_state && payment.buyer_state === sellerState) {
    const half = Math.round(payment.tax / 2);
    return [['CGST 9%', half], ['SGST 9%', payment.tax - half]];
  }
  return [['IGST 18%', payment.tax]];
}

// The body of the invoice page. Dodo is the seller of its own sales, so those get a plain receipt and Dodo's invoice as a PDF.
export function invoiceBody(pay, config) {
  const plan = PLANS[pay.plan], byDodo = pay.provider === 'dodo', isTax = pay.currency === 'INR' && !byDodo;
  const title = isTax ? 'Tax invoice' : 'Receipt', seller = config.seller;
  const cur = pay.charged_currency || pay.currency, total = pay.charged_total ?? pay.total, tax = pay.charged_tax ?? 0;
  const what = `${config.appName} ${plan.name} plan: ${plan.emails.toLocaleString('en-IN')} emails, 30 days`;
  const rows = byDodo ? [[what, total - tax], ...(tax ? [['Tax', tax]] : [])] : [[`${what} (SAC 998315)`, pay.amount], ...gstLines(pay, seller.state)];
  const refund = { full: 'Refunded in full.', partial: 'Partly refunded.' }[pay.refund_state];
  const paidBy = { razorpay: 'Razorpay', dodo: 'Dodo Payments', mock: 'the test checkout' }[pay.provider];
  return { title: `${title} ${pay.invoice_no}`, html: `<h2>${title}</h2>
      ${pay.provider === 'mock' ? '<p><b>Test payment. Not a valid invoice.</b></p>' : ''}
      <p>${byDodo ? `Sold by <b>Dodo Payments</b>, merchant of record for ${esc(config.appName)}` : `<b>${esc(seller.name)}</b><br>${esc(seller.address)}${seller.gstin ? `<br>GSTIN ${esc(seller.gstin)}` : ''}`}</p>
      <p>${isTax ? 'Invoice' : 'Receipt'} ${esc(pay.invoice_no)}<br>Date ${inIndia(parseUtc(pay.paid_at)).toISOString().slice(0, 10)}</p>
      <p>Billed to <b>${esc(pay.buyer_name)}</b>${pay.buyer_gstin ? `<br>GSTIN ${esc(pay.buyer_gstin)}` : ''}${pay.buyer_state ? `<br>Place of supply: ${esc(INDIAN_STATES[pay.buyer_state] || pay.buyer_state)}` : ''}</p>
      <table style="width:100%;border-collapse:collapse">${rows.map(([l, v]) => `<tr><td style="padding:6px 0;border-bottom:1px solid #e7e5e4">${esc(l)}</td><td style="text-align:right">${money(v, cur)}</td></tr>`).join('')}
      <tr><td style="padding:6px 0"><b>Total</b></td><td style="text-align:right"><b>${money(total, cur)}</b></td></tr></table>
      ${refund ? `<p><b>${refund}</b></p>` : ''}
      <p class="muted">Paid via ${paidBy}, reference ${esc(pay.provider_payment_id || '')}.</p>
      ${byDodo ? `<p><a href="/api/billing/invoices/${pay.id}/pdf">Download the tax invoice from Dodo Payments (PDF)</a></p>` : ''}` };
}
