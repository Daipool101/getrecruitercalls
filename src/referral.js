/**
 * Referral programme - pure helpers (no Cloudflare imports, so they are unit-testable with plain Node).
 *
 * Rules
 *  - New partners (since 3 Dec 2026) get "first 3 letters of their name + 3 random digits", e.g. AKA736, NIS628
 *    (referralCode). Digits are 2-9 only (no 0/1 vs O/I confusion). If a code is taken: try again, then 4 digits
 *    (AKA7362), then 5. Names shorter than 3 letters borrow from the surname; non-Latin names get random letters.
 *  - All older codes keep working: name codes (AKASH, AKASH2) and the random codes used on 2-3 Dec (K7M2Q).
 *  - A lead can type a code OR the partner's full name. We match code first, then exact full name.
 *  - Commission = the partner's rate (default 20%, owner can set e.g. 30% for an influencer on /admin/) of the FULL
 *    plan price, payable only after the referred client pays.
 *  - A partner cannot earn on their own lead (same mobile number) → "self-referral".
 */

export const REFERRAL_RATE = 0.2;
// Per-partner commission rate in whole percent (referrers.commission_pct). Default 20; the owner may set 0-50 on /admin/
// (0 = no commission, e.g. an influencer who only wants a discount for followers, 12 Dec 2026).
export const DEFAULT_RATE_PCT = 20, MIN_RATE_PCT = 0, MAX_RATE_PCT = 50;
/** A partner's rate in %: a stored whole number in range, otherwise the default 20. Empty / missing → 20, never 0. */
export function ratePct(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return DEFAULT_RATE_PCT;
  const n = Number(v);
  return Number.isInteger(n) && n >= MIN_RATE_PCT && n <= MAX_RATE_PCT ? n : DEFAULT_RATE_PCT;
}
// Keep in sync with site/config.mjs → PLANS.
export const PLAN_PRICES = { makeover: 5999, "done-for-you": 8999 };
// Friend's discount when a VERIFIED referral is used (owner's decision 6 Dec 2026). Keep in sync with site/config.mjs.
// Partner commission stays 20% of the FULL plan price (commissionFor), not of the discounted amount.
export const REFERRAL_DISCOUNT = { makeover: 200, "done-for-you": 300 };
// Special friend discount for an influencer (owner's decision 11 Dec 2026): referrers.discount_pct, set on /admin/.
// 0 = the standard fixed amounts above; 1-50 = that % off the FULL plan price (30% → ₹1,800 / ₹2,700 off).
export const MAX_DISCOUNT_PCT = 50;
/** A partner's friend-discount % : a stored whole number 1-50, otherwise 0 (= standard ₹200 / ₹300). */
export function discountPct(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_DISCOUNT_PCT ? n : 0;
}
/** Discount in ₹ for this plan on a verified referral (0 for unknown plans). pct from discountPct; 0 = standard. */
export function discountFor(plan, pct = 0) {
  const price = PLAN_PRICES[plan];
  if (!price) return 0;
  const p = discountPct(pct);
  return p ? Math.round((price * p) / 100) : REFERRAL_DISCOUNT[plan] || 0;
}
/**
 * Limited-time offer (12 Dec 2026): referrers.offer_ends = ISO time (UTC) or NULL (no end). After that moment the
 * partner's code still credits them, but friends get NO discount ("offer has ended"). Owner sets / removes / ends it now
 * on /admin/. Bad stored values count as "no end" only if empty; anything unparseable counts as ended (safe side).
 */
export function offerEnded(endsAt, now = Date.now()) {
  if (endsAt === null || endsAt === undefined || endsAt === "") return false;
  const t = Date.parse(endsAt);
  return !Number.isFinite(t) || now >= t;
}
/** The friend's discount for this partner and plan right now: 0 once their offer has ended. */
export const friendDiscount = (plan, partner, now = Date.now()) =>
  partner && offerEnded(partner.offer_ends, now) ? 0 : discountFor(plan, partner ? partner.discount_pct : 0);
/** { makeover: ₹, "done-for-you": ₹ } for a partner's discount %. */
export const discountsFor = (pct = 0) => Object.fromEntries(Object.keys(PLAN_PRICES).map((p) => [p, discountFor(p, pct)]));
/**
 * A discount the SERVER stored on a lead, checked again before charging: a whole number of rupees, more than 0 and no
 * more than MAX_DISCOUNT_PCT of the plan price. Anything else → 0 (full price). Never trust a browser value.
 */
export function safeDiscount(plan, inr) {
  const price = PLAN_PRICES[plan], n = Number(inr);
  return price && Number.isInteger(n) && n > 0 && n <= Math.round((price * MAX_DISCOUNT_PCT) / 100) ? n : 0;
}

export const SOURCE = {
  ORGANIC: "organic",
  REFERRAL: "referral",
  UNVERIFIED: "referral-unverified",
  SELF: "self-referral",
};

export const SOURCE_LABEL = {
  [SOURCE.ORGANIC]: "Organic",
  [SOURCE.REFERRAL]: "Referral",
  [SOURCE.UNVERIFIED]: "Referral (not verified)",
  [SOURCE.SELF]: "Self-referral (no commission)",
};

/** 10-digit Indian mobile, or "" if invalid. Accepts +91 / 91 / 0 prefixes, spaces and dashes. */
export function localMobile(s) {
  const d = String(s || "").replace(/\D/g, "");
  const local = d.length === 12 && d.startsWith("91") ? d.slice(2) : d.length === 11 && d.startsWith("0") ? d.slice(1) : d;
  return /^[6-9]\d{9}$/.test(local) ? local : "";
}

/** Letters-only first name in capitals, 2-12 chars. Falls back to "REF" (e.g. non-Latin names). */
export function codeBase(name) {
  const first = String(name || "").trim().split(/\s+/)[0] || "";
  const letters = first.normalize("NFKD").replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 12);
  return letters.length >= 2 ? letters : "REF";
}

/** AKASH, AKASH2, AKASH3, … */
export function codeCandidates(name, count = 60) {
  const base = codeBase(name);
  return [base, ...Array.from({ length: count - 1 }, (_, i) => `${base}${i + 2}`)];
}

/** Characters used in new codes: digits 2-9 and consonants without L (no 0/O, 1/I/L confusion, no vowels = no words). */
export const CODE_ALPHABET = "23456789BCDFGHJKMNPQRSTVWXYZ";
export const NEW_CODE_LENGTH = 5;

/** Random 5-character code, e.g. "K7M2Q". Unbiased (rejection sampling) and from a secure random source. */
export function randomCode(length = NEW_CODE_LENGTH, getRandomValues = (a) => crypto.getRandomValues(a)) {
  const n = CODE_ALPHABET.length, limit = 256 - (256 % n);
  let out = "";
  while (out.length < length) {
    for (const b of getRandomValues(new Uint8Array(16))) {
      if (b < limit) out += CODE_ALPHABET[b % n];
      if (out.length === length) break;
    }
  }
  return out;
}

/** True for the 5-character random codes used on 2-3 Dec 2026 (still valid). */
export const isRandomCode = (s) => new RegExp(`^[${CODE_ALPHABET}]{${NEW_CODE_LENGTH}}$`).test(String(s || ""));

const PAD_LETTERS = "BCDFGHJKMNPQRSTVWXYZ";
const CODE_DIGITS = "23456789";
function pick(chars, count, getRandomValues) {
  const n = chars.length, limit = 256 - (256 % n);
  let out = "";
  while (out.length < count) {
    for (const b of getRandomValues(new Uint8Array(16))) {
      if (b < limit) out += chars[b % n];
      if (out.length === count) break;
    }
  }
  return out;
}

/** "Akash Jaiswal" → "AKA"; "Om Prakash" → "OMP"; "Jo" → "JO" + 1 random letter; "अमित" → 3 random letters. */
export function namePrefix(name, getRandomValues = (a) => crypto.getRandomValues(a)) {
  const parts = String(name || "").normalize("NFKD").toUpperCase().replace(/[^A-Z\s]/g, "").split(/\s+/).filter(Boolean);
  const letters = parts.join("").slice(0, 3);
  return letters + (letters.length < 3 ? pick(PAD_LETTERS, 3 - letters.length, getRandomValues) : "");
}

/** Referral code for a new partner: name prefix + random digits, e.g. AKA736 (digits = 3, 4 or 5). */
export function referralCode(name, digits = 3, getRandomValues = (a) => crypto.getRandomValues(a)) {
  return namePrefix(name, getRandomValues) + pick(CODE_DIGITS, digits, getRandomValues);
}

/** True for name + digits codes (AKA736, AKA7362, AKA73621). */
export const isNameDigitCode = (s) => /^[A-Z]{3}[2-9]{3,5}$/.test(String(s || ""));

/**
 * What a visitor typed, if it looks like a referral code → normalised (capitals, no spaces); otherwise "".
 * Accepts current codes ("aka736" → "AKA736"), the 2-3 Dec random codes ("k7m2q") and old name codes ("Akash2").
 */
export function normalizeCode(s) {
  const t = String(s || "").trim().toUpperCase().replace(/\s+/g, "");
  return isNameDigitCode(t) || isRandomCode(t) || /^[A-Z]{2,12}\d{0,3}$/.test(t) ? t : "";
}

/**
 * Custom code the owner gives a partner on /admin/ (e.g. LOKESH for an influencer): 3-12 letters, then up to 3 digits.
 * Returns the code in capitals, or "" if not allowed. Words used by the website itself are refused.
 */
export const RESERVED_CODES = new Set(["API", "ADMIN", "BLOG", "PRICING", "FAQ", "ABOUT", "CONTACT", "REFER", "TERMS", "PRIVACY",
  "PAYMENT", "WELCOME", "THANKYOU", "CSS", "JS", "IMG", "FAVICON", "ROBOTS", "SITEMAP", "LLMS", "TEST", "NULL", "UNDEFINED"]);
export function customCode(s) {
  const t = String(s || "").trim().toUpperCase();
  return /^[A-Z]{3,12}[0-9]{0,3}$/.test(t) && !RESERVED_CODES.has(t) && normalizeCode(t) === t ? t : "";
}
/**
 * Short links: getshortlisted.in/lokesh opens the site with that partner's code filled in. Each one must ALSO be listed
 * in wrangler.jsonc → assets.run_worker_first (a unit test checks this), because only listed paths reach the Worker.
 */
export const SHORT_LINK_CODES = ["LOKESH"];
/** "/lokesh", "/Lokesh/", "/LOKESH" → "LOKESH" if it is a short-link code; otherwise "". */
export function shortLinkCode(pathname) {
  const m = /^\/([A-Za-z0-9]{3,15})\/?$/.exec(String(pathname || ""));
  const c = m ? m[1].toUpperCase() : "";
  return SHORT_LINK_CODES.includes(c) ? c : "";
}

/** Collapse whitespace, strip control characters, cap length. */
export function cleanReferralInput(s) {
  return String(s || "").replace(/[\u0000-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
}

/** The partner's % of the FULL plan price (whole rupees), 0 for unknown plans. 20% → ₹1,200 / ₹1,800; 30% → ₹1,800 / ₹2,700. */
export function commissionFor(plan, pct = DEFAULT_RATE_PCT) {
  const price = PLAN_PRICES[plan];
  return price ? Math.round((price * ratePct(pct)) / 100) : 0;
}

export const inr = (n) => "₹" + Number(n).toLocaleString("en-IN");

/**
 * Decide how a lead is tagged.
 * @param input        what the visitor typed in "Referral code or friend's name" (cleaned)
 * @param byCode       partner row whose code equals normalizeCode(input), or null
 * @param byName       partner rows whose full name equals input (case-insensitive)
 * @param sameBaseCount how many partners share the first-name base of the typed code (AKASH, AKASH2 → 2)
 * @param leadPhone    the lead's mobile number
 * @param plan         the lead's chosen plan id
 * @returns {{ source, referrer, note, commission }}
 */
export function classifyReferral({ input, byCode = null, byName = [], sameBaseCount = 0, leadPhone = "", plan = "", now = Date.now() }) {
  if (!input) return { source: SOURCE.ORGANIC, referrer: null, note: "", commission: 0 };

  let referrer = null;
  let note = "";
  if (byCode) {
    referrer = byCode;
    // "AKASH" typed while AKASH2 also exists → credit AKASH but ask the owner to double-check.
    if (!/\d$/.test(normalizeCode(input)) && sameBaseCount > 1) note = `${sameBaseCount} partners share this first name. Confirm with the client.`;
  } else if (byName.length === 1) {
    referrer = byName[0];
    note = "Matched by full name.";
  } else if (byName.length > 1) {
    return { source: SOURCE.UNVERIFIED, referrer: null, note: `${byName.length} partners have this name. Ask the client for the code.`, commission: 0 };
  } else {
    return { source: SOURCE.UNVERIFIED, referrer: null, note: "No partner with this code or name. Check with the client.", commission: 0 };
  }

  const leadLocal = localMobile(leadPhone);
  if (leadLocal && localMobile(referrer.phone) === leadLocal) {
    return { source: SOURCE.SELF, referrer, note: "Partner referred themselves, no commission.", commission: 0 };
  }
  if (offerEnded(referrer.offer_ends, now)) note = (note ? note + " " : "") + "This partner's offer had ended: no discount.";
  return { source: SOURCE.REFERRAL, referrer, note, commission: commissionFor(plan, referrer.commission_pct), discount: friendDiscount(plan, referrer, now) };
}
