// Private pages for the payment flow. Not in the sitemap, noindex, blocked in robots.txt, no Google Analytics,
// and the secure token is moved out of the address bar as soon as the page opens (layout.mjs → privatePage).
import { waButton } from "../layout.mjs";
import { SITE } from "../config.mjs";

const priv = { noindex: true, privatePage: true, scripts: ["/js/secure.js"] };

/* ---------------- /payment/ : failed, pending, error ---------------- */
const payment = {
  ...priv,
  path: "/payment/",
  title: "Payment status",
  description: "Your GetShortlisted payment status.",
  body: `
<section class="page-hero"><div class="wrap narrow" data-page="payment">
  <div data-st="pending" hidden>
    <span class="eyebrow">Checking your payment</span>
    <h1>Confirming your payment…</h1>
    <p class="lead">This usually takes a few seconds. Please keep this page open. If money left your account, it is safe: we’ll confirm it automatically.</p>
    <p class="pay-spinner" aria-hidden="true"></p>
  </div>
  <div data-st="failed" hidden>
    <span class="eyebrow">Payment not completed</span>
    <h1>Your payment didn’t go through</h1>
    <p class="lead">No money was taken. If it was, your bank reverses it automatically within 5 to 7 working days. You can try again with UPI, card or net banking.</p>
    <p><a class="btn btn-gold btn-lg" href="/contact/" data-retry>Try again</a></p>
  </div>
  <div data-st="error" hidden>
    <span class="eyebrow">Something went wrong</span>
    <h1>We couldn’t open the payment page</h1>
    <p class="lead">This is on our side, not yours. Please try again in a minute, or message us on WhatsApp and we’ll send you a payment link.</p>
    <p><a class="btn btn-gold btn-lg" href="/contact/" data-retry>Try again</a></p>
  </div>
  <div data-st="invalid" hidden>
    <span class="eyebrow">Link not valid</span>
    <h1>This payment link isn’t valid</h1>
    <p class="lead">Please message us on WhatsApp and we’ll send you a fresh link.</p>
  </div>
  <div data-st="busy" hidden>
    <span class="eyebrow">Too many attempts</span>
    <h1>Please wait a few minutes</h1>
    <p class="lead">We noticed many payment attempts. Please try again later or message us on WhatsApp.</p>
  </div>
  <p class="pay-help">${waButton({ from: "payment", label: "Message us on WhatsApp" })}</p>
</div></section>`,
};

/* ---------------- /welcome/ : after payment, share Naukri details ---------------- */
const welcome = {
  ...priv,
  path: "/welcome/",
  title: "Welcome to GetShortlisted",
  description: "Payment received. Share your Naukri details securely.",
  body: `
<section class="page-hero"><div class="wrap narrow" data-page="welcome">
  <div data-w="loading"><h1>Opening your secure page…</h1></div>
  <div data-w="invalid" hidden>
    <span class="eyebrow">Link not valid</span>
    <h1>This link isn’t valid</h1>
    <p class="lead">If you have paid, don’t worry. Message us on WhatsApp and we’ll help you right away.</p>
    <p>${waButton({ from: "welcome-invalid", label: "Message us on WhatsApp" })}</p>
  </div>
  <div data-w="ready" hidden>
    <span class="eyebrow">Payment received</span>
    <h1>Thank you, <span data-name>there</span>! You’re in. 🎉</h1>
    <p class="lead">Your <b data-plan></b> is confirmed. One last step: share your Naukri login below so we can update your profile for you.</p>
  </div>
</div></section>

<section class="section welcome-section" data-w="form" hidden><div class="wrap narrow">
  <form class="lead-form welcome-form" data-welcome-form novalidate autocomplete="off">
    <div class="form-head">
      <h2 class="form-title">Your Naukri login</h2>
      <p class="form-sub" data-resubmit hidden>We already have your details. Change anything below and save again.</p>
    </div>
    <div class="secure-note">
      <b>How we protect it</b>
      <ul>
        <li>Encrypted the moment you save it. Never sent by email.</li>
        <li>Only our two-person team can open it, and every view is logged.</li>
        <li>Deleted 30 days after we finish your work. Change your password then.</li>
      </ul>
    </div>
    <div class="field">
      <label for="w-login">Naukri login email or mobile</label>
      <input id="w-login" name="login" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="120" required placeholder="The email / mobile you use on Naukri">
    </div>
    <div class="field">
      <label for="w-pass">Naukri password</label>
      <div class="pass-wrap">
        <input id="w-pass" name="password" type="password" autocomplete="new-password" maxlength="200" required>
        <button type="button" class="pass-toggle" data-pass-toggle aria-controls="w-pass">Show</button>
      </div>
    </div>
    <div class="field">
      <label for="w-otp">Mobile that gets Naukri OTPs</label>
      <input id="w-otp" name="otp_phone" type="tel" inputmode="tel" maxlength="20" placeholder="We may need an OTP once when we log in">
    </div>
    <div class="field-row">
      <div class="field">
        <label for="w-cities">Preferred job cities</label>
        <input id="w-cities" name="cities" type="text" maxlength="200" placeholder="e.g. Mumbai, Pune, Remote">
      </div>
      <div class="field">
        <label for="w-notice">Notice period</label>
        <select id="w-notice" name="notice">
          <option value="">Select</option><option>Immediate joiner</option><option>Serving notice</option><option>15 days</option><option>30 days</option><option>60 days</option><option>90 days</option>
        </select>
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label for="w-cctc">Current CTC <span class="opt">(optional)</span></label>
        <input id="w-cctc" name="current_ctc" type="text" maxlength="40" placeholder="e.g. 6.5 LPA">
      </div>
      <div class="field">
        <label for="w-ectc">Expected CTC <span class="opt">(optional)</span></label>
        <input id="w-ectc" name="expected_ctc" type="text" maxlength="40" placeholder="e.g. 9 LPA">
      </div>
    </div>
    <div class="field">
      <label for="w-notes">Anything we should know? <span class="opt">(optional)</span></label>
      <textarea id="w-notes" name="notes" rows="3" maxlength="1000" placeholder="Companies to avoid, roles you don’t want, best time to call…"></textarea>
    </div>
    <label class="consent"><input type="checkbox" name="consent" required> I allow ${SITE.name} to log in to my Naukri account only to update my profile and, on the Done-For-You plan, apply to jobs we agree on. I can change my password anytime to stop access.</label>
    <button class="btn btn-gold btn-block" type="submit">Save securely</button>
    <p class="form-status" role="status" aria-live="polite"></p>
  </form>
</div></section>

<section class="section" data-w="done" hidden><div class="wrap narrow">
  <div class="card done-card">
    <h2>All set. We’re on it! ✅</h2>
    <p>We’ve received your Naukri details. We’ll message you on WhatsApp within 24 hours with your timeline.</p>
    <h3>What to do while we work</h3>
    <ol>
      <li>Keep your phone handy: Naukri may send an OTP when we first log in.</li>
      <li>Don’t change your Naukri password until we tell you we’re done.</li>
      <li>Answer recruiter calls and reply to messages within a few hours.</li>
      <li>Tell us on WhatsApp about every interview. We’ll help you prepare.</li>
    </ol>
    <p class="note-small">Your payment receipt has been emailed to you by Zoho Payments.</p>
    <p>${waButton({ from: "welcome-done", label: "Chat with us on WhatsApp" })}</p>
  </div>
</div></section>`,
};

/* ---------------- /admin/ : Cloudflare Access protected ---------------- */
const admin = {
  ...priv,
  path: "/admin/",
  title: "Admin",
  description: "Private admin page.",
  body: `
<section class="section"><div class="wrap" data-page="admin">
  <div class="admin-head">
    <h1>Paid clients</h1>
    <p class="admin-meta" data-admin-meta>Loading…</p>
    <p><a class="btn btn-outline btn-sm" href="/api/zoho/connect">Connect Zoho</a></p>
  </div>
  <p class="form-status err" data-admin-error hidden></p>
  <div class="admin-list" data-admin-list></div>
</div></section>`,
};

export default [payment, welcome, admin];
