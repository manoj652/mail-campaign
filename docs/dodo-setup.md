# Dodo Payments setup

Dodo Payments sells the plans to customers outside India as the merchant of record: it charges the card, adds the tax of the buyer's country, sends the invoice and pays you out. It can do the same in rupees for India (step 6).

Everything on dodopayments.com is done by the account owner. Keys and secrets go into `.env` on the machine that runs the app, never into chat or git.

## 1. Ask Dodo first

Email tools are a sensitive category for Dodo. Its [Merchant Acceptance Policy](https://docs.dodopayments.com/miscellaneous/merchant-acceptance.md) lists "Marketing & outreach tools" and AI writing tools as needing extra review, and refuses "Spam, mass outreach or scraping tools". It can also fine a merchant who describes the business wrongly.

So write to compliance@dodopayments.com before you apply, and describe the product as it is: email campaigns to people who agreed to get them. What speaks for it:
- every contact needs a recorded source of consent, and bought, rented or scraped lists are forbidden (`/acceptable-use`);
- a person approves every sender before their first campaign;
- campaigns stop by themselves when bounces or spam complaints rise, and every email has a one-click unsubscribe.

Test mode works without any approval, so steps 2 to 4 don't have to wait for the answer.

## 2. Test mode

1. Sign up at dodopayments.com and stay in test mode.
2. **Developer > API Keys > Create API key**. For testing, the "Full access" preset is simplest. Put the key in `.env`:
   ```
   DODO_ENV=test
   DODO_API_KEY=dodo_test_...
   ```
3. Let the app make its four products, then copy the line it prints into `.env`:
   ```bash
   npm run dodo setup
   ```
4. Start the app, make an account, confirm its address and approve it under **Review senders** (your own address has to be in `ADMIN_EMAILS`). In **Billing**, choose a country other than India and buy a plan.

`npm run dodo` checks everything at any time: the key, each product's price against `src/plans.js`, the webhook and its secret. It changes nothing.

## 3. The webhook

Dodo reports payments, refunds and disputes to `https://<your domain>/webhooks/dodo`.

- **On the server:** with `BASE_URL` set, `npm run dodo setup` makes the webhook as well. Then copy its secret from **Developer > Webhooks**, the webhook's **Overview** tab, into `DODO_WEBHOOK_SECRET` and restart. The **Testing** tab there sends signed samples; the app answers 200 and ignores them, because they belong to no checkout of ours.
- **On your own computer** you don't need one: the app also asks Dodo itself when a buyer comes back, again a few minutes later, and once a day for running plans. To see webhooks anyway, use Dodo's command-line tool: `dodo wh listen http://localhost:3000/webhooks/dodo`, with the secret of the webhook it creates.

If you make the webhook by hand, choose these events: `payment.succeeded`, `payment.failed`, `payment.processing`, `payment.cancelled`, `refund.succeeded`, `refund.failed`, and all `dispute.` events.

## 4. Try these in test mode

| Try | How | What should happen |
|---|---|---|
| A payment | Card 4242 4242 4242 4242, expiry 06/32, code 123 | "Payment received", the plan starts, a receipt is listed |
| A declined card | 4000 0000 0000 0002 | A plain reason, no plan |
| Closing the tab right after paying | Don't go back to the app | The plan is active a few minutes later, at once with a webhook |
| A full refund | Dodo dashboard, open the payment, **Initiate Refund** | The plan ends, with a note in the app |
| India (step 6) | UPI ID `success@upi` or `failure@upi`, or card 4576 2389 1277 1450 | The same, in rupees |

Dodo pays refunds out of your balance, in test mode too. Make a few test payments first, or the refund is refused.

## 5. Going live

1. **Website.** Dodo reviews every domain and subdomain you sell from (24 to 72 business hours) and doesn't accept unfinished sites. Set the "Your business" part of `.env` until no page shows a red [blank], have the policies checked, and set `POLICIES_FINAL=true`. It looks for the product, prices, terms, refund and privacy policy; the app has them at `/`, `/pricing`, `/terms`, `/refunds` and `/privacy`.
2. **Verification.** A sole proprietor without a GSTIN applies as an **Individual**; with a GSTIN, or as a company, as a **Registered Entity**. The name on the bank account has to match.
3. **Live key.** Test and live mode have separate keys, products and webhooks. Switch the dashboard to live mode, create a key, and on the server set `DODO_ENV=live` and `DODO_API_KEY=dodo_live_...`. Then:
   ```bash
   npm run dodo setup live     # makes the live products and webhook; copy the line it prints, and the webhook's secret
   npm run dodo                # should end with "All good."
   ```
4. **A smaller key.** Once that is done, give the live key only what the app uses: it creates checkouts and reads payments and invoices. If something is missing, the log names the permission. Note the key's expiry date, if you set one: payments stop with it.

In Docker, put `docker exec dakbox node scripts/dodo.js` in place of `npm run dodo`.

Settings in the Dodo dashboard:
- **Abandoned Cart Recovery: leave it off.** It takes payments outside the app's checkout. The app then tells the admins that a payment came in, but it can't know whose plan to start.
- The same goes for the payment links that every product has: don't share them.
- **Adaptive Currency** is fine. Buyers may then pay in their own currency, and the app shows what was charged.
- **Settings > Business > Brands**: your name and logo on receipts and invoices.

## 6. Selling in India through Dodo

| | Razorpay | Dodo |
|---|---|---|
| Who sells | You, with your own GST invoices | Dodo, with its own invoices |
| Ways to pay | UPI, cards, netbanking | UPI, cards |
| Set up | `docs/razorpay-setup.md` | `npm run dodo setup inr`, then copy the `DODO_PRODUCTS_INR` line |

Business customers who claim GST back will want a GST invoice. Dodo's documentation doesn't promise one, so ask before you rely on it. If the Razorpay keys are set, Razorpay is used. The website's wording follows your choice.

## 7. Day to day

- **Refunds:** in the Dodo dashboard; the plan follows by itself. Dodo allows them for 30 days after the payment. The refund policy on the website promises 7 days.
- **Disputes:** the admins get an email. You have 10 days to answer, in **Transactions > Disputes**. The plan is on hold until the bank decides.
- **"A payment came in outside our checkout"** or **"needs a look":** the email says which payment. Refund it in the dashboard or ask the buyer.
- **A payment that looks wrong:** open the account under **Review senders** and press **Check with Dodo**.
- **Changing the webhook secret:** press **Rotate secret**, set `DODO_WEBHOOK_SECRET=<new>,<old>`, restart, and drop the old one after a day.
- **Changing a price:** edit `src/plans.js`, run `npm run dodo setup` again (a new product is made), replace the line in `.env`, restart, and archive the old product in the dashboard.
