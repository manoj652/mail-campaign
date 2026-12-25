# Razorpay setup

Everything here is done by the account owner on razorpay.com. The app only needs the keys at the end.

## 1. Sign up (owner)
- Sign up with email or mobile and OTP. Business type: Individual/Unregistered (PAN, Aadhaar via CKYC or DigiLocker, bank account and IFSC) or Proprietorship (PAN, address proof, and two of: UDYAM, GST, Shop & Establishment, IEC).
- Category: software / SaaS. Users log in to pay, so Razorpay asks for a test login: make a normal account on the live site, approve it, and give Razorpay that login.

## 2. Test mode (works before KYC is approved)
- Dashboard, switch to Test mode, Account & Settings, API keys, generate a key.
- Put them in `.env` on the machine that runs the app (never in chat or git):
  `RAZORPAY_KEY_ID=rzp_test_...` and `RAZORPAY_KEY_SECRET=...`
- `npm start`, sign in, Billing, buy a plan. Razorpay's test checkout shows test UPI and card details. The plan starts after the checkout signature is verified.

## 3. Website review (for live mode)
Razorpay checks these URLs on the live domain. All exist in this app. Parts in red [brackets] come from the "Your business" settings in `.env` (see `.env.example`); the draft notes go away with `POLICIES_FINAL=true`.
| Razorpay asks for | URL |
|---|---|
| Website | `/` |
| About us | `/about` |
| Contact us | `/contact` |
| Pricing | `/pricing` |
| Terms and conditions | `/terms` |
| Privacy policy | `/privacy` |
| Refund policy | `/refunds` |
| Sample invoice | `docs/razorpay-sample-invoice.pdf` (replace the seller placeholders, or make a fresh one after setting `SELLER_*`) |

## 4. Webhook (needs the public site)
- Account & Settings, Webhooks, add `https://<your domain>/webhooks/razorpay`, events `payment.captured`, `order.paid`, `refund.processed` and all `payment.dispute.` events, set a secret.
- Put the secret in `RAZORPAY_WEBHOOK_SECRET`. Make one test payment and check the payment shows as paid in Billing even if you close the checkout window early.
- Refund it in full in the Razorpay dashboard: the plan ends by itself.

## 5. Live keys
After activation, generate live keys in Live mode and replace the test keys. Set `NODE_ENV=production` so the practice checkout is off. With both Razorpay and Dodo set up, Indian customers pay through Razorpay and everyone else through Dodo (`docs/dodo-setup.md`).
