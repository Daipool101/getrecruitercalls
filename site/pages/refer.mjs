import { faqList, faqSchema, breadcrumbSchema, breadcrumbs, esc, waButton } from "../layout.mjs";
import { SITE, PLANS, inr, REFERRAL_PERCENT, REFERRAL_DISCOUNT } from "../config.mjs";

const earn = (p) => Math.round((p.price * REFERRAL_PERCENT) / 100);
const friendOff = PLANS.map((p) => `<b>${inr(REFERRAL_DISCOUNT[p.id])} off</b> ${esc(p.name)}`).join(" or ");

const FAQS = [
  { q: "How much do I earn?", a: `<p>${REFERRAL_PERCENT}% of the plan your friend buys: ${PLANS.map((p) => `<b>${inr(earn(p))}</b> on ${esc(p.name)} (${inr(p.price)})`).join(" and ")}. No limit on how many people you refer.</p>` },
  { q: "Does my friend get a discount?", a: `<p>Yes. With your code your friend gets ${friendOff}. You still earn ${REFERRAL_PERCENT}% of the full plan price.</p>` },
  { q: "When and how do I get paid?", a: "<p>After your friend pays for their plan, we send your share to the UPI number you give us. We’ll message you on WhatsApp when it’s sent.</p>" },
  { q: "What is my referral code?", a: "<p>The first 3 letters of your name plus a few numbers, for example <b>ABC123</b>, made just for you, plus your own share link. Your friend opens your link and the code fills in automatically, or types it in the “Referred by” box. Small or capital letters both work.</p>" },
  { q: "I forgot my code. What do I do?", a: "<p>Fill this form again with the same mobile number and email you joined with, and we’ll show your existing code.</p>" },
  { q: "Can I use my own code?", a: "<p>No. Referrals only count for other people. If you want our service yourself, just sign up normally.</p>" },
  { q: "Who should I refer?", a: "<p>Anyone on Naukri who isn’t getting recruiter calls: friends, colleagues, juniors from college, people on notice period or after a layoff.</p>" },
];

const crumbs = [{ name: "Home", path: "/" }, { name: "Refer & Earn", path: "/refer/" }];

export default {
  path: "/refer/",
  title: `Refer & Earn ${REFERRAL_PERCENT}%: GetShortlisted Referral Programme`,
  description: `Refer friends who aren’t getting calls on Naukri and earn ${REFERRAL_PERCENT}%: ${PLANS.map((p) => inr(earn(p))).join(" or ")} per referral, paid to your UPI.`,
  keywords: "refer and earn, referral programme india, earn money referring friends, naukri profile referral, getshortlisted referral",
  priority: 0.7,
  schema: [
    breadcrumbSchema(crumbs),
    { "@type": "WebPage", name: `Refer & Earn ${REFERRAL_PERCENT}%`, url: `${SITE.url}/refer/`, about: { "@id": `${SITE.url}/#organization` } },
    faqSchema(FAQS),
  ],
  body: `
<section class="page-hero">
  <div class="wrap">
    ${breadcrumbs(crumbs)}
    <span class="eyebrow">Refer & Earn</span>
    <h1>Refer a friend. Earn ${REFERRAL_PERCENT}%.</h1>
    <p class="lead ref-lead"><b>Help a friend. Earn up to ${inr(Math.max(...PLANS.map(earn)))}.</b></p>
    <p class="lead">Know someone struggling to get recruiter calls? Refer them to GetShortlisted and earn ${REFERRAL_PERCENT}% on every successful referral, paid directly to you via UPI.</p>
    <p class="lead">Your friends save too: ${friendOff}.</p>
    <p class="lead"><b>Unlimited referrals. No earning limits.</b></p>
  </div>
</section>

<section class="section">
  <div class="wrap split">
    <div>
      <span class="kicker">How it works</span>
      <h2 class="mt-0">3 steps. No limit.</h2>
      <ol class="ref-steps">
        <li><b>Get your code</b><span>Fill the form. You instantly get your code, like <code>ABC123</code>, and your share link.</span></li>
        <li><b>Share it</b><span>Send your link on WhatsApp. Friends who open it are tagged to you automatically and get ${friendOff}.</span></li>
        <li><b>Get paid</b><span>When your friend pays for a plan, you get ${REFERRAL_PERCENT}% via UPI.</span></li>
      </ol>
      <div class="earn-cards">
        ${PLANS.map((p) => `<div class="earn-card"><span>${esc(p.name)} · ${inr(p.price)}</span><b>You earn ${inr(earn(p))}</b></div>`).join("")}
      </div>
    </div>

    <div id="join">
      <div class="ref-check-toggle"><button type="button" class="link-btn" data-ref-check-open>Already a partner? Check my referrals</button></div>
      <form class="lead-form ref-check" action="/api/referrer/stats" method="post" novalidate data-ref-check hidden>
        <div class="form-head">
          <h2 class="form-title">Check my referrals</h2>
          <p class="form-sub">Use the mobile number and email you joined with.</p>
        </div>
        <div class="field-row">
          <div class="field"><label for="rc-phone">Mobile</label><input id="rc-phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="15" placeholder="98XXXXXXXX"></div>
          <div class="field"><label for="rc-email">Email</label><input id="rc-email" name="email" type="email" autocomplete="email" maxlength="120" placeholder="you@email.com"></div>
        </div>
        <button class="btn btn-dark btn-block" type="submit">Show my dashboard</button>
        <p class="form-status" role="status" aria-live="polite"></p>
        <button type="button" class="link-btn" data-ref-check-close>New here? Get a referral code instead</button>
      </form>
      <form class="lead-form ref-form" action="/api/referrer" method="post" novalidate data-ref-form>
        <div class="form-head">
          <h2 class="form-title">Get my referral code</h2>
          <p class="form-sub">Takes 30 seconds. Your code appears instantly.</p>
        </div>
        <div class="field">
          <label for="rf-name">Full name</label>
          <input id="rf-name" name="name" type="text" autocomplete="name" required minlength="2" maxlength="80" placeholder="e.g. John Mathew">
        </div>
        <div class="field">
          <label for="rf-phone">Mobile (WhatsApp)</label>
          <input id="rf-phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" required maxlength="15" placeholder="98XXXXXXXX">
        </div>
        <label class="check"><input type="checkbox" name="upi_same" value="1" checked data-upi-same> My UPI number is the same as my mobile</label>
        <div class="field" data-upi-field hidden>
          <label for="rf-upi">UPI mobile number</label>
          <input id="rf-upi" name="upi_phone" type="tel" inputmode="tel" maxlength="15" placeholder="Number linked to your UPI">
        </div>
        <div class="field">
          <label for="rf-email">Email</label>
          <input id="rf-email" name="email" type="email" autocomplete="email" required maxlength="120" placeholder="you@email.com">
        </div>
        <div class="hp" aria-hidden="true"><label for="rf-cw">Company website</label><input id="rf-cw" name="company_website" type="text" tabindex="-1" autocomplete="off"></div>
        ${SITE.turnstileSiteKey ? `<div class="cf-turnstile" data-sitekey="${esc(SITE.turnstileSiteKey)}" data-size="flexible" data-appearance="interaction-only"></div>` : ""}
        <button class="btn btn-gold btn-block btn-shine" type="submit">Get my referral code</button>
        <p class="form-status" role="status" aria-live="polite"></p>
        <p class="form-legal">By joining you agree to the <a href="/terms/#referral">referral terms</a> and our <a href="/privacy-policy/">Privacy Policy</a>.</p>
      </form>

      <div class="lead-form ref-done" data-ref-done hidden>
        <div class="form-head">
          <span class="plan-tag">You’re in</span>
          <h2 class="form-title" data-ref-hello>Your referral code</h2>
          <p class="form-sub">Share it with friends. Take a screenshot so you don’t lose it.</p>
        </div>
        <div class="ref-code" data-ref-code>CODE</div>
        <div class="ref-link"><input type="text" readonly data-ref-link aria-label="Your share link"><button class="btn btn-dark btn-sm" type="button" data-ref-copy>Copy</button></div>
        <a class="btn btn-wa btn-block" href="#" target="_blank" rel="noopener" data-ref-share>Share on WhatsApp</a>
        <p class="form-sub" data-ref-existing hidden>This mobile number already has a code (one code per mobile number). Here it is.</p>
        <div class="ref-dash" data-ref-dash hidden>
          <h3>Your referrals</h3>
          <p class="ref-rate" data-stat-rate hidden></p>
          <div class="ref-stats">
            <div><b data-stat="referred">0</b><span>Friends referred</span></div>
            <div><b data-stat="paid_clients">0</b><span>Became paying clients</span></div>
            <div><b data-stat="earned_inr">₹0</b><span>You’ve earned</span></div>
            <div><b data-stat="paid_out_inr">₹0</b><span>Paid to you</span></div>
          </div>
          <p class="ref-due" data-stat-due hidden></p>
          <div class="ref-table-wrap" data-ref-table-wrap hidden>
            <table class="ref-table">
              <thead><tr><th>Date</th><th>Friend</th><th>Status</th><th>You earn</th></tr></thead>
              <tbody data-ref-rows></tbody>
            </table>
          </div>
          <p class="form-sub" data-ref-empty>No referrals yet. Share your link to get started.</p>
          <p class="hint">You earn when your friend pays for a plan. Updated as we confirm payments.</p>
        </div>
      </div>
    </div>
  </div>
</section>

<section class="section section-sand">
  <div class="wrap">
    <div class="section-head center"><span class="kicker">FAQ</span><h2>Referral questions</h2></div>
    ${faqList(FAQS)}
    <p class="center faq-more">More questions? ${waButton({ from: "refer", label: "Ask us on WhatsApp", cls: "wa-link" })}</p>
  </div>
</section>`,
};
