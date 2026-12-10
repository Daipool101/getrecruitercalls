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
    <p class="lead">No money was taken. If it was, your bank reverses it automatically within 5 to 7 working days. You can try again with any UPI app.</p>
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
    <div class="field">
      <label for="w-login">Naukri login email or mobile</label>
      <input id="w-login" name="login" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="120" required placeholder="The email / mobile you use on Naukri">
    </div>
    <div class="field" data-pass-field>
      <label for="w-pass">Naukri password</label>
      <div class="pass-wrap">
        <input id="w-pass" name="password" type="password" autocomplete="new-password" maxlength="200">
        <button type="button" class="pass-toggle" data-pass-toggle aria-controls="w-pass">Show</button>
      </div>
    </div>
    <label class="consent"><input type="checkbox" name="no_password" data-no-pass><span>I don’t know / don’t remember my password</span></label>
    <p class="hint" data-no-pass-note hidden>No problem. We’ll contact you on WhatsApp to set it up together.</p>
    <p class="hint lock">Shared only with our two-person team. Please change your password once we finish your work.</p>
    <label class="consent"><input type="checkbox" name="consent" required><span>I agree to the <a href="/terms/" target="_blank" rel="noopener">Terms</a> and allow ${SITE.name} to log in to my Naukri account to work on my profile.</span></label>
    <button class="btn btn-gold btn-block" type="submit">Submit</button>
    <p class="form-status" role="status" aria-live="polite"></p>
  </form>
</div></section>

<section class="section" data-w="done" hidden><div class="wrap narrow">
  <div class="card done-card">
    <h2>All set. We’re on it! ✅</h2>
    <p>We’ve received your details. We’ll message you on WhatsApp within 24 hours with your timeline.</p>
    <h3>What to do while we work</h3>
    <ol>
      <li>Keep your phone handy: Naukri may send you an OTP when we first log in.</li>
      <li>Don’t change your Naukri password until we tell you we’re done.</li>
      <li>Answer recruiter calls and reply to messages within a few hours.</li>
      <li>Tell us on WhatsApp about every interview. We’ll help you prepare.</li>
    </ol>
    <p class="note-small">Your payment receipt has been emailed to you by Zoho Payments.</p>
    <p>${waButton({ from: "welcome-done", label: "Chat with us on WhatsApp" })}</p>
  </div>
</div></section>`,
};

/* ---------------- /admin/ : Cloudflare Access or email-code sign-in (the data comes from /api/admin/*) ---------------- */
const admin = {
  ...priv,
  path: "/admin/",
  title: "Admin",
  description: "Private admin page.",
  body: `
<section class="section"><div class="wrap" data-page="admin">
  <div class="card admin-login" data-admin-login hidden>
    <h1>Admin sign-in</h1>
    <p class="note-small">Enter your admin email. We’ll email you a 6-digit code.</p>
    <form data-login-email novalidate>
      <label for="adm-email">Email</label>
      <input id="adm-email" name="email" type="email" autocomplete="email" required placeholder="you@gmail.com">
      <button class="btn btn-gold btn-block" type="submit">Send code</button>
    </form>
    <form data-login-code novalidate hidden>
      <label for="adm-code">6-digit code</label>
      <input id="adm-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required placeholder="123456">
      <button class="btn btn-gold btn-block" type="submit">Sign in</button>
      <button class="btn btn-sm btn-outline" type="button" data-login-back>Use a different email / new code</button>
    </form>
    <p class="form-status" data-login-status role="status"></p>
  </div>
  <div data-admin-main hidden>
  <div class="admin-head">
    <h1>Paid clients</h1>
    <p class="admin-meta" data-admin-meta>Loading…</p>
    <p><a class="btn btn-outline btn-sm" href="/api/zoho/connect">Connect Zoho</a> <button class="btn btn-outline btn-sm" type="button" data-admin-logout>Sign out</button></p>
  </div>
  <p class="form-status err" data-admin-error hidden></p>
  <div class="admin-list" data-admin-list></div>

  <div class="admin-head admin-partners-head" id="partners">
    <h2>Referral partners</h2>
    <p class="admin-meta" data-partners-meta>Loading…</p>
  </div>
  <p class="note-small">Everyone earns 20% by default. To give someone a different rate (e.g. 30% for an influencer), change the number and press <b>Save rate</b>. The new rate counts from now: friends who haven’t paid yet move to it; amounts already earned or paid out never change. After you send a partner their money on UPI, press <b>Mark as paid</b>.</p>
  <input class="admin-search" type="search" placeholder="Search name, code or mobile" aria-label="Search partners" data-partners-search>
  <div class="admin-list" data-partners-list></div>
  </div>
</div></section>`,
};

export default [payment, welcome, admin];
