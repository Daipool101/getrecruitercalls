// Wording that changes when online payments go live for everyone (SITE.paymentsLive in config.mjs).
// OFF (today): plan confirmed on WhatsApp, payment details shared there, password asked on WhatsApp.
// ON:  pay securely online right after the form (Zoho Payments), then share the Naukri login on a private page.
// Flip SITE.paymentsLive together with PAYMENTS_ENABLED "1" in wrangler.jsonc (one commit), never separately.
import { SITE, PLANS, inr } from "./config.mjs";

const [MAKEOVER, DFY] = PLANS;
const L = !!SITE.paymentsLive;

export const COPY = {
  // Lead form hint under "Naukri login email or mobile"
  formLock: L
    ? "Naukri profiles have no shareable link, so we update yours from inside your account. <b>Don’t type your password here.</b> After payment you’ll get a private page to share it."
    : "Naukri profiles have no shareable link, so we update yours from inside your account. <b>Never type your password here.</b> We ask for it only on WhatsApp, after you choose a plan.",
  // Note under the pricing cards
  plansNote: L
    ? "Fill the form and pay securely by UPI (Google Pay, PhonePe, Paytm), debit/credit card or net banking. We start within 24 hours. Results depend on your experience, skills and the job market, so no honest service can guarantee a job."
    : "Fill the form and we’ll confirm your plan on WhatsApp within 24 hours, before you pay. Results depend on your experience, skills and the job market, so no honest service can guarantee a job.",
  // Home: ticks next to the form
  tickPay: L ? "Pay securely by UPI, card or net banking" : "Plan confirmed on WhatsApp before you pay",
  tickPassword: L ? "Your Naukri password is never typed in this form" : "Your Naukri password is never typed on this website",
  // Home FAQ: price
  priceFaqEnd: L ? "You pay securely by UPI, card or net banking right after the form." : "We confirm everything with you on WhatsApp before you pay.",
  // Home + services FAQ: why we need the login
  loginFaq: L
    ? "<p>Naukri profiles don’t have a shareable public link, so we update yours from inside your account. The form asks only for your Naukri login email or mobile. After you pay, you get a private page to share your password (or tell us you don’t know it and we’ll help on WhatsApp). It is shared only with our two-person team, and we recommend you change it once we’re done.</p>"
    : "<p>Naukri profiles don’t have a shareable public link. On the form we ask only for your Naukri login email or mobile. <b>We never ask for your password on this website.</b> We ask for it privately on WhatsApp after you choose a plan, and we recommend you change it once we’re done.</p>",
  servicesLoginFaq: L
    ? "<p>Yes, to update your profile for you. Naukri profiles have no shareable link. The form asks only for your Naukri login email or mobile. After you pay, you get a private page to share your password, shared only with our two-person team. Change it once we’re done if you like.</p>"
    : "<p>Yes, to update your profile for you. Naukri profiles have no shareable link. The form asks only for your Naukri login email or mobile. <b>We never ask for your password on this website</b>; we ask for it privately on WhatsApp after you choose a plan. Change it once we’re done if you like.</p>",
  servicesPriceEnd: L ? "You pay securely online right after the form." : "We confirm everything on WhatsApp before you pay.",
  // Naukri profile optimization page: step 2
  stepTwoTitle: L ? "You pay securely" : "We confirm on WhatsApp",
  stepTwoText: L ? "Pay by UPI, card or net banking right after the form. Then share your Naukri login on a private page." : "Within 24 hours we confirm your target role, cities and plan, and share payment details.",
  // Pricing page FAQs + steps
  afterFormFaq: L
    ? "<p>You pay securely right away by UPI, card or net banking. Then you share your Naukri login on a private page, and we message you on WhatsApp within 24 hours to start.</p>"
    : "<p>We message you on WhatsApp within 24 hours to confirm your plan, target role and city, and share the payment details. Work starts once payment is received.</p>",
  howPayFaq: L
    ? "<p>Online, through Zoho Payments’ secure page, by UPI (Google Pay, PhonePe, Paytm, BHIM and more), debit/credit card or net banking. You get a receipt by email.</p>"
    : "<p>We share the payment details on WhatsApp after confirming your plan. Work starts once payment is received.</p>",
  pricingStep1: L ? ["You pay securely", "Right after the form, by UPI, card or net banking. Zoho Payments emails your receipt."] : ["We message you on WhatsApp within 24 hours", "We confirm your plan, target role and cities, and answer your questions."],
  pricingStep2: L ? ["You share your Naukri login", "On a private page right after payment. Not sure of your password? We’ll help on WhatsApp."] : ["You pay", "We share the payment details on WhatsApp. Work starts once payment is received."],
  // Contact page
  payNowFaq: L
    ? "<p>Yes. After the form you go to Zoho Payments’ secure page and pay by UPI (Google Pay, PhonePe, Paytm and more), card or net banking. Work starts once payment is received.</p>"
    : "<p>No. Filling the form doesn’t charge anything. We first confirm your plan, target role and cities on WhatsApp, then share the payment details. Work starts once payment is received.</p>",
  safeFaq: L
    ? "<p>Yes. We use your details only to provide the service and never sell them. Your Naukri password is never typed in the main form; after payment you share it on a private page, only with our two-person team. See our <a href=\"/privacy-policy/\">Privacy Policy</a>.</p>"
    : "<p>Yes. We use your details only to provide the service, never sell them, and never ask for your password on this website. See our <a href=\"/privacy-policy/\">Privacy Policy</a>.</p>",
  contactSafe: L
    ? "We use your details only to provide our service. Your Naukri password is never typed in the main form: after payment you share it on a private page, only with our two-person team. We never sell your data."
    : "We use your details only to provide our service. Your Naukri password is <b>never</b> typed on this website. We ask for it privately on WhatsApp after you choose a plan. We never sell your data.",
  // FAQ page (company.mjs)
  collectFaq: L
    ? "<p>Your name, WhatsApp number, email, your resume (PDF or Word upload), your Naukri login email or mobile, your experience and the role you are targeting. After payment, your Naukri password on a private page (optional: you can tell us you don’t know it).</p>"
    : "<p>Your name, WhatsApp number, email, your resume (PDF or Word upload) and/or your Naukri login email or mobile, your experience and the role you are targeting. That’s it. No password on the website.</p>",
  passwordFaq: L
    ? "<p>Only after you pay, on a private page, and it is shared only with our two-person team. We use it only to update your profile and apply to jobs you agreed to, delete it when the work is done, and recommend changing your password then.</p>"
    : "<p>We only ask for your password privately on WhatsApp after you choose a plan, use it only to update your profile and apply to jobs you agreed to, and never store it on this website. We recommend changing your password once the work is done.</p>",
  // Privacy policy paragraph
  privacyPassword: L
    ? "<p>Our main form does <strong>not</strong> ask for your Naukri password, bank details or government ID numbers. Payments are processed by <strong>Zoho Payments</strong>; we never see or store your card, bank or UPI details. If you choose a plan where we update your profile or apply to jobs for you, after payment you can share your Naukri login and password on a private page. It is shared only with our two-person team (including by email to our team’s inboxes), stored encrypted, used only for the work you agreed to, and deleted after the work ends. You can change your password at any time.</p>"
    : "<p>Our website does <strong>not</strong> ask for or store your Naukri password, bank details or government ID numbers. If you choose a plan where we update your profile or apply to jobs for you, we ask for your Naukri password privately on WhatsApp, use it only for the work you agreed to, and do not keep it after the work ends. You can change your password at any time.</p>",
  // Terms 3A + responsibilities
  terms3a: L
    ? "<p>For plans where we update your profile or apply to jobs for you, you authorise us to log in to your Naukri account for that purpose only. You share your password after payment on our private page (never in the main form), we act only within the role, location and salary preferences agreed with you, and you can withdraw this permission at any time by changing your password. We recommend changing your password once the Services end.</p>"
    : "<p>For plans where we update your profile or apply to jobs for you, you authorise us to log in to your Naukri account for that purpose only. You share your password privately (never through our website form), we act only within the role, location and salary preferences agreed with you, and you can withdraw this permission at any time by changing your password. We recommend changing your password once the Services end.</p>",
  termsNever: L ? "Never enter passwords in our main form. Share account access only in the way described in section 3A." : "Never enter passwords in our website form. Share account access only in the way described in section 3A.",
};

void MAKEOVER; void DFY; void inr;
