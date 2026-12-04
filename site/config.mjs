// Single source of truth for site-wide details. Change here -> rebuild -> every page updates.
export const SITE = {
  name: "GetShortlisted",
  domain: "getshortlisted.in",
  url: "https://getshortlisted.in",
  tagline: "Naukri Profile & Resume Optimization",
  description:
    "Not getting calls from Naukri? GetShortlisted optimizes your Naukri profile and resume with the right keywords, headline and ATS-friendly format so recruiters find you and call you.",
  // Public contact address. Create it in Cloudflare Email Routing (forward to your Gmail).
  email: "contact@getshortlisted.in",
  country: "India",
  // Shown on Contact, About and footer, and in the Organization schema (local SEO).
  city: "Mumbai",
  region: "Maharashtra",
  location: "Mumbai, Maharashtra, India",
  founders: ["Akash Jaiswal", "Sahil"],
  locale: "en_IN",
  // Online payments live for EVERY visitor? Switches the site wording (site/copy.mjs). Flip together with
  // PAYMENTS_ENABLED "1" in wrangler.jsonc. While testing (PAYMENTS_ENABLED "test") keep this false.
  paymentsLive: false,
  themeColor: "#1F48D1",
  ogImage: "/img/share-blue.jpg",
  // Add real profile URLs when you have them (used in schema "sameAs" + footer). Leave empty to hide.
  social: {
    linkedin: "",
    instagram: "",
    youtube: "",
  },
  // Cloudflare Turnstile (free, invisible bot check on the form). Paste the PUBLIC site key here.
  // The matching secret goes in Cloudflare → Worker → Settings → Variables as TURNSTILE_SECRET (encrypted).
  // Leave empty to switch the check off.
  turnstileSiteKey: "",
  // Google Analytics 4 Measurement ID (looks like "G-XXXXXXXXXX"). Empty = GA4 off.
  // Cloudflare Web Analytics needs no code: enable it in the Cloudflare dashboard.
  ga4Id: "G-KSH5F3G8KW",
  // Used for "dateModified" in schema + sitemap lastmod. Update when you change content.
  updated: "2026-11-23",
};

// Plans shown on the home page, /pricing/ and in the form. `id` is what the form submits.
// The WhatsApp number is NOT stored here (kept as the WHATSAPP_NUMBER secret in Cloudflare).
export const PLANS = [
  {
    id: "makeover",
    name: "Profile Makeover",
    price: 5999,
    tag: "We fix it. You apply.",
    pitch: "We optimize your Naukri profile and resume so recruiters find you. Then we hand everything over to you.",
    url: "/naukri-profile-optimization/",
    features: [
      "Recruiter-keyword research for your role & city",
      "Naukri resume headline, key skills & profile summary rewritten",
      "Employment, projects & career preferences fixed",
      "ATS-friendly resume (PDF + Word)",
      "Optimized Naukri profile, updated & handed over to you",
    ],
  },
  {
    id: "done-for-you",
    name: "Done-For-You Job Search",
    price: 8999,
    tag: "Hands-free",
    featured: true,
    pitch: "We take over your Naukri job search for 1 month: profile, resume and applications. You just pick up recruiter calls.",
    term: "1 month of job applications",
    url: "/naukri-job-application-service/",
    features: [
      "Everything in Profile Makeover",
      "We manage your Naukri profile and keep it active",
      "We apply to relevant jobs according to your profile, for 1 month",
      "Resume tuned for the roles we apply to",
      "You only attend recruiter calls & interviews",
    ],
  },
];
// Referral partners earn this % of the plan their friend buys (keep in sync with src/referral.js → REFERRAL_RATE).
export const REFERRAL_PERCENT = 20;
// Friend's discount on a verified referral code (keep in sync with src/referral.js → REFERRAL_DISCOUNT).
export const REFERRAL_DISCOUNT = { makeover: 200, "done-for-you": 300 };

export const inr = (n) => "₹" + Number(n).toLocaleString("en-IN");

export const NAV = [
  { href: "/pricing/", label: "Pricing" },
  { href: "/naukri-profile-optimization/", label: "Naukri Profile" },
  { href: "/naukri-job-application-service/", label: "We Apply For You" },
  { href: "/refer/", label: "Refer & Earn 20%" },
  { href: "/faq/", label: "FAQ" },
];

export const EXPERIENCE_OPTIONS = ["Fresher (0-1 yr)", "1-3 yrs", "3-6 yrs", "6-10 yrs", "10-15 yrs", "15+ yrs"];
