/**
 * Payments (Zoho Payments India, hosted checkout) + secure Naukri-details page + admin API.
 *
 * Flow
 *   1. Lead form saved  →  /api/lead returns pay_url = /api/pay?l=<lead>&s=<token>   (token = HMAC of the lead id)
 *   2. GET  /api/pay           → creates a Zoho payment session for the lead's plan → 302 to Zoho's hosted checkout
 *   3. GET  /api/pay/return    → customer comes back. We ask Zoho's API for the real status (never trust the URL alone)
 *   4. POST /api/zoho/webhook  → Zoho tells us too (signed). Covers people who close the tab before coming back
 *   5. markPaid()              → idempotent: lead marked paid, referral commission "earned", owners emailed
 *   6. /welcome/?l=&t=         → private page: Naukri login + password, or "I don't know my password". Emailed to the
 *                                owners in the lead's Gmail conversation (owner's choice, 1 Dec 2026); also kept
 *                                AES-GCM encrypted in D1 for the admin page and auto-deleted
 *   7. /admin/                 → Cloudflare Access OR email-code sign-in (ADMIN_EMAILS only); lists paid clients, reveals a password on click (logged)
 *   8. Cron (daily)            → wipes stored passwords 30 days after "work complete" (and always after 120 days)
 *
 * Switches & secrets (Cloudflare → Worker → Settings → Variables and Secrets)
 *   PAYMENTS_ENABLED  var  "1" turns payments on (wrangler.jsonc). Anything else = the site works exactly as before.
 *   ZOHO_ENV          var  "sandbox" | "live"
 *   ZOHO_ACCOUNT_ID, ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_SIGNING_KEY, ZOHO_WEBHOOK_KEY   secrets
 *   APP_SECRET        secret  random 32+ chars: signs pay/welcome links and derives the password-encryption key
 *   ADMIN_EMAILS      secret  comma-separated emails allowed on /admin/ (must match the Cloudflare Access policy)
 *   ACCESS_TEAM_DOMAIN, ACCESS_AUD   secrets/vars  Cloudflare Access team domain + application audience tag
 *   The Zoho refresh token is NOT typed anywhere: an admin clicks /api/zoho/connect once, Zoho redirects back and the
 *   Worker stores it (encrypted) in D1. ZOHO_REFRESH_TOKEN secret is used instead if it is set.
 *   Local tests: ZOHO_MOCK=1 (only honoured on localhost) swaps Zoho for a built-in fake at /api/__zoho_mock.
 */
import { PLAN_PRICES, safeDiscount, discountPct, MAX_DISCOUNT_PCT, customCode, offerEnded, SHORT_LINK_CODES, commissionFor, ratePct, MIN_RATE_PCT, MAX_RATE_PCT } from "./referral.js";
import { readResume, migrateResumes } from "./resumes.js";

export const PLAN_NAMES = { makeover: "Profile Makeover", "done-for-you": "Done-For-You Job Search" };
const WORK_DONE_KEEP_DAYS = 30; // passwords kept this long after "work complete"
const HARD_DELETE_DAYS = 120; // ...and never longer than this after they were shared
const SESSIONS_PER_LEAD_PER_HOUR = 20;
const MAX_WEBHOOK_BYTES = 64_000; // Zoho webhook payloads are a few KB
const MAX_FORM_BYTES = 16_000;    // welcome form + admin actions

/* ------------------------------------------------------------------ */
/* Pure helpers (unit tested in tests/unit.mjs)                        */
/* ------------------------------------------------------------------ */

const te = new TextEncoder();
const td = new TextDecoder();
export const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (bytes) => { let s = ""; const a = new Uint8Array(bytes); for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
const b64url = (str) => unb64(str.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(str.length / 4) * 4, "="));

export async function hmacHex(key, message) {
  const k = await crypto.subtle.importKey("raw", te.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", k, te.encode(message)));
}

/** Constant-time string compare (case-insensitive for hex). */
export function safeEqual(a, b) {
  a = String(a || "").toLowerCase(); b = String(b || "").toLowerCase();
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Zoho hosted-checkout return URL: HMAC-SHA256 over these fields joined by "." (empty string when absent). */
export const RETURN_FIELDS = ["payments_session_id", "payment_session_status", "payment_id", "payment_status", "amount", "mandate_id", "udf1", "udf2", "udf3", "udf4", "udf5"];
export const returnSignatureBase = (params) => RETURN_FIELDS.map((f) => (params.get ? params.get(f) : params[f]) ?? "").join(".");
export async function verifyReturnSignature(params, signingKey) {
  const sig = params.get ? params.get("signature") : params.signature;
  if (!signingKey || !sig) return false;
  return safeEqual(await hmacHex(signingKey, returnSignatureBase(params)), sig);
}

/** Zoho webhook: header "t=<ms>,v=<hex>", HMAC-SHA256 of "<t>.<raw body>". */
export async function verifyWebhookSignature(header, rawBody, key) {
  if (!header || !key) return false;
  const parts = Object.fromEntries(String(header).split(",").map((p) => p.trim().split("=")).filter((p) => p.length === 2));
  if (!parts.t || !parts.v) return false;
  return safeEqual(await hmacHex(key, `${parts.t}.${rawBody}`), parts.v);
}

/** Unguessable links for one lead (no database needed to check them). */
export const payToken = (secret, leadId) => hmacHex(secret, `pay:${leadId}`).then((h) => h.slice(0, 32));
export const welcomeToken = (secret, leadId) => hmacHex(secret, `welcome:${leadId}`).then((h) => h.slice(0, 40));

/** AES-GCM with a key derived from APP_SECRET. Output "v1.<base64(iv)>.<base64(ciphertext)>". */
async function aesKey(secret) {
  const raw = await crypto.subtle.digest("SHA-256", te.encode(`naukri-access-v1|${secret}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptText(secret, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret), te.encode(text));
  return `v1.${b64(iv)}.${b64(ct)}`;
}
export async function decryptText(secret, blob) {
  const [v, iv, ct] = String(blob || "").split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("bad ciphertext");
  return td.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aesKey(secret), unb64(ct)));
}

/** Reads a Zoho session (shape varies a little between docs and API) → { paid, failed, amount, paymentId, status }. */
export function sessionOutcome(obj) {
  const ps = (obj && (obj.payments_session || obj.payment_session)) || obj || {};
  const status = String(ps.status || ps.payment_session_status || "").toLowerCase();
  const payments = Array.isArray(ps.payments) ? ps.payments : [];
  const ok = payments.find((p) => /succe|paid|captur/.test(String(p.status || p.payment_status || "").toLowerCase()));
  const paid = /succe|paid|complet/.test(status) || !!ok;
  const failed = !paid && /fail|expire|cancel/.test(status);
  const amount = Number((ok && ok.amount) ?? ps.amount);
  return { paid, failed, amount, paymentId: (ok && ok.payment_id) || ps.payment_id || "", status: status || (paid ? "succeeded" : "unknown") };
}

/** Finds the first value for any of `keys` anywhere inside a JSON object (webhook payloads nest differently). */
export function deepFind(obj, keys, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 6) return undefined;
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
  for (const v of Object.values(obj)) { const r = deepFind(v, keys, depth + 1); if (r !== undefined) return r; }
  return undefined;
}

/** Cloudflare Access JWT (RS256) check. certs = JWKS object; returns the email or "" if invalid. */
export async function verifyAccessJwt(token, { aud, issuer, certs, now = Date.now() }) {
  try {
    const [h, p, s] = String(token || "").split(".");
    if (!h || !p || !s) return "";
    const header = JSON.parse(td.decode(b64url(h)));
    const payload = JSON.parse(td.decode(b64url(p)));
    if (header.alg !== "RS256") return "";
    const jwk = (certs.keys || []).find((k) => k.kid === header.kid);
    if (!jwk) return "";
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), te.encode(`${h}.${p}`));
    if (!valid) return "";
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) return "";
    if (issuer && payload.iss !== issuer) return "";
    if (!payload.exp || payload.exp * 1000 < now) return "";
    return String(payload.email || "").toLowerCase();
  } catch {
    return "";
  }
}

/* ------------------------------------------------------------------ */
/* Handlers (wired from worker.js)                                     */
/* ------------------------------------------------------------------ */

export function createPayments(deps) {
  const { json, esc, cardHtml, buildMime, sendToInboxes, sendMail, ensureSchema, clean, leadSubject, leadMessageId } = deps;
  // Follow-up emails join the lead email's Gmail conversation ("Re: <lead subject>" + In-Reply-To).
  const threadOf = (lead) => ({ subject: `Re: ${leadSubject(lead)}`, inReplyTo: leadMessageId(lead.id) || undefined });
  let tokenCache = null; // { mode, token, exp }
  let paySchemaReady = false;

  const isLocal = (url) => ["localhost", "127.0.0.1"].includes(url.hostname);
  const mockOn = (env, url) => env.ZOHO_MOCK === "1" && isLocal(url);
  const siteUrl = (env, url) => (isLocal(url) ? url.origin : (env.SITE_URL || "https://getshortlisted.in").replace(/\/$/, ""));
  const mode = (env) => (env.ZOHO_ENV === "live" ? "live" : "sandbox");

  function zoho(env, url) {
    if (mockOn(env, url)) {
      const m = `${url.origin}/api/__zoho_mock`;
      return { api: m, checkout: `${m}/hostedcheckout/`, accounts: m, scopePrefix: "ZohoPaySandbox", soid: "zohopaysandbox", accountId: "MOCK", mock: true };
    }
    const live = mode(env) === "live";
    const host = live ? "https://payments.zoho.in" : "https://paymentssandbox.zoho.in";
    return {
      api: env.ZOHO_API_BASE || `${host}/api/v1`,
      checkout: env.ZOHO_CHECKOUT_BASE || `${host}/hostedcheckout/`,
      accounts: env.ZOHO_ACCOUNTS_URL || "https://accounts.zoho.in",
      scopePrefix: live ? "ZohoPay" : "ZohoPaySandbox",
      soid: live ? "zohopay" : "zohopaysandbox",
      accountId: env.ZOHO_ACCOUNT_ID || "",
      mock: false,
    };
  }

  /**
   * Payment mode: "off" | "test" | "live".
   *   PAYMENTS_ENABLED "1"    → live for every visitor at full plan prices
   *   PAYMENTS_ENABLED "test" → ONLY leads whose email is in TEST_EMAILS get the checkout, at TEST_AMOUNT_INR (default ₹1).
   *                             Everyone else sees the site exactly as when payments are off.
   * Anything missing (APP_SECRET or Zoho keys) → "off".
   */
  function payMode(env, url) {
    const m = env.PAYMENTS_ENABLED === "1" ? "live" : env.PAYMENTS_ENABLED === "test" ? "test" : "off";
    if (m === "off" || !env.APP_SECRET) return "off";
    if (mockOn(env, url)) return m;
    return env.ZOHO_ACCOUNT_ID && env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET ? m : "off";
  }
  const enabled = (env, url) => payMode(env, url) !== "off";
  const testEmails = (env) => String(env.TEST_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  const isTestLead = (env, lead) => !!lead && testEmails(env).includes(String(lead.email || "").toLowerCase());
  // TEST_AMOUNT_INR: a number (default ₹1; max ₹100 live, ₹1,000 in sandbox so Zoho's "₹501-1,000 UPI fails" test
  // amounts can be used), or "plan" in sandbox = the real plan price (fake money, realistic amounts).
  const testAmount = (env, plan, discount = 0) => {
    const sandbox = mode(env) === "sandbox";
    if (sandbox && String(env.TEST_AMOUNT_INR || "").toLowerCase() === "plan") return PLAN_PRICES[plan] - discount;
    const n = Math.round(Number(env.TEST_AMOUNT_INR));
    return n >= 1 && n <= (sandbox ? 1000 : 100) ? n : 1;
  };
  /**
   * Payment methods offered on Zoho's checkout: PAYMENT_METHODS in wrangler.jsonc, set to "upi" (owner's decision
   * 6 Dec 2026: UPI fee 0.5% vs 2% for cards / net banking). Empty or "all" = every method enabled in Zoho.
   * Comma list: upi, card, net_banking, wallet, bank_transfer. If Zoho ever refuses the restriction, handlePay retries
   * once without it, so the customer still reaches a working checkout.
   * restrictedMethods() = null means "no restriction".
   */
  const PAY_METHODS = ["upi", "card", "net_banking", "wallet", "bank_transfer"];
  function restrictedMethods(env) {
    const raw = String(env.PAYMENT_METHODS || "").trim().toLowerCase();
    if (!raw || raw === "all") return null;
    const list = raw.split(",").map((s) => s.trim()).filter((m) => PAY_METHODS.includes(m));
    return list.length ? [...new Set(list)] : null;
  }
  // What the hand-off screen says before Zoho.
  const shownMethods = (env) => restrictedMethods(env) || ["upi", "card", "net_banking"];

  /** Can this lead pay right now, and how much? null = no checkout for this lead. */
  // Friend's referral discount for a saved lead. Decided ONLY from what the server stored when the lead came in
  // (verified referral + plan), never from anything the browser sends at payment time.
  // The amount is the one the server worked out from the partner's setting when the lead came in (standard ₹200/₹300
  // or the partner's special %), re-checked by safeDiscount: whole rupees, at most MAX_DISCOUNT_PCT of the price.
  const leadDiscount = (lead) => (lead && lead.lead_source === "referral" ? safeDiscount(PLAN_PRICES[lead.plan] ? lead.plan : "makeover", lead.discount_inr) : 0);
  function checkoutFor(env, url, lead) {
    const m = payMode(env, url);
    if (m === "live") return { amount: null, test: false };
    if (m === "test" && isTestLead(env, lead)) {
      const plan = PLAN_PRICES[lead.plan] ? lead.plan : "makeover";
      return { amount: testAmount(env, plan, leadDiscount(lead)), test: true };
    }
    return null;
  }

  async function ensurePaySchema(env) {
    if (paySchemaReady) return;
    await ensureSchema(env);
    try {
      await env.DB.batch([
        env.DB.prepare("SELECT paid_at, welcome_at FROM leads LIMIT 1"),
        env.DB.prepare("SELECT id FROM payments LIMIT 1"),
        env.DB.prepare("SELECT lead_id FROM naukri_access LIMIT 1"),
        env.DB.prepare("SELECT k FROM app_kv LIMIT 1"),
      ]);
      paySchemaReady = true;
      return;
    } catch {}
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        lead_id INTEGER NOT NULL, session_id TEXT NOT NULL UNIQUE, plan TEXT NOT NULL, amount_inr INTEGER NOT NULL,
        mode TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'created', payment_id TEXT, paid_at TEXT, confirmed_by TEXT, updated_at TEXT)`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_payments_lead ON payments (lead_id, created_at)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS naukri_access (
        lead_id INTEGER PRIMARY KEY,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')), updated_at TEXT,
        login TEXT NOT NULL, secret_enc TEXT, details TEXT, work_done_at TEXT, delete_after TEXT, deleted_at TEXT, view_log TEXT)`),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS app_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS zoho_mock (session_id TEXT PRIMARY KEY, access_key TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'created', payment_id TEXT)`),
    ]);
    for (const col of ["paid_at TEXT", "paid_amount INTEGER", "payment_id TEXT", "welcome_at TEXT"]) {
      try { await env.DB.prepare(`ALTER TABLE leads ADD COLUMN ${col}`).run(); } catch {}
    }
    paySchemaReady = true;
  }

  /* ---------- Zoho OAuth (access token cached in memory + D1) ---------- */

  async function kvGet(env, k) { const r = await env.DB.prepare("SELECT v, exp FROM app_kv WHERE k = ?1").bind(k).first(); return r || null; }
  async function kvSet(env, k, v, exp = null) {
    await env.DB.prepare("INSERT INTO app_kv (k, v, exp) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp").bind(k, v, exp).run();
  }

  async function refreshToken(env) {
    if (env.ZOHO_REFRESH_TOKEN) return env.ZOHO_REFRESH_TOKEN;
    const row = await kvGet(env, `zoho_refresh_${mode(env)}`);
    return row ? decryptText(env.APP_SECRET, row.v) : "";
  }

  async function accessToken(env, url, force = false) {
    const z = zoho(env, url);
    const m = z.mock ? "mock" : mode(env);
    if (!force && tokenCache && tokenCache.mode === m && tokenCache.exp > Date.now() + 60_000) return tokenCache.token;
    if (!force) {
      const row = await kvGet(env, `zoho_access_${m}`);
      if (row && row.exp > Date.now() + 60_000) { tokenCache = { mode: m, token: await decryptText(env.APP_SECRET, row.v), exp: row.exp }; return tokenCache.token; }
    }
    const rt = z.mock ? "mock-refresh" : await refreshToken(env);
    if (!rt) throw new Error("Zoho is not connected yet (no refresh token). Open /api/zoho/connect as an admin.");
    const res = await fetch(`${z.accounts}/oauth/v2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ refresh_token: rt, client_id: env.ZOHO_CLIENT_ID || "mock", client_secret: env.ZOHO_CLIENT_SECRET || "mock", grant_type: "refresh_token" }),
    });
    const data = await res.json().catch(() => ({}));
    if (!data.access_token) throw new Error(`Zoho token refresh failed (${res.status} ${data.error || ""})`);
    const exp = Date.now() + (Number(data.expires_in) || 3600) * 1000;
    tokenCache = { mode: m, token: data.access_token, exp };
    await kvSet(env, `zoho_access_${m}`, await encryptText(env.APP_SECRET, data.access_token), exp);
    return data.access_token;
  }

  async function zohoApi(env, url, path, { method = "GET", body } = {}) {
    const z = zoho(env, url);
    const sep = path.includes("?") ? "&" : "?";
    const call = async (token) => fetch(`${z.api}${path}${sep}account_id=${encodeURIComponent(z.accountId)}`, {
      method,
      headers: { Authorization: `Zoho-oauthtoken ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let res = await call(await accessToken(env, url));
    if (res.status === 401) res = await call(await accessToken(env, url, true));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Zoho ${method} ${path} → ${res.status} code=${data.code ?? "-"} ${data.message || ""}`.trim());
    return data;
  }

  /* ---------- helpers ---------- */

  // Customer name for Zoho: letters, digits, spaces and . ' - only, max 80 (falls back to "Customer").
  const asciiName = (n) => String(n || "").normalize("NFKD").replace(/[^A-Za-z0-9 .'-]/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || "Customer";
  const redirect = (to) => new Response(null, { status: 302, headers: { Location: to, "Cache-Control": "no-store" } });
  // Reads a request body but stops at `max` bytes (also when there is no Content-Length): null = too large.
  async function readCapped(request, max) {
    if (Number(request.headers.get("Content-Length") || 0) > max) return null;
    if (!request.body) return "";
    const reader = request.body.getReader(), chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) { try { await reader.cancel(); } catch {} return null; }
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) { all.set(c, o); o += c.byteLength; }
    return new TextDecoder().decode(all);
  }
  const tooLarge = () => json({ ok: false, error: "Request too large." }, 413);
  async function leadWithToken(env, id, token, kind = "pay") {
    const n = Number(id);
    if (!Number.isInteger(n) || n < 1 || !env.APP_SECRET) return null;
    const expected = kind === "pay" ? await payToken(env.APP_SECRET, n) : await welcomeToken(env.APP_SECRET, n);
    if (!safeEqual(expected, token)) return null;
    return env.DB.prepare("SELECT * FROM leads WHERE id = ?1").bind(n).first();
  }
  async function welcomeUrl(env, url, leadId) { return `${siteUrl(env, url)}/welcome/?l=${leadId}&t=${await welcomeToken(env.APP_SECRET, leadId)}`; }
  async function payUrl(env, url, leadId) { return `${siteUrl(env, url)}/api/pay?l=${leadId}&s=${await payToken(env.APP_SECRET, leadId)}`; }

  /** Pay link for a freshly saved lead (null when payments are off, or in test mode for non-test emails). */
  async function payLinkFor(env, url, leadId, email = "") {
    if (!leadId || !checkoutFor(env, url, { email })) return null;
    return payUrl(env, url, leadId);
  }

  /** What the hand-off screen shows before Zoho: amount + methods (null when there's no checkout). */
  function quoteFor(env, url, email, planId, discountInr = 0) {
    const plan = PLAN_PRICES[planId] ? planId : "makeover";
    const discount = safeDiscount(plan, discountInr); // the server-stored lead discount, re-checked (never a browser value)
    const co = checkoutFor(env, url, { email, plan, lead_source: discount ? "referral" : "organic", discount_inr: discount });
    if (!co) return null;
    return { amount: co.test ? co.amount : PLAN_PRICES[plan] - discount, list_price: PLAN_PRICES[plan], discount, methods: shownMethods(env), test: co.test };
  }

  /* ---------- GET /api/pay ---------- */

  async function handlePay(url, env) {
    const fail = (why) => redirect(`/payment/?status=${why}`);
    if (!enabled(env, url)) return redirect("/contact/");
    await ensurePaySchema(env);
    const leadId = url.searchParams.get("l");
    const lead = await leadWithToken(env, leadId, url.searchParams.get("s"), "pay");
    if (!lead) return fail("invalid");
    if (lead.paid_at) return redirect(await welcomeUrl(env, url, lead.id));
    const co = checkoutFor(env, url, lead);
    if (!co) return redirect("/contact/"); // test mode: only test emails can pay
    const plan = PLAN_PRICES[lead.plan] ? lead.plan : "makeover";
    const discount = leadDiscount(lead);
    const amount = co.test ? co.amount : PLAN_PRICES[plan] - discount;
    const payMode_ = (zoho(env, url).mock ? "mock" : mode(env)) + (co.test ? "-test" : "");

    const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM payments WHERE lead_id = ?1 AND created_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hour')").bind(lead.id).first();
    if (recent && recent.n >= SESSIONS_PER_LEAD_PER_HOUR) return fail("busy");

    const back = `${siteUrl(env, url)}/api/pay/return`;
    const phone = String(lead.phone || "").replace(/\D/g, "").slice(-10);
    // Plain-ASCII text only (Zoho may refuse symbols like "·"). If Zoho refuses a PAYMENT_METHODS restriction, retry
    // once without it so the customer always reaches the checkout. Fix 6 Dec 2026.
    const sessionBody = (withMethods) => ({
      amount, currency: "INR",
      description: `GetShortlisted ${PLAN_NAMES[plan]} - Order GS-${lead.id}`,
      reference_number: `GS-${lead.id}`,
      invoice_number: `GS-${lead.id}`,
      expires_in: 900,
      configurations: {
        ...(withMethods && restrictedMethods(env) ? { allowed_payment_methods: restrictedMethods(env) } : {}),
        hosted_checkout_parameters: {
          success_url: back, failure_url: back,
          description: `${PLAN_NAMES[plan]} - Order GS-${lead.id}`,
          name: asciiName(lead.name), email: lead.email,
          ...(phone.length === 10 ? { phone, phone_country_code: "IN" } : {}), // ISO code, per Zoho's example
          udf1: String(lead.id),
        },
      },
    });
    let session;
    try {
      let data;
      try {
        data = await zohoApi(env, url, "/paymentsessions", { method: "POST", body: sessionBody(true) });
      } catch (err) {
        if (!restrictedMethods(env)) throw err;
        console.error("create payment session (restricted methods) failed, retrying without allowed_payment_methods:", err.message);
        data = await zohoApi(env, url, "/paymentsessions", { method: "POST", body: sessionBody(false) });
      }
      session = data.payments_session || data.payment_session || data;
    } catch (err) {
      console.error("create payment session failed", err.message);
      return redirect(`/payment/?status=error&l=${lead.id}&s=${url.searchParams.get("s")}`);
    }
    const sid = session && (session.payments_session_id || session.payment_session_id);
    const key = session && session.access_key;
    if (!sid || !key) { console.error("Zoho session missing id/access_key", JSON.stringify(session).slice(0, 300)); return fail("error"); }
    await env.DB.prepare("INSERT INTO payments (lead_id, session_id, plan, amount_inr, mode) VALUES (?1, ?2, ?3, ?4, ?5)")
      .bind(lead.id, String(sid), plan, amount, payMode_).run();
    return redirect(`${zoho(env, url).checkout}${encodeURIComponent(key)}`);
  }

  /* ---------- confirm with Zoho + mark paid (shared by return URL and webhook) ---------- */

  async function confirmSession(env, url, ctx, sessionId, confirmedBy) {
    const row = await env.DB.prepare("SELECT * FROM payments WHERE session_id = ?1").bind(String(sessionId)).first();
    if (!row) return { state: "unknown" };
    if (row.status === "paid") return { state: "paid", leadId: row.lead_id };
    let outcome;
    try {
      outcome = sessionOutcome(await zohoApi(env, url, `/paymentsessions/${encodeURIComponent(row.session_id)}`));
    } catch (err) {
      console.error("retrieve session failed", err.message);
      return { state: "pending", leadId: row.lead_id };
    }
    if (outcome.paid) {
      if (Math.round(outcome.amount * 100) !== row.amount_inr * 100) {
        console.error(`AMOUNT MISMATCH lead ${row.lead_id}: Zoho ${outcome.amount} vs expected ${row.amount_inr}`);
        await env.DB.prepare("UPDATE payments SET status = 'amount_mismatch', updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1").bind(row.id).run();
        return { state: "mismatch", leadId: row.lead_id };
      }
      await markPaid(env, url, ctx, row, outcome.paymentId, confirmedBy);
      return { state: "paid", leadId: row.lead_id };
    }
    if (outcome.failed) {
      await env.DB.prepare("UPDATE payments SET status = 'failed', updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1 AND status = 'created'").bind(row.id).run();
      return { state: "failed", leadId: row.lead_id };
    }
    return { state: "pending", leadId: row.lead_id };
  }

  async function markPaid(env, url, ctx, row, paymentId, confirmedBy) {
    const [p, l] = await env.DB.batch([
      env.DB.prepare(`UPDATE payments SET status = 'paid', payment_id = ?2, paid_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'),
                      confirmed_by = ?3, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1 AND status != 'paid'`).bind(row.id, paymentId || null, confirmedBy),
      env.DB.prepare(`UPDATE leads SET paid_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), paid_amount = ?2, payment_id = ?3, plan = ?4
                      WHERE id = ?1 AND paid_at IS NULL`).bind(row.lead_id, row.amount_inr, paymentId || null, row.plan),
    ]);
    if (!(l.meta && l.meta.changes)) return; // already marked paid (return URL + webhook both arrive): do nothing twice
    // Referral: commission becomes payable now (never for ₹1 test payments), at the partner's CURRENT rate (default 20%,
    // e.g. 30% for an influencer, set on /admin/) of the FULL plan price, even when the friend got a referral discount.
    if (!String(row.mode).endsWith("-test")) {
      const rp = await env.DB.prepare("SELECT r.commission_pct FROM leads l JOIN referrers r ON r.id = l.referrer_id WHERE l.id = ?1").bind(row.lead_id).first();
      await env.DB.prepare(`UPDATE leads SET commission_status = 'earned', commission_inr = ?2
                          WHERE id = ?1 AND commission_status = 'pending'`).bind(row.lead_id, commissionFor(row.plan, rp && rp.commission_pct)).run();
    }
    const lead = await env.DB.prepare("SELECT * FROM leads WHERE id = ?1").bind(row.lead_id).first();
    ctx.waitUntil(emailPaid(env, url, lead, row, paymentId));
  }

  async function emailPaid(env, url, lead, row, paymentId) {
    try {
      if (!(env.SEND_EMAIL && env.NOTIFY_FROM)) return;
      const amount = `₹${row.amount_inr.toLocaleString("en-IN")}`;
      const ref = lead.referral_code ? `${lead.referral_code} (commission ₹${Number(lead.commission_inr || 0).toLocaleString("en-IN")} now payable)` : "None";
      const disc = Number(lead.discount_inr) || 0;
      const discText = disc ? `₹${disc.toLocaleString("en-IN")} referral discount (full price ₹${PLAN_PRICES[row.plan].toLocaleString("en-IN")})` : "";
      const rows = [["Name", lead.name], ["Phone / WhatsApp", lead.phone], ["Email", lead.email], ["Plan", PLAN_NAMES[row.plan]], ["Amount", amount], ["Discount", discText],
        ["Zoho payment ID", paymentId || "-"], ["Referral", ref], ["Lead ID", String(lead.id)], ["Mode", row.mode]];
      const label = `${row.mode === "live" ? "" : "[TEST] "}💰 PAID ${amount}`;
      const text = `${label}: ${lead.name}\n\n${rows.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n")}\n\nThe customer is now asked for their Naukri login. You'll get it in this same conversation.\n`;
      const html = cardHtml({
        kicker: label,
        title: `${amount} paid by ${lead.name}`,
        rows,
        buttons: [[`https://wa.me/91${String(lead.phone).replace(/\D/g, "").slice(-10)}`, "#1DA851", "WhatsApp customer"]],
        footer: "The customer is now asked for their Naukri login. You'll get it in this same conversation.",
      });
      const th = threadOf(lead); // same Gmail conversation as the lead email
      await sendToInboxes(env, (to) => buildMime({
        from: `GetShortlisted Payments <${env.NOTIFY_FROM}>`, fromAddr: env.NOTIFY_FROM, to, replyTo: lead.email,
        subject: th.subject, inReplyTo: th.inReplyTo, text, html,
      }));
    } catch (err) {
      console.error("paid email failed", err && err.message);
    }
  }

  /* ---------- GET /api/pay/return ---------- */

  async function handleReturn(url, env, ctx) {
    await ensurePaySchema(env);
    const p = url.searchParams;
    const sid = p.get("payments_session_id");
    if (!sid) return redirect("/payment/?status=invalid");
    const sigOk = await verifyReturnSignature(p, env.ZOHO_SIGNING_KEY || (mockOn(env, url) ? "mock-signing-key" : ""));
    if (!sigOk) console.warn(`return URL signature did not verify for session ${sid}; relying on Zoho API status`);
    // The Zoho API is the source of truth: a forged or replayed URL can't mark anything paid.
    const r = await confirmSession(env, url, ctx, sid, "return");
    const row = await env.DB.prepare("SELECT lead_id FROM payments WHERE session_id = ?1").bind(sid).first();
    if (!row) return redirect("/payment/?status=invalid");
    const retry = `&l=${row.lead_id}&s=${await payToken(env.APP_SECRET, row.lead_id)}`;
    if (r.state === "paid") return redirect(await welcomeUrl(env, url, row.lead_id));
    if (r.state === "failed") return redirect(`/payment/?status=failed${retry}`);
    if (r.state === "mismatch") return redirect(`/payment/?status=error${retry}`);
    return redirect(`/payment/?status=pending${retry}`);
  }

  /* ---------- GET /api/pay/status (pending page polls this) ---------- */

  async function handleStatus(url, env, ctx) {
    await ensurePaySchema(env);
    const lead = await leadWithToken(env, url.searchParams.get("l"), url.searchParams.get("s"), "pay");
    if (!lead) return json({ ok: false }, 404);
    if (!lead.paid_at) {
      const last = await env.DB.prepare("SELECT session_id FROM payments WHERE lead_id = ?1 AND status = 'created' ORDER BY id DESC LIMIT 1").bind(lead.id).first();
      if (last) { const r = await confirmSession(env, url, ctx, last.session_id, "status-poll"); if (r.state === "paid") return json({ ok: true, paid: true, next: await welcomeUrl(env, url, lead.id) }); if (r.state === "failed") return json({ ok: true, paid: false, failed: true }); }
      return json({ ok: true, paid: false });
    }
    return json({ ok: true, paid: true, next: await welcomeUrl(env, url, lead.id) });
  }

  /* ---------- POST /api/zoho/webhook ---------- */

  async function handleWebhook(request, env, ctx, url) {
    const raw = await readCapped(request, MAX_WEBHOOK_BYTES);
    if (raw === null) return tooLarge();
    const key = env.ZOHO_WEBHOOK_KEY || (mockOn(env, url) ? "mock-webhook-key" : "");
    if (!(await verifyWebhookSignature(request.headers.get("X-Zoho-Webhook-Signature"), raw, key))) return json({ ok: false, error: "bad signature" }, 401);
    let body = {};
    try { body = JSON.parse(raw); } catch { return json({ ok: false, error: "bad json" }, 400); }
    await ensurePaySchema(env);
    let sid = deepFind(body, ["payments_session_id", "payment_session_id"]);
    if (!sid) {
      const ref = String(deepFind(body, ["reference_number", "invoice_number"]) || "");
      const m = /^GS-(\d+)$/.exec(ref);
      if (m) { const r = await env.DB.prepare("SELECT session_id FROM payments WHERE lead_id = ?1 ORDER BY id DESC LIMIT 1").bind(Number(m[1])).first(); sid = r && r.session_id; }
    }
    if (sid) await confirmSession(env, url, ctx, sid, "webhook");
    return json({ ok: true }); // always 2xx for a valid signature, so Zoho doesn't retry forever
  }

  /* ---------- /api/welcome (secure Naukri details page) ---------- */

  async function handleWelcome(request, env, ctx, url) {
    if (!env.APP_SECRET) return json({ ok: false, error: "Not available." }, 503);
    await ensurePaySchema(env);
    if (request.method === "GET") {
      const lead = await leadWithToken(env, url.searchParams.get("l"), url.searchParams.get("t"), "welcome");
      if (!lead || !lead.paid_at) return json({ ok: false, error: "This link is not valid. Please message us on WhatsApp." }, 404);
      const acc = await env.DB.prepare("SELECT login, updated_at, created_at FROM naukri_access WHERE lead_id = ?1").bind(lead.id).first();
      return json({ ok: true, first_name: String(lead.name).split(" ")[0], plan: PLAN_NAMES[lead.plan] || "", amount: lead.paid_amount, submitted: !!acc, login: acc ? acc.login : (lead.naukri_login || "") });
    }
    if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);
    const origin = request.headers.get("Origin");
    if (origin) { let h = ""; try { h = new URL(origin).host; } catch {} if (h !== url.host) return json({ ok: false, error: "Invalid origin." }, 403); }
    const rawForm = await readCapped(request, MAX_FORM_BYTES);
    if (rawForm === null) return tooLarge();
    let d = {};
    try { d = JSON.parse(rawForm) || {}; } catch { return json({ ok: false, error: "Could not read the form." }, 400); }
    const lead = await leadWithToken(env, d.l, d.t, "welcome");
    if (!lead || !lead.paid_at) return json({ ok: false, error: "This link is not valid. Please message us on WhatsApp." }, 404);
    const login = clean(d.login, 120);
    const yes = (v) => v === true || v === "on" || v === "true";
    const noPassword = yes(d.no_password);
    const password = noPassword ? "" : String(d.password || "").slice(0, 200);
    const okLogin = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(login) || /^(\+?91)?[6-9]\d{9}$/.test(login.replace(/[\s-]/g, ""));
    if (!okLogin) return json({ ok: false, error: "Enter the email or mobile number you use to log in to Naukri." }, 422);
    if (!noPassword && password.length < 4) return json({ ok: false, error: "Enter your Naukri password, or tick “I don’t know my password”." }, 422);
    if (!yes(d.consent)) return json({ ok: false, error: "Please tick the box to agree." }, 422);
    const enc = noPassword ? null : await encryptText(env.APP_SECRET, password);
    await env.DB.prepare(`INSERT INTO naukri_access (lead_id, login, secret_enc, details, updated_at)
                          VALUES (?1, ?2, ?3, ?4, strftime('%Y-%m-%dT%H:%M:%SZ','now'))
                          ON CONFLICT(lead_id) DO UPDATE SET login = excluded.login, secret_enc = excluded.secret_enc, details = excluded.details,
                            updated_at = excluded.updated_at, deleted_at = NULL`).bind(lead.id, login, enc, JSON.stringify({ no_password: noPassword })).run();
    await env.DB.prepare("UPDATE leads SET welcome_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1").bind(lead.id).run();
    // Owner's choice (1 Dec 2026): the login AND password are emailed to the owners, in the lead's Gmail conversation.
    ctx.waitUntil((async () => {
      try {
        if (!(env.SEND_EMAIL && env.NOTIFY_FROM)) return;
        const wa = `https://wa.me/91${String(lead.phone).replace(/\D/g, "").slice(-10)}`;
        const pw = noPassword ? "Customer doesn't know their password. Contact them on WhatsApp." : password;
        const rows = [["Name", lead.name], ["Phone / WhatsApp", lead.phone], ["Naukri login", login], ["Naukri password", pw]];
        const label = noPassword ? "🔐 Naukri login (password needed)" : "🔐 Naukri login received";
        const text = `${label}: ${lead.name}\n\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\nKeep this private. Delete or archive this email once the customer's work is finished.\n`;
        const html = cardHtml({
          kicker: label,
          title: noPassword ? `${lead.name} doesn't know their password` : `${lead.name}'s Naukri login`,
          rows,
          buttons: [[wa, "#1DA851", `WhatsApp ${String(lead.name).split(" ")[0]}`]],
          footer: "Keep this private. Delete or archive this email once the customer's work is finished.",
        });
        const th = threadOf(lead);
        await sendToInboxes(env, (to) => buildMime({ from: `GetShortlisted Clients <${env.NOTIFY_FROM}>`, fromAddr: env.NOTIFY_FROM, to, replyTo: lead.email, subject: th.subject, inReplyTo: th.inReplyTo, text, html }));
      } catch (err) { console.error("welcome email failed", err && err.message); }
    })());
    return json({ ok: true });
  }

  /* ---------- Admin (Cloudflare Access) ---------- */

  let certsCache = null;
  const adminList = (env) => String(env.ADMIN_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  async function adminEmail(request, env, url) {
    const allowed = adminList(env);
    // Local dev shortcut. The X-Test-Real-Login header (honoured on localhost only) lets tests exercise the real sign-in.
    if (isLocal(url) && env.DEV_ADMIN_EMAIL && request.headers.get("X-Test-Real-Login") !== "1") return allowed.includes(env.DEV_ADMIN_EMAIL.toLowerCase()) ? env.DEV_ADMIN_EMAIL.toLowerCase() : "";
    if (!allowed.length) return "";
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (token && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
      const team = `https://${String(env.ACCESS_TEAM_DOMAIN).replace(/^https?:\/\//, "").replace(/\/$/, "")}`;
      if (!certsCache || certsCache.exp < Date.now()) {
        const r = await fetch(`${team}/cdn-cgi/access/certs`);
        certsCache = { certs: await r.json(), exp: Date.now() + 3600_000 };
      }
      const email = await verifyAccessJwt(token, { aud: env.ACCESS_AUD, issuer: team, certs: certsCache.certs });
      if (email && allowed.includes(email)) return email;
    }
    return sessionEmail(request, env);
  }

  /* ---------- Admin sign-in by email code (owner can't add a card for Cloudflare Zero Trust, 10 Dec 2026) ----------
     Only addresses in ADMIN_EMAILS ever get a code, sent to that inbox (it must be a verified Email Routing
     destination). The reply never says whether an email is allowed. A code works once, for 10 minutes, 5 wrong tries.
     The session is a random id in a Secure + HttpOnly + SameSite=Strict cookie, stored in app_kv so "Sign out" ends it. */
  const ADMIN_COOKIE = "__Host-gs_admin";
  const CODE_TTL_MS = 10 * 60_000, CODE_TRIES = 5, CODES_PER_HOUR = 5, SESSION_MS = 12 * 3600_000;
  const emailKey = async (env, email) => (await hmacHex(env.APP_SECRET, `admin-email:${email}`)).slice(0, 32);
  const sessionSig = async (env, id) => (await hmacHex(env.APP_SECRET, `admin-session:${id}`)).slice(0, 32);
  function readCookie(request, name) {
    for (const part of String(request.headers.get("Cookie") || "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return "";
  }
  async function sessionId(request, env) {
    const [id, sig] = readCookie(request, ADMIN_COOKIE).split(".");
    if (!env.APP_SECRET || !/^[0-9a-f]{48}$/.test(id || "") || !sig) return "";
    return safeEqual(await sessionSig(env, id), sig) ? id : "";
  }
  async function sessionEmail(request, env) {
    const id = await sessionId(request, env);
    if (!id) return "";
    await ensurePaySchema(env);
    const row = await kvGet(env, `admin_sess:${id}`);
    if (!row || !row.exp || row.exp < Date.now()) return "";
    const email = String(row.v || "").toLowerCase();
    return adminList(env).includes(email) ? email : "";
  }

  async function handleAdminLogin(request, env, url) {
    if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405, { Allow: "POST" });
    const origin = request.headers.get("Origin");
    if (origin) { let h = ""; try { h = new URL(origin).host; } catch {} if (h !== url.host) return json({ ok: false, error: "Invalid origin." }, 403); }
    if (!/^application\/json(;|\s|$)/i.test(request.headers.get("Content-Type") || "")) return json({ ok: false, error: "JSON only." }, 415);
    const raw = await readCapped(request, MAX_FORM_BYTES);
    if (raw === null) return tooLarge();
    let input = {};
    try { input = JSON.parse(raw || "{}") || {}; } catch {}
    if (!env.APP_SECRET || !adminList(env).length) return json({ ok: false, error: "Sign-in isn’t set up yet." }, 503);
    await ensurePaySchema(env);
    const step = url.pathname.slice("/api/admin-login/".length);
    const now = Date.now();

    if (step === "logout") {
      const id = await sessionId(request, env);
      if (id) await env.DB.prepare("DELETE FROM app_kv WHERE k = ?1").bind(`admin_sess:${id}`).run();
      return json({ ok: true }, 200, { "Set-Cookie": `${ADMIN_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict` });
    }
    const email = String(input.email || "").trim().toLowerCase();
    if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ ok: false, error: "Enter a valid email address." }, 422);
    const ek = await emailKey(env, email);

    if (step === "start") {
      // Same limit and same reply for every email, so the page never reveals which emails are admins.
      const rl = await kvGet(env, `admin_rl:${ek}`);
      const used = rl && rl.exp > now ? Number(rl.v) || 0 : 0;
      if (used >= CODES_PER_HOUR) return json({ ok: false, error: "Too many codes asked for. Please wait an hour and try again." }, 429);
      await kvSet(env, `admin_rl:${ek}`, String(used + 1), rl && rl.exp > now ? rl.exp : now + 3600_000);
      if (adminList(env).includes(email)) {
        const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
        await kvSet(env, `admin_code:${ek}`, JSON.stringify({ h: await hmacHex(env.APP_SECRET, `admin-code:${email}:${code}`), t: 0 }), now + CODE_TTL_MS);
        try {
          if (!(env.SEND_EMAIL && env.NOTIFY_FROM)) throw new Error("email not configured");
          const text = `Your GetShortlisted admin sign-in code is ${code}\n\nIt works once, for 10 minutes.\nIf you didn't ask for this, ignore this email. Nobody can sign in without the code.\n`;
          const html = cardHtml({ kicker: "Admin sign-in", title: `Your code: ${code}`, rows: [["Code", code], ["Works for", "10 minutes, one time"]], footer: "If you didn’t ask for this, ignore this email. Nobody can sign in without the code." });
          await sendMail(env, email, buildMime({ from: `GetShortlisted Admin <${env.NOTIFY_FROM}>`, fromAddr: env.NOTIFY_FROM, to: email, subject: `GetShortlisted admin code: ${code}`, text, html }));
        } catch (err) { console.error("admin code email failed", err && err.message); }
      }
      return json({ ok: true, message: "If this email is an admin, a 6-digit code is on its way. Check your inbox (and spam). It works for 10 minutes." });
    }

    if (step === "verify") {
      const code = String(input.code || "").replace(/\s/g, "");
      if (!/^\d{6}$/.test(code)) return json({ ok: false, error: "Enter the 6-digit code from the email." }, 422);
      const bad = json({ ok: false, error: "Wrong or expired code. Check the email, or ask for a new code." }, 401);
      const key = `admin_code:${ek}`;
      const row = await kvGet(env, key);
      if (!row || !row.exp || row.exp < now || !adminList(env).includes(email)) return bad;
      let st = {};
      try { st = JSON.parse(row.v) || {}; } catch {}
      if (!st.h || (st.t || 0) >= CODE_TRIES) { await env.DB.prepare("DELETE FROM app_kv WHERE k = ?1").bind(key).run(); return bad; }
      if (!safeEqual(st.h, await hmacHex(env.APP_SECRET, `admin-code:${email}:${code}`))) {
        const t = (st.t || 0) + 1;
        if (t >= CODE_TRIES) await env.DB.prepare("DELETE FROM app_kv WHERE k = ?1").bind(key).run();
        else await kvSet(env, key, JSON.stringify({ h: st.h, t }), row.exp);
        return bad;
      }
      // Use the code exactly once, even if two requests race.
      const used = await env.DB.prepare("DELETE FROM app_kv WHERE k = ?1 AND v = ?2").bind(key, row.v).run();
      if (!used.meta || used.meta.changes !== 1) return bad;
      const id = toHex(crypto.getRandomValues(new Uint8Array(24)));
      await kvSet(env, `admin_sess:${id}`, email, now + SESSION_MS);
      console.log("admin signed in", email);
      return json({ ok: true, admin: email }, 200, {
        "Set-Cookie": `${ADMIN_COOKIE}=${id}.${await sessionSig(env, id)}; Path=/; Max-Age=${SESSION_MS / 1000}; Secure; HttpOnly; SameSite=Strict`,
      });
    }
    return json({ ok: false, error: "Not found." }, 404);
  }

  async function handleAdmin(request, env, ctx, url) {
    const who = await adminEmail(request, env, url);
    if (!who) return json({ ok: false, error: "Not allowed." }, 403);
    // Cross-site request forgery: admin actions must come from our own page, as JSON (another site can't send that
    // without a CORS pre-check, which we never answer).
    let input = {};
    if (request.method === "POST") {
      const origin = request.headers.get("Origin");
      if (origin) { let h = ""; try { h = new URL(origin).host; } catch {} if (h !== url.host) return json({ ok: false, error: "Invalid origin." }, 403); }
      if (!/^application\/json(;|\s|$)/i.test(request.headers.get("Content-Type") || "")) return json({ ok: false, error: "JSON only." }, 415);
      const raw = await readCapped(request, MAX_FORM_BYTES);
      if (raw === null) return tooLarge();
      try { input = JSON.parse(raw || "{}") || {}; } catch { input = {}; }
    }
    await ensurePaySchema(env);
    const path = url.pathname.replace(/^\/api\/admin/, "");
    if (path === "/clients" && request.method === "GET") {
      const rows = await env.DB.prepare(`SELECT l.id, l.created_at, l.name, l.phone, l.email, l.plan, l.paid_at, l.paid_amount, l.payment_id, l.referral_code,
          l.commission_inr, l.commission_status, l.discount_inr, l.target_role, l.experience, l.resume_name, l.welcome_at,
          a.login, a.details, a.work_done_at, a.delete_after, a.deleted_at, (a.secret_enc IS NOT NULL) AS has_password
        FROM leads l LEFT JOIN naukri_access a ON a.lead_id = l.id WHERE l.paid_at IS NOT NULL ORDER BY l.paid_at DESC LIMIT 200`).all();
      return json({ ok: true, admin: who, mode: mode(env), clients: rows.results || [] });
    }
    // Referral partners: list with totals, set a partner's rate (e.g. 30% for an influencer), mark their due amount as paid.
    if (path === "/partners" && request.method === "GET") {
      const rows = await env.DB.prepare(`SELECT r.id, r.created_at, r.code, r.name, r.phone, r.upi_phone, r.email, r.commission_pct, r.discount_pct, r.offer_ends,
          COUNT(l.id) AS referred,
          COALESCE(SUM(CASE WHEN l.commission_status IN ('earned','paid') THEN 1 ELSE 0 END), 0) AS paid_clients,
          COALESCE(SUM(CASE WHEN l.commission_status = 'earned' THEN l.commission_inr ELSE 0 END), 0) AS due_inr,
          COALESCE(SUM(CASE WHEN l.commission_status = 'paid' THEN l.commission_inr ELSE 0 END), 0) AS paid_out_inr,
          COALESCE(SUM(CASE WHEN l.commission_status = 'pending' THEN l.commission_inr ELSE 0 END), 0) AS potential_inr
        FROM referrers r LEFT JOIN leads l ON l.referrer_id = r.id AND l.lead_source = 'referral'
        GROUP BY r.id ORDER BY r.id DESC LIMIT 1000`).all();
      return json({ ok: true, min_pct: MIN_RATE_PCT, max_pct: MAX_RATE_PCT, max_discount_pct: MAX_DISCOUNT_PCT,
        partners: (rows.results || []).map((p) => ({ ...p, commission_pct: ratePct(p.commission_pct), discount_pct: discountPct(p.discount_pct),
          offer_ended: offerEnded(p.offer_ends), short_link: SHORT_LINK_CODES.includes(p.code) })) });
    }
    if (path === "/partner-rate" && request.method === "POST") {
      const id = Number(input.referrer_id), pct = Number(input.pct);
      if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "Unknown partner." }, 422);
      if (typeof input.pct !== "number" || !Number.isInteger(pct) || pct < MIN_RATE_PCT || pct > MAX_RATE_PCT) {
        return json({ ok: false, error: `Rate must be a whole number from ${MIN_RATE_PCT} to ${MAX_RATE_PCT}.` }, 422);
      }
      const p = await env.DB.prepare("SELECT id, code, commission_pct FROM referrers WHERE id = ?1").bind(id).first();
      if (!p) return json({ ok: false, error: "Partner not found." }, 404);
      // New rate counts from now: friends who haven't paid yet move to it; already-earned / paid-out amounts never change.
      const stmts = [env.DB.prepare("UPDATE referrers SET commission_pct = ?2 WHERE id = ?1").bind(id, pct)];
      for (const plan of Object.keys(PLAN_PRICES)) {
        stmts.push(env.DB.prepare(`UPDATE leads SET commission_inr = ?3 WHERE referrer_id = ?1 AND lead_source = 'referral'
          AND commission_status = 'pending' AND plan = ?2`).bind(id, plan, commissionFor(plan, pct)));
      }
      const res = await env.DB.batch(stmts);
      const moved = res.slice(1).reduce((n, r) => n + ((r.meta && r.meta.changes) || 0), 0);
      console.log(`partner rate: ${p.code} ${ratePct(p.commission_pct)}% -> ${pct}% by ${who} (${moved} unpaid referrals updated)`);
      return json({ ok: true, referrer_id: id, pct, pending_updated: moved });
    }
    // Friend discount for one partner (e.g. 30% for an influencer). 0 = standard ₹200 / ₹300. Counts for NEW form
    // submissions only: a friend who already submitted keeps the price they were shown.
    if (path === "/partner-discount" && request.method === "POST") {
      const id = Number(input.referrer_id), pct = Number(input.pct);
      if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "Unknown partner." }, 422);
      if (typeof input.pct !== "number" || !Number.isInteger(pct) || pct < 0 || pct > MAX_DISCOUNT_PCT) {
        return json({ ok: false, error: `Friend discount must be a whole number from 0 to ${MAX_DISCOUNT_PCT} (0 = standard ₹200 / ₹300).` }, 422);
      }
      const p = await env.DB.prepare("SELECT id, code, discount_pct FROM referrers WHERE id = ?1").bind(id).first();
      if (!p) return json({ ok: false, error: "Partner not found." }, 404);
      await env.DB.prepare("UPDATE referrers SET discount_pct = ?2 WHERE id = ?1").bind(id, pct).run();
      console.log(`partner discount: ${p.code} ${discountPct(p.discount_pct)}% -> ${pct}% by ${who}`);
      return json({ ok: true, referrer_id: id, pct });
    }
    // Limited-time offer: ends = an ISO time (future, max 1 year), "now" (end it now) or null (no end date).
    if (path === "/partner-offer" && request.method === "POST") {
      const id = Number(input.referrer_id);
      if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "Unknown partner." }, 422);
      let ends = null;
      if (input.ends === "now") ends = new Date().toISOString();
      else if (input.ends !== null) {
        const t = typeof input.ends === "string" && input.ends.length <= 40 ? Date.parse(input.ends) : NaN;
        if (!Number.isFinite(t) || t <= Date.now() || t > Date.now() + 366 * 864e5) {
          return json({ ok: false, error: "Pick an end date and time in the future (within one year)." }, 422);
        }
        ends = new Date(t).toISOString();
      }
      const p = await env.DB.prepare("SELECT id, code, offer_ends FROM referrers WHERE id = ?1").bind(id).first();
      if (!p) return json({ ok: false, error: "Partner not found." }, 404);
      await env.DB.prepare("UPDATE referrers SET offer_ends = ?2 WHERE id = ?1").bind(id, ends).run();
      console.log(`partner offer: ${p.code} ends ${p.offer_ends || "never"} -> ${ends || "never"} by ${who}`);
      return json({ ok: true, referrer_id: id, offer_ends: ends, offer_ended: offerEnded(ends) });
    }
    // Custom code (e.g. LOKESH for an influencer). The old code stops working; earlier referrals stay with the partner.
    if (path === "/partner-code" && request.method === "POST") {
      const id = Number(input.referrer_id), code = customCode(input.code);
      if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "Unknown partner." }, 422);
      if (!code) return json({ ok: false, error: "Code must be 3-12 letters, then up to 3 numbers (e.g. LOKESH or LOKESH30), and not a website word like BLOG." }, 422);
      const p = await env.DB.prepare("SELECT id, code FROM referrers WHERE id = ?1").bind(id).first();
      if (!p) return json({ ok: false, error: "Partner not found." }, 404);
      if (p.code === code) return json({ ok: true, referrer_id: id, code, short_link: SHORT_LINK_CODES.includes(code) });
      const taken = await env.DB.prepare("SELECT id FROM referrers WHERE code = ?1").bind(code).first();
      if (taken) return json({ ok: false, error: "Another partner already has the code " + code + "." }, 409);
      try {
        await env.DB.prepare("UPDATE referrers SET code = ?2, code_base = ?3 WHERE id = ?1").bind(id, code, code.replace(/\d+$/, "")).run();
      } catch (err) {
        return json({ ok: false, error: "Another partner already has the code " + code + "." }, 409); // UNIQUE(code) race
      }
      console.log(`partner code: ${p.code} -> ${code} by ${who}`);
      return json({ ok: true, referrer_id: id, code, old_code: p.code, short_link: SHORT_LINK_CODES.includes(code) });
    }
    if (path === "/partner-paid" && request.method === "POST") {
      const id = Number(input.referrer_id);
      if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "Unknown partner." }, 422);
      // One statement: exactly the rows marked here are counted (a friend paying at the same moment stays "earned").
      const r = await env.DB.prepare(`UPDATE leads SET commission_status = 'paid' WHERE referrer_id = ?1 AND lead_source = 'referral'
        AND commission_status = 'earned' RETURNING commission_inr`).bind(id).all();
      const paid = (r.results || []).reduce((n, x) => n + (Number(x.commission_inr) || 0), 0);
      if (!(r.results || []).length) return json({ ok: false, error: "Nothing due for this partner." }, 409);
      console.log(`partner paid out: referrer ${id} ₹${paid} (${r.results.length} referrals) by ${who}`);
      return json({ ok: true, referrer_id: id, paid_inr: paid, referrals: r.results.length });
    }
    if (path === "/reveal" && request.method === "POST") {
      const { lead_id } = input;
      const row = await env.DB.prepare("SELECT secret_enc, view_log FROM naukri_access WHERE lead_id = ?1").bind(Number(lead_id)).first();
      if (!row || !row.secret_enc) return json({ ok: false, error: "No password stored (deleted or never shared)." }, 404);
      const log = `${row.view_log || ""}${new Date().toISOString()} ${who}\n`.slice(-4000);
      await env.DB.prepare("UPDATE naukri_access SET view_log = ?2 WHERE lead_id = ?1").bind(Number(lead_id), log).run();
      console.log(`password viewed: lead ${lead_id} by ${who}`);
      return json({ ok: true, password: await decryptText(env.APP_SECRET, row.secret_enc) });
    }
    if (path === "/complete" && request.method === "POST") {
      const { lead_id } = input;
      await env.DB.prepare(`UPDATE naukri_access SET work_done_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'),
          delete_after = strftime('%Y-%m-%dT%H:%M:%SZ','now','+${WORK_DONE_KEEP_DAYS} days') WHERE lead_id = ?1`).bind(Number(lead_id)).run();
      return json({ ok: true });
    }
    if (path === "/delete-now" && request.method === "POST") {
      const { lead_id } = input;
      await env.DB.prepare("UPDATE naukri_access SET secret_enc = NULL, deleted_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE lead_id = ?1").bind(Number(lead_id)).run();
      return json({ ok: true });
    }
    if (path === "/move-resumes" && request.method === "POST") {
      return json({ ok: true, moved: await migrateResumes(env, 200), r2: !!env.RESUMES });
    }
    if (path === "/resume" && request.method === "GET") {
      const r = await readResume(env, url.searchParams.get("lead"));
      if (!r) return json({ ok: false, error: "No resume." }, 404);
      return new Response(r.body, { headers: { "Content-Type": r.mime, "Content-Disposition": `attachment; filename="${String(r.filename).replace(/"/g, "")}"`, "Cache-Control": "no-store" } });
    }
    return json({ ok: false, error: "Not found" }, 404);
  }

  /* ---------- Zoho connect (one click by the Zoho account owner/admin) ---------- */

  async function handleConnect(request, env, url) {
    // Either a signed-in admin (Cloudflare Access) or the secret setup link: /api/zoho/connect?key=<SETUP_KEY>
    const key = url.searchParams.get("key") || "";
    const viaKey = !!env.SETUP_KEY && String(env.SETUP_KEY).length >= 16 && safeEqual(key, env.SETUP_KEY);
    const who = viaKey ? "setup-key" : await adminEmail(request, env, url);
    if (!who) return json({ ok: false, error: "Not allowed. Use the setup link or open this from the admin page." }, 403);
    if (!env.ZOHO_CLIENT_ID || !env.ZOHO_ACCOUNT_ID || !env.APP_SECRET) return json({ ok: false, error: "Add ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_ACCOUNT_ID and APP_SECRET first." }, 400);
    const z = zoho(env, url);
    const ts = String(Date.now());
    const state = `${ts}.${(await hmacHex(env.APP_SECRET, `oauth:${ts}`)).slice(0, 32)}`;
    const scope = ["payments.CREATE", "payments.READ"].map((s) => `${z.scopePrefix}.${s}`).join(",");
    const q = new URLSearchParams({ scope, client_id: env.ZOHO_CLIENT_ID, soid: `${z.soid}.${z.accountId}`, response_type: "code",
      redirect_uri: `${siteUrl(env, url)}/api/zoho/callback`, access_type: "offline", prompt: "consent", state });
    return redirect(`${z.accounts}/oauth/v2/org/auth?${q}`);
  }

  async function handleCallback(url, env) {
    const page = (title, msg) => new Response(`<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font-family:system-ui;max-width:560px;margin:60px auto;padding:0 16px;line-height:1.6"><h1>${esc(title)}</h1><p>${msg}</p><p><a href="/admin/">Back to admin</a></p>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    const [ts, sig] = String(url.searchParams.get("state") || "").split(".");
    if (!ts || !sig || Date.now() - Number(ts) > 15 * 60_000 || !safeEqual((await hmacHex(env.APP_SECRET, `oauth:${ts}`)).slice(0, 32), sig)) return page("Link expired", "Please click “Connect Zoho” again on the admin page.");
    const code = url.searchParams.get("code");
    if (!code) return page("Not connected", `Zoho said: ${esc(url.searchParams.get("error") || "no code")}`);
    const z = zoho(env, url);
    const res = await fetch(`${z.accounts}/oauth/v2/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: env.ZOHO_CLIENT_ID, client_secret: env.ZOHO_CLIENT_SECRET, redirect_uri: `${siteUrl(env, url)}/api/zoho/callback`, grant_type: "authorization_code" }) });
    const data = await res.json().catch(() => ({}));
    if (!data.refresh_token) return page("Not connected", `Zoho did not return a refresh token (${esc(data.error || res.status)}). Make sure you are the Zoho Payments owner/admin and try again.`);
    await ensurePaySchema(env);
    await kvSet(env, `zoho_refresh_${mode(env)}`, await encryptText(env.APP_SECRET, data.refresh_token));
    tokenCache = null;
    return page("Zoho connected ✅", `Payments are connected in <b>${esc(mode(env))}</b> mode. You can close this page.`);
  }

  /* ---------- Connection check: /api/zoho/diag?key=<SETUP_KEY> ----------
   * Shows which settings exist (never their values), whether the Zoho token works, and Zoho's exact answer to a
   * ₹1 "create payment session" on both possible API hosts, plus whether each hosted-checkout address opens.
   * Creates at most two throw-away sessions that expire unpaid in 15 minutes. */
  async function handleDiag(url, env) {
    const key = url.searchParams.get("key") || "";
    if (!(env.SETUP_KEY && String(env.SETUP_KEY).length >= 16 && safeEqual(key, env.SETUP_KEY))) return json({ ok: false, error: "Not allowed." }, 403);
    const z = zoho(env, url);
    const out = {
      checked_at: new Date().toISOString(),
      zoho_env: mode(env), payments: payMode(env, url),
      settings_present: {
        APP_SECRET: !!env.APP_SECRET, ZOHO_ACCOUNT_ID: !!env.ZOHO_ACCOUNT_ID, ZOHO_CLIENT_ID: !!env.ZOHO_CLIENT_ID,
        ZOHO_CLIENT_SECRET: !!env.ZOHO_CLIENT_SECRET, ZOHO_SIGNING_KEY: !!env.ZOHO_SIGNING_KEY, ZOHO_WEBHOOK_KEY: !!env.ZOHO_WEBHOOK_KEY,
        TEST_EMAILS_count: testEmails(env).length, TEST_AMOUNT_INR: env.TEST_AMOUNT_INR || "(not set: ₹1)",
        account_id_digits: String(env.ZOHO_ACCOUNT_ID || "").replace(/\D/g, "").length,
      },
    };
    await ensurePaySchema(env);
    let token = "";
    try { out.refresh_token_saved = !!(await refreshToken(env)); } catch (e) { out.refresh_token_saved = `error: ${e.message}`; }
    try { token = await accessToken(env, url, true); out.access_token = "ok"; } catch (e) { out.access_token = `FAILED: ${e.message}`; }
    const back = `${siteUrl(env, url)}/api/pay/return`;
    const hosts = z.mock ? [z.api] : [...new Set([z.api, mode(env) === "live" ? "https://paymentssandbox.zoho.in/api/v1" : "https://payments.zoho.in/api/v1"])];
    out.create_session = [];
    if (token) for (const base of hosts) {
      const r = { api_base: base };
      try {
        const res = await fetch(`${base}/paymentsessions?account_id=${encodeURIComponent(z.accountId)}`, {
          method: "POST",
          headers: { Authorization: `Zoho-oauthtoken ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ amount: 1, currency: "INR", description: "GetShortlisted connection check", reference_number: `CHECK-${Date.now()}`, expires_in: 300,
            configurations: { hosted_checkout_parameters: { success_url: back, failure_url: back, description: "Connection check", name: "Connection check", email: "check@example.com" } } }),
        });
        const text = await res.text();
        let data = {}; try { data = JSON.parse(text); } catch {}
        const s = data.payments_session || data.payment_session || {};
        Object.assign(r, { http_status: res.status, zoho_code: data.code ?? null, zoho_message: data.message || (text && !data.code ? text.slice(0, 200) : null), got_session_id: !!(s.payments_session_id || s.payment_session_id), got_access_key: !!s.access_key });
        if (s.access_key) {
          for (const host of ["https://paymentssandbox.zoho.in", "https://payments.zoho.in"]) {
            try { const c = await fetch(`${host}/hostedcheckout/${encodeURIComponent(s.access_key)}`, { redirect: "manual" }); r[`checkout_${host.replace("https://", "")}`] = c.status; } catch (e) { r[`checkout_${host.replace("https://", "")}`] = `error: ${e.message}`; }
          }
        }
      } catch (e) { r.error = e.message; }
      out.create_session.push(r);
    }
    // Which part of the real checkout request does Zoho refuse? Each variant creates one throw-away ₹ session
    // (expires unpaid in 5 minutes) on the current API host and reports Zoho's answer.
    if (token) {
      const hc = { success_url: back, failure_url: back, description: "Connection check", name: "Connection check", email: "check@example.com" };
      const variants = {
        basic_1_rupee: { amount: 1, description: "GetShortlisted connection check", configurations: { hosted_checkout_parameters: hc } },
        upi_only_1_rupee: { amount: 1, description: "GetShortlisted connection check", configurations: { allowed_payment_methods: ["upi"], hosted_checkout_parameters: hc } },
        upi_only_5999: { amount: 5999, description: "GetShortlisted connection check", configurations: { allowed_payment_methods: ["upi"], hosted_checkout_parameters: hc } },
        basic_5999: { amount: 5999, description: "GetShortlisted connection check", configurations: { hosted_checkout_parameters: hc } },
        middle_dot_text: { amount: 1, description: "GetShortlisted Profile Makeover · Order GS-1", configurations: { hosted_checkout_parameters: { ...hc, description: "Profile Makeover · Order GS-1" } } },
        phone_in: { amount: 1, description: "GetShortlisted connection check", configurations: { hosted_checkout_parameters: { ...hc, phone: "9876543210", phone_country_code: "IN" } } },
      };
      out.variants = {};
      for (const [name, v] of Object.entries(variants)) {
        try {
          const res = await fetch(`${z.api}/paymentsessions?account_id=${encodeURIComponent(z.accountId)}`, {
            method: "POST", headers: { Authorization: `Zoho-oauthtoken ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ currency: "INR", reference_number: `CHECK-${Date.now()}`, expires_in: 300, ...v }),
          });
          const text = await res.text();
          let data = {}; try { data = JSON.parse(text); } catch {}
          const sess = data.payments_session || data.payment_session || {};
          out.variants[name] = { http_status: res.status, ok: !!sess.access_key, zoho_code: data.code ?? null, zoho_message: data.message || (!data.code ? text.slice(0, 200) : null) };
        } catch (e) { out.variants[name] = { error: e.message }; }
      }
    }
    out.current_checkout_base = z.checkout;
    return new Response(JSON.stringify(out, null, 2), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
  }

  /* ---------- Fake Zoho for local tests (ZOHO_MOCK=1 on localhost only) ---------- */

  async function handleMock(request, env, url) {
    if (!mockOn(env, url)) return json({ ok: false, error: "Not found" }, 404);
    await ensurePaySchema(env);
    const p = url.pathname.replace(/^\/api\/__zoho_mock/, "");
    if (p === "/oauth/v2/token") return json({ access_token: `mock-access-${Date.now()}`, expires_in: 3600 });
    if (!/^Zoho-oauthtoken mock-access-/.test(request.headers.get("Authorization") || "") && !p.startsWith("/hostedcheckout/")) return json({ code: 57, message: "invalid oauth token" }, 401);
    if (p === "/paymentsessions" && request.method === "POST") {
      const body = await request.json();
      // Strict like a picky real gateway: only plain-ASCII text, and a customer named "Rejectupi ..." makes the
      // UPI-only setting fail (tests the automatic retry without it).
      const hcp = (body.configurations && body.configurations.hosted_checkout_parameters) || {};
      const texts = [body.description, body.reference_number, body.invoice_number, hcp.description, hcp.name].filter(Boolean).join(" ");
      if (/[^ -~]/.test(texts)) return json({ code: 9001, message: "mock: invalid characters" }, 400);
      if (/^Rejectupi/i.test(hcp.name || "") && body.configurations.allowed_payment_methods) return json({ code: 9002, message: "mock: allowed_payment_methods not enabled" }, 400);
      const sid = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
      const key = `ak_${crypto.randomUUID().replace(/-/g, "")}`;
      await env.DB.prepare("INSERT INTO zoho_mock (session_id, access_key, body) VALUES (?1, ?2, ?3)").bind(sid, key, JSON.stringify(body)).run();
      return json({ code: 0, message: "success", payments_session: { payments_session_id: sid, access_key: key, amount: body.amount.toFixed(2), currency: "INR", status: "created" } }, 201);
    }
    const mRetrieve = /^\/paymentsessions\/(\w+)$/.exec(p);
    if (mRetrieve) {
      const r = await env.DB.prepare("SELECT * FROM zoho_mock WHERE session_id = ?1").bind(mRetrieve[1]).first();
      if (!r) return json({ code: 1, message: "not found" }, 404);
      const b = JSON.parse(r.body);
      const amount = r.status === "tampered" ? 1 : b.amount;
      return json({ code: 0, payments_session: { payments_session_id: r.session_id, status: r.status === "tampered" ? "succeeded" : r.status, amount: Number(amount).toFixed(2),
        payments: r.payment_id ? [{ payment_id: r.payment_id, status: r.status === "failed" ? "failed" : "succeeded", amount: Number(amount).toFixed(2) }] : [] } });
    }
    const mCheckout = /^\/hostedcheckout\/(\w+)$/.exec(p);
    if (mCheckout) {
      // ?outcome=success|failed|pending|tampered simulates what the customer does on Zoho's page.
      const r = await env.DB.prepare("SELECT * FROM zoho_mock WHERE access_key = ?1").bind(mCheckout[1]).first();
      if (!r) return new Response("unknown session", { status: 404 });
      const outcome = url.searchParams.get("outcome") || "success";
      const b = JSON.parse(r.body);
      const pid = outcome === "pending" ? "" : `pay_${Date.now()}`;
      const status = outcome === "success" ? "succeeded" : outcome === "tampered" ? "tampered" : outcome === "pending" ? "created" : "failed";
      await env.DB.prepare("UPDATE zoho_mock SET status = ?2, payment_id = ?3 WHERE session_id = ?1").bind(r.session_id, status, pid || null).run();
      const params = { payments_session_id: r.session_id, payment_session_status: outcome === "success" || outcome === "tampered" ? "succeeded" : outcome === "pending" ? "in_progress" : "failed",
        payment_id: pid, payment_status: outcome === "failed" ? "failed" : outcome === "pending" ? "" : "succeeded", amount: Number(b.amount).toFixed(3), mandate_id: "",
        udf1: b.configurations.hosted_checkout_parameters.udf1 || "", udf2: "", udf3: "", udf4: "", udf5: "" };
      params.signature = await hmacHex("mock-signing-key", returnSignatureBase(params));
      const target = outcome === "failed" ? b.configurations.hosted_checkout_parameters.failure_url : b.configurations.hosted_checkout_parameters.success_url;
      const q = new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "")));
      return redirect(`${target}?${q}`);
    }
    return json({ ok: false, error: "mock: unknown route" }, 404);
  }

  /* ---------- Daily cleanup (cron) ---------- */

  async function cleanup(env) {
    await ensurePaySchema(env);
    const r = await env.DB.prepare(`UPDATE naukri_access SET secret_enc = NULL, deleted_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
        WHERE secret_enc IS NOT NULL AND ((delete_after IS NOT NULL AND delete_after < strftime('%Y-%m-%dT%H:%M:%SZ','now'))
           OR created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-${HARD_DELETE_DAYS} days'))`).run();
    await env.DB.prepare("DELETE FROM app_kv WHERE (k LIKE 'zoho_access_%' OR k LIKE 'admin_%') AND exp < ?1").bind(Date.now()).run();
    return (r.meta && r.meta.changes) || 0;
  }

  /** Router for everything payment-related. Returns null when the path isn't ours. */
  async function route(request, env, ctx, url) {
    const p = url.pathname;
    if (p === "/api/pay" && request.method === "GET") return handlePay(url, env);
    if (p === "/api/pay/return" && request.method === "GET") return handleReturn(url, env, ctx);
    if (p === "/api/pay/status" && request.method === "GET") return handleStatus(url, env, ctx);
    if (p === "/api/zoho/webhook" && request.method === "POST") return handleWebhook(request, env, ctx, url);
    if (p === "/api/zoho/connect") return handleConnect(request, env, url);
    if (p === "/api/zoho/callback") return handleCallback(url, env);
    if (p === "/api/zoho/diag") return handleDiag(url, env);
    if (p === "/api/welcome") return handleWelcome(request, env, ctx, url);
    if (p.startsWith("/api/admin-login/")) return handleAdminLogin(request, env, url);
    if (p.startsWith("/api/admin/")) return handleAdmin(request, env, ctx, url);
    if (p.startsWith("/api/__zoho_mock")) return handleMock(request, env, url);
    return null;
  }

  return { route, payLinkFor, quoteFor, cleanup, enabled, payMode, ensurePaySchema };
}
