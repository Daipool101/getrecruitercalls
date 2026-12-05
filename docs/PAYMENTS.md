# Payments: Zoho Payments + secure Naukri details

Code: `src/payments.js` (server), `site/pages/pay.mjs` + `site/static/js/secure.js` (pages).
Status: **built and tested, switched OFF** on the live site (`PAYMENTS_ENABLED: "0"` in `wrangler.jsonc`).

## How it works (customer view)
1. Fills the form (resume, plan, referral code) → lead saved, owners emailed (the lead email does **not** contain the payment link; owner decision 6 Dec).
2. Goes straight to **Zoho's secure checkout** (UPI only: GPay / PhonePe / Paytm / any UPI app). Zoho emails the receipt.
3. Comes back → our server asks Zoho's API whether the payment really succeeded (a URL alone is never trusted).
   Zoho's signed **webhook** confirms it too, so closing the tab early is fine.
4. Lands on **/welcome/** (private link): Naukri login email/mobile + password, or ticks "I don't know my password"
   (we then contact them on WhatsApp), plus one consent tick (Terms + permission to log in). Nothing else is asked.
5. Owners get "💰 PAID" and then "🔐 Naukri login" (with the password, owner's choice 1 Dec 2026) **in the same Gmail
   conversation as the original lead email** (fixed Message-ID + In-Reply-To). Delete/archive these after the work is done.
6. Owners open **/admin/** (Cloudflare Access login) → paid clients, resume download, "Show password" (every view logged),
   "Work complete" (password auto-deletes 30 days later), "Delete password now". Passwords are also wiped 120 days after sharing.

Failed / pending / error → `/payment/` page with "Try again" and WhatsApp. Referral commission turns **earned** automatically on payment.

## Security
- Pay / welcome links are HMAC-signed with `APP_SECRET` (can't be guessed or swapped between leads).
- Payment confirmed only by the Zoho API (amount checked against the plan price; mismatch is flagged, never accepted).
- Webhooks rejected unless the `X-Zoho-Webhook-Signature` HMAC matches. Everything is idempotent (paid once, emailed once).
- Naukri password: emailed to the owners only (owner's decision), never in logs; the database copy is AES-GCM encrypted
  (key derived from `APP_SECRET`) and auto-deleted. Customer wording is honest: "shared only with our two-person team".
- Private pages: noindex, blocked in robots.txt, no Google Analytics, no referrer, secure code removed from the address bar.
- Admin API checks the Cloudflare Access JWT (signature, audience, issuer, expiry) AND an email allow-list.
- The fake Zoho used by tests only works on localhost with `ZOHO_MOCK=1`.

## Checkout settings (6 Dec 2026, Nishit's feedback)
- UPI only: `PAYMENT_METHODS: "upi"` in wrangler.jsonc (owner's decision 6 Dec 2026: UPI fee 0.5% vs 2% for cards /
  net banking). `"all"` = every method. If Zoho refuses the restriction, checkout retries without it (never broken).
  Sandbox: a UPI test payment succeeds only up to ₹500, so set TEST_AMOUNT_INR ≤ 500 to complete one. Text sent to Zoho must be plain ASCII (a "·" broke checkout on 6 Dec).
- Checkout description: "<Plan> · Order GS-<lead id>" (no customer name). Hand-off screen before Zoho: plan, exact amount, UPI apps.
- Business name/logo on Zoho's checkout page come from Zoho → Settings → Branding (sandbox shows "Sandbox account").

## 6 Dec 2026 changes (owner + Nishit feedback)
- Lead form no longer asks for the Naukri login: it is asked after payment on /welcome/ (or on WhatsApp while payments are off).
- Referral discount: verified referral → ₹200 off Profile Makeover / ₹300 off Done-For-You; Zoho is charged the discounted amount,
  commission stays 20% of the full price. Details: docs/REFERRALS.md.
- Resumes up to 5 MB. Without R2, files over ~1.9 MB are NOT stored on the website: they reach the owners only as the lead-email
  attachment (email says "SAVE IT FROM THIS EMAIL"). With R2 on, every size is stored.

## Sandbox results (5 Dec 2026): ALL PASSED
Card success (₹5,999), card failure ("Failure") + retry, net banking success/failure, UPI success (₹100) and failure (₹600),
close tab after paying (webhook confirmed), abandon + pay later from the lead email link, "I don't know my password",
already-paid customer never charged twice, PAID + Naukri-login emails in the lead's Gmail thread, Zoho receipt to customer.
Fix found during testing: phone_country_code must be "IN" (not "+91").
Next: when Zoho approves LIVE → live Signing key + live webhook (+ key) → Claude sets ZOHO_ENV live → Nishit opens the
connect link again → TEST_AMOUNT_INR=1 real GPay/UPI test → Claude switches PAYMENTS_ENABLED "1" + paymentsLive wording.

## Current path (3 Dec 2026): SANDBOX first (self-serve toggle in the Zoho dashboard), then live
- `ZOHO_ENV: "sandbox"`, `PAYMENTS_ENABLED: "test"` (already set; does nothing until the keys + APP_SECRET exist).
- Sandbox keys come from paymentssandbox.zoho.in (Sandbox mode ON). `TEST_AMOUNT_INR`: `plan` = real prices in fake money,
  or a number (≤ ₹500 UPI succeeds, ₹501-1,000 UPI fails). Cards: 4111 1111 1111 1111, name "Failure" = failed payment.
  Net banking: "Success Test Bank" / "Failure Test Bank".
- When Zoho approves live: replace ZOHO_ACCOUNT_ID / ZOHO_SIGNING_KEY / ZOHO_WEBHOOK_KEY with live values, Claude sets
  `ZOHO_ENV: "live"`, Nishit opens the connect link again, one ₹1 live test (TEST_AMOUNT_INR=1), then go live for all.

## Earlier plan (2 Dec 2026): LIVE Zoho, private ₹1 test mode, no sandbox
- `ZOHO_ENV: "live"`, `PAYMENTS_ENABLED: "test"` → only emails in the `TEST_EMAILS` secret get the checkout, at `TEST_AMOUNT_INR`
  (default ₹1). Everyone else sees the site exactly as today. Test payments are labelled [TEST], never earn referral commission.
- Zoho is connected with a secret setup link: `https://getshortlisted.in/api/zoho/connect?key=<SETUP_KEY>` (Nishit opens it,
  logs in to Zoho as the owner, clicks Accept). Cloudflare Access for /admin/ can be set up later.
- Go live for everyone = one commit by Claude: `PAYMENTS_ENABLED: "1"` (wrangler.jsonc) + `paymentsLive: true`
  (site/config.mjs, switches all website wording via site/copy.mjs).
- Live test checklist (each ₹1): UPI success · UPI cancelled/declined then retry · card success · close the tab right after paying
  (webhook confirms) · open checkout and abandon, pay later from the email link · "I don't know my password" · Done-For-You plan ·
  mobile + desktop · back button / refresh on the return page (no double charge, one PAID email).

## Setup (owner, one time)
### A. Zoho (Nishit = Zoho Payments owner/admin)
1. Email **support@zohopayments.com**: "Please enable Zoho Payments Sandbox for our account (org ID shown in our dashboard URL). We are integrating hosted checkout on getshortlisted.in." → sandbox portal: https://paymentssandbox.zoho.in
2. In the **sandbox** portal: Settings → Account Details → copy **Account ID**.
3. Settings → Developer Space → **Signing Key** (create) → copy. Settings → Developer Space → **Webhooks** → add
   `https://getshortlisted.in/api/zoho/webhook`, events payment succeeded + failed → copy the **webhook signing key**.
4. https://api-console.zoho.in/add?client_type=ORG → Client name "GetShortlisted", Homepage `https://getshortlisted.in`,
   Redirect URI `https://getshortlisted.in/api/zoho/callback` → Create → copy **Client ID** and **Client Secret**.

### B. Cloudflare Access (protects /admin/)
Zero Trust → Access → Applications → Add → Self-hosted: domain `getshortlisted.in`, paths `admin` and `api/admin`
(and `api/zoho/connect`); policy "Allow" → emails: Akash + Nishit (one-time PIN login). Copy the **Application Audience (AUD) tag**
and your **team domain** (`<team>.cloudflareaccess.com`).

### C. Cloudflare secrets (Workers & Pages → getrecruitercalls → Settings → Variables and Secrets → Add → type Secret)
| Name | Value |
|---|---|
| `APP_SECRET` | random 48+ characters (generate: see below) |
| `ZOHO_ACCOUNT_ID` | from A2 |
| `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET` | from A4 |
| `ZOHO_SIGNING_KEY` | from A3 |
| `ZOHO_WEBHOOK_KEY` | from A3 |
| `ADMIN_EMAILS` | `akash@…,nishit@…` (same as the Access policy) |
| `ACCESS_TEAM_DOMAIN` | `<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | AUD tag from B |

Generate `APP_SECRET` in PowerShell (copies to clipboard): `-join ((1..48) | % { [char](Get-Random -Min 97 -Max 123) }) | Set-Clipboard`
**Never change `APP_SECRET` later**: stored passwords and links depend on it.

### D. Switch on (Claude does this commit)
`PAYMENTS_ENABLED: "1"`, `ZOHO_ENV: "sandbox"` → deploy → Nishit opens `/admin/` → **Connect Zoho** → Accept (stores the refresh token, encrypted).
Test in sandbox (test cards below) → then `ZOHO_ENV: "live"`, repeat A2–A4 with the LIVE portal values, Connect Zoho again, one real ₹ payment.

Sandbox test data: Visa 4111 1111 1111 1111 (any future expiry, any CVV; cardholder name "Failure" = failed payment),
net banking "Success Test Bank" / "Failure Test Bank", UPI ≤ ₹500 succeeds, ₹501–1,000 fails.

## Before going LIVE (copy + legal), Claude will update
- Form hint, home ticks, FAQs, Contact, About, Terms 3A: "password only after payment, on a secure encrypted page" (today they say WhatsApp).
- Privacy Policy: Zoho Payments as payment processor; encrypted storage + deletion of Naukri login details.
- Contact FAQ "Do I pay now?" → yes, securely after the form.

## Tests
- `npm run test:unit`: signatures, encryption, tokens, Access JWT, Zoho response parsing (23 tests).
- `npm run test:payments`: full flow against the local fake Zoho (59 checks): success, failure + retry, pending + webhook,
  amount tampering, forged return URL, bad webhook signatures, idempotency, referral commission, welcome page,
  encryption at rest, admin reveal/log/complete, emails (paid once per inbox, password never emailed), cleanup cron.
  Needs `npm run dev` (with `--test-scheduled`) and a cleared local DB.
- `npm test`: whole site (85 checks).
- `npm run test:security`: VAPT attack checks (34): lead hijack, partner lookup, admin forgery, oversized bodies, forged
  payments, injection, locked endpoints, CSP + security.txt. Run on a cleared local DB.
