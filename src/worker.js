/**
 * GetShortlisted.in - Cloudflare Worker
 *
 * Static pages are served by Workers Static Assets (./public).
 * This Worker only handles /api/* (see run_worker_first in wrangler.jsonc):
 *   POST /api/lead      -> validate (+ optional Turnstile), save lead + resume to D1, email the owner (resume attached)
 *   GET  /api/whatsapp  -> 302 to wa.me/<WHATSAPP_NUMBER> (number lives only in a Cloudflare secret, never in HTML)
 *   POST /api/referrer  -> referral partner signup → returns their code (first name, e.g. AKASH / AKASH2)
 *   POST /api/referrer/stats -> partner dashboard (mobile + email must match) → counts, earnings, recent referrals
 *   GET  /api/ref       -> ?code=AKASH → { ok, code, first_name } (pre-fills "Referred by" on the form)
 *   GET  /api/health    -> simple health check
 *   Payments, the secure Naukri-details page and the admin API live in src/payments.js (see the comment at its top).
 *
 * Secrets / variables (Cloudflare dashboard → Worker → Settings → Variables and Secrets):
 *   NOTIFY_TO          (secret)  inbox that receives leads - must be a verified Email Routing destination
 *   NOTIFY_CC          (secret, optional) extra inbox(es), comma-separated, each also a verified destination.
 *                      Every lead / partner email is sent to NOTIFY_TO and every NOTIFY_CC address separately.
 *   WHATSAPP_NUMBER    (secret)  e.g. 91XXXXXXXXXX (country code + number, digits only)
 *   TURNSTILE_SECRET   (secret, optional) enables the bot check (site key goes in site/config.mjs)
 *   NOTIFY_FROM, SITE_URL (plain vars in wrangler.jsonc)
 */
import { EmailMessage } from "cloudflare:email";
import {
  SOURCE, SOURCE_LABEL, REFERRAL_RATE, PLAN_PRICES, discountsFor, discountPct, offerEnded, shortLinkCode, normalizeCode, referralCode, cleanReferralInput, localMobile, classifyReferral, inr, ratePct,
} from "./referral.js";
import { createPayments } from "./payments.js";
import { storeResume, migrateResumes } from "./resumes.js";

const MAX = { name: 80, phone: 20, email: 120, login: 120, experience: 40, plan: 40, target_role: 120, message: 1500, utm: 100, page: 200 };
const EXPERIENCE_OPTIONS = ["Fresher (0-1 yr)", "1-3 yrs", "3-6 yrs", "6-10 yrs", "10-15 yrs", "15+ yrs"];
const PLANS = { makeover: "Profile Makeover (₹5,999)", "done-for-you": "Done-For-You Job Search (₹8,999)" };
// Abuse ceilings, not real-user limits. Indian mobile networks (Jio/Airtel CGNAT) put thousands of phones
// behind one public IP, so these must stay HIGH. Bots are stopped by Turnstile + honeypot + per-phone dedupe.
const LEADS_PER_IP_PER_HOUR = 300;
const PARTNER_SIGNUPS_PER_IP_PER_HOUR = 100;
const DUPLICATE_WINDOW_MIN = 10; // same mobile again within 10 min = same lead (double taps on slow networks)
const MAX_FILE = 5 * 1024 * 1024; // 5 MB (owner's option B): over ~1.9 MB goes by email only unless R2 is on (see resumes.js)
const MAX_BODY = 5_900_000; // whole request (file + fields)
const FILE_TYPES = {
  pdf: { mime: "application/pdf", magic: [0x25, 0x50, 0x44, 0x46] }, // %PDF
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", magic: [0x50, 0x4b, 0x03, 0x04] }, // PK zip
  doc: { mime: "application/msword", magic: [0xd0, 0xcf, 0x11, 0xe0] }, // OLE2
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Short link: /lokesh → the home page with that partner's code filled in (only paths listed in run_worker_first get here).
    const short = shortLinkCode(url.pathname);
    if (short && (request.method === "GET" || request.method === "HEAD")) return handleShortLink(url, env, short);
    let res = url.pathname.startsWith("/api/") ? await payments.route(request, env, ctx, url) : null;
    if (res) {
      // handled by src/payments.js
    } else if (url.pathname === "/api/lead") {
      res = request.method === "POST" ? await handleLead(request, env, ctx) : json({ ok: false, error: "Method not allowed" }, 405, { Allow: "POST" });
    } else if (url.pathname === "/api/referrer/stats") {
      res = request.method === "POST" ? await handlePartnerStats(request, env) : json({ ok: false, error: "Method not allowed" }, 405, { Allow: "POST" });
    } else if (url.pathname === "/api/referrer") {
      res = request.method === "POST" ? await handleReferrer(request, env, ctx) : json({ ok: false, error: "Method not allowed" }, 405, { Allow: "POST" });
    } else if (url.pathname === "/api/ref") {
      res = await handleRefLookup(url, env);
    } else if (url.pathname === "/api/whatsapp") {
      res = handleWhatsApp(url, env);
    } else if (url.pathname === "/api/health") {
      // Used by the uptime monitor: "ok":true only if the Worker AND the lead database respond.
      let db = false;
      try { db = !!(await env.DB.prepare("SELECT 1 AS up").first()); } catch {}
      res = json({ ok: db, db, time: new Date().toISOString() }, db ? 200 : 503);
    } else if (url.pathname.startsWith("/api/")) {
      res = json({ ok: false, error: "Not found" }, 404);
    } else {
      return env.ASSETS.fetch(request);
    }
    // API responses: never indexed, never framed, never sniffed.
    const h = new Headers(res.headers);
    h.set("X-Robots-Tag", "noindex, nofollow");
    h.set("X-Content-Type-Options", "nosniff");
    h.set("X-Frame-Options", "DENY");
    h.set("Referrer-Policy", "strict-origin-when-cross-origin");
    return new Response(res.body, { status: res.status, headers: h });
  },

  // Daily cron (wrangler.jsonc → triggers): wipes stored Naukri passwords that are past their delete date.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(payments.cleanup(env).then((n) => console.log(`cleanup: ${n} password(s) deleted`)).catch((e) => console.error("cleanup failed", e)));
    // Also moves resumes still stored inside D1 over to R2 (a batch per run until none are left).
    ctx.waitUntil(migrateResumes(env, 200).then((n) => n && console.log(`moved ${n} resume(s) to R2`)).catch((e) => console.error("resume move failed", e)));
  },
};

/* ------------------------------------------------------------------ */
/* WhatsApp redirect                                                   */
/* ------------------------------------------------------------------ */

function handleWhatsApp(url, env) {
  const number = String(env.WHATSAPP_NUMBER || "").replace(/\D/g, "");
  if (number.length < 10) return Response.redirect(new URL("/contact/", url).toString(), 302);
  const plan = url.searchParams.get("plan") || "";
  const from = url.searchParams.get("from") || "";
  // Customers who already paid (or tried to) get a message that fits where they are.
  const AFTER_PAYMENT = {
    "welcome-done": "Hi team! 🎉 I’ve just paid and shared my Naukri details on your website. I’m ready to get started. What are the next steps?",
    "welcome-invalid": "Hi team! I’ve made a payment on your website, but my confirmation page isn’t opening. Can you please help me?",
    payment: "Hi team! I tried to pay on your website, but the payment didn’t go through. Can you help me complete it?",
  };
  const opener = "Hi team! My Naukri profile has been around forever, but recruiter calls are still a rare sight. 😭";
  const text = AFTER_PAYMENT[from] || (plan === "done-for-you"
    ? `${opener} I want the Done-For-You Job Search (₹8,999). Please take over my Naukri job search and help me turn things around!`
    : `${opener} I desperately need a profile makeover. Help me turn things around!`);
  return new Response(null, {
    status: 302,
    // api.whatsapp.com keeps emojis intact; the wa.me short link turns them into "�" when it re-redirects.
    headers: { Location: `https://api.whatsapp.com/send?phone=${number}&text=${encodeURIComponent(text)}`, "Cache-Control": "no-store" },
  });
}

/* ------------------------------------------------------------------ */
/* Lead handler                                                        */
/* ------------------------------------------------------------------ */

async function handleLead(request, env, ctx) {
  const wantsJson = (request.headers.get("Accept") || "").includes("application/json");
  const reply = (status, body) => {
    if (wantsJson) return json(body, status);
    const target = body.ok ? body.pay_url || "/thank-you/" : "/contact/?error=1";
    return Response.redirect(new URL(target, request.url).toString(), 303);
  };

  // Same-origin check (blocks other websites posting into the form).
  const origin = request.headers.get("Origin");
  if (origin) {
    let host = "";
    try { host = new URL(origin).host; } catch {}
    if (host !== new URL(request.url).host) return reply(403, { ok: false, error: "Invalid origin." });
  }

  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY) return reply(413, { ok: false, error: "Your resume file is too large. Please upload a PDF under 5 MB." });

  let data, file;
  try {
    ({ data, file } = await readBody(request));
  } catch {
    return reply(400, { ok: false, error: "Could not read the form. Please try again." });
  }

  // Honeypot: real users never see or fill this field. Pretend success for bots.
  if (clean(data.company_website, 200)) return reply(200, { ok: true });

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";

  // Optional Cloudflare Turnstile bot check (on when TURNSTILE_SECRET is set).
  if (env.TURNSTILE_SECRET) {
    const passed = await verifyTurnstile(env.TURNSTILE_SECRET, data["cf-turnstile-response"], ip);
    if (!passed) return reply(403, { ok: false, error: "Quick security check failed. Please refresh the page and try again." });
  }

  const lead = {
    name: clean(data.name, MAX.name),
    phone: clean(data.phone, MAX.phone),
    email: clean(data.email, MAX.email).toLowerCase(),
    naukri_login: clean(data.naukri_login, MAX.login),
    plan: clean(data.plan, MAX.plan),
    experience: clean(data.experience, MAX.experience),
    target_role: clean(data.target_role, MAX.target_role),
    message: clean(data.message, MAX.message, true),
    source_page: clean(data.source_page, MAX.page),
    utm_source: clean(data.utm_source, MAX.utm),
    utm_medium: clean(data.utm_medium, MAX.utm),
    utm_campaign: clean(data.utm_campaign, MAX.utm),
    referral_input: cleanReferralInput(data.referral),
  };

  let resume = null;
  if (file) {
    const checked = await checkFile(file);
    if (checked.error) return reply(422, { ok: false, error: checked.error });
    resume = checked;
  }
  lead.resume_name = resume ? resume.name : "";
  lead.resume_size = resume ? resume.size : 0;

  const errors = validate(lead, !!resume);
  if (errors.length) return reply(422, { ok: false, error: errors[0], errors });

  await ensureSchema(env);

  const ipHash = await sha256(`${ip}|getrecruitercalls`);
  const userAgent = clean(request.headers.get("User-Agent"), 300);

  const phoneLocal = localMobile(lead.phone);
  const ipLimit = Number(env.LEADS_PER_IP_PER_HOUR) || LEADS_PER_IP_PER_HOUR;

  // One round-trip: duplicate check (last 10 min) + abuse ceiling per IP (last hour).
  // A duplicate must match mobile AND email AND network: knowing someone's mobile number alone must never hand out
  // their lead's payment link (which leads to their private Naukri page once they've paid). VAPT Dec 2026.
  try {
    const [dup, ipRow] = await env.DB.batch([
      env.DB.prepare(
        `SELECT * FROM leads WHERE phone_local = ?1 AND email = ?2 AND ip_hash = ?3
           AND created_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-${DUPLICATE_WINDOW_MIN} minutes') ORDER BY id DESC LIMIT 1`
      ).bind(phoneLocal, lead.email, ipHash),
      env.DB.prepare(
        "SELECT COUNT(*) AS n FROM leads WHERE ip_hash = ?1 AND created_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hour')"
      ).bind(ipHash),
    ]);
    const existing = dup && dup.results && dup.results[0];
    if (existing) {
      // Already paid: no payment link again (the private page link was shown right after payment).
      const payUrl = existing.paid_at ? null : await payments.payLinkFor(env, new URL(request.url), existing.id, lead.email);
      const quote = payUrl ? payments.quoteFor(env, new URL(request.url), lead.email, existing.plan, existing.discount_inr) : null;
      return reply(200, { ok: true, id: existing.id, source: existing.lead_source || "organic", duplicate: true, discount: Number(existing.discount_inr) || 0, ...(payUrl ? { pay_url: payUrl, pay: quote } : {}) });
    }
    const n = ipRow && ipRow.results && ipRow.results[0] ? ipRow.results[0].n : 0;
    if (n >= ipLimit) {
      return reply(429, { ok: false, error: "We’re getting a lot of requests from your network. Please try again in a few minutes, or message us on WhatsApp." });
    }
  } catch (err) {
    console.error("dedupe/limit check failed", err); // never block a real lead because a check failed
  }

  // Referral: organic / referral / referral-unverified / self-referral (+ 20% commission when verified).
  Object.assign(lead, await resolveReferral(env, lead));

  let leadId;
  try {
    const res = await env.DB.prepare(
      `INSERT INTO leads (name, phone, email, naukri_login, plan, resume_name, experience, target_role, message,
                          source_page, utm_source, utm_medium, utm_campaign, ip_hash, user_agent,
                          lead_source, referral_input, referral_code, referrer_id, referral_note, commission_inr, commission_status, phone_local, discount_inr)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)`
    ).bind(
      lead.name, lead.phone, lead.email, lead.naukri_login || null, lead.plan || null, lead.resume_name || null,
      lead.experience || null, lead.target_role || null, lead.message || null,
      lead.source_page || null, lead.utm_source || null, lead.utm_medium || null, lead.utm_campaign || null,
      ipHash, userAgent,
      lead.lead_source, lead.referral_input || null, lead.referral_code || null, lead.referrer_id || null,
      lead.referral_note || null, lead.commission_inr || 0, lead.commission_inr ? "pending" : null, phoneLocal || null, lead.discount_inr || 0
    ).run();
    leadId = res.meta && res.meta.last_row_id;
    if (leadId && resume) lead.resume_store = await storeResume(env, leadId, resume); // R2, D1, or email-only (big file, no R2)
  } catch (err) {
    console.error("D1 insert failed", err);
    // Still try to email the lead so it is never lost.
  }

  // Payments on: the customer goes straight to Zoho's secure checkout. The pay link is NOT put in the lead email (owner decision, 6 Dec).
  const payUrl = await payments.payLinkFor(env, new URL(request.url), leadId, lead.email);
  ctx.waitUntil(notifyOwner(env, lead, leadId, resume));
  const quote = payUrl ? payments.quoteFor(env, new URL(request.url), lead.email, lead.plan, lead.discount_inr) : null;
  return reply(200, { ok: true, id: leadId || null, source: lead.lead_source, discount: lead.discount_inr || 0, ...(payUrl ? { pay_url: payUrl, pay: quote } : {}) });
}

/* ------------------------------------------------------------------ */
/* Referral programme                                                  */
/* ------------------------------------------------------------------ */

async function resolveReferral(env, lead) {
  const input = lead.referral_input;
  let byCode = null, byName = [], sameBaseCount = 0;
  if (input) {
    try {
      const code = normalizeCode(input);
      if (code) {
        byCode = await env.DB.prepare("SELECT id, code, name, phone, upi_phone, commission_pct, discount_pct, offer_ends FROM referrers WHERE code = ?1").bind(code).first();
        const base = code.replace(/\d+$/, "");
        const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM referrers WHERE code_base = ?1").bind(base).first();
        sameBaseCount = row ? row.n : 0;
      }
      if (!byCode) {
        const r = await env.DB.prepare("SELECT id, code, name, phone, upi_phone, commission_pct, discount_pct, offer_ends FROM referrers WHERE lower(name) = lower(?1) LIMIT 5").bind(input).all();
        byName = (r && r.results) || [];
      }
    } catch (err) {
      console.error("referral lookup failed", err);
    }
  }
  const c = classifyReferral({ input, byCode, byName, sameBaseCount, leadPhone: lead.phone, plan: lead.plan });
  return {
    lead_source: c.source,
    referral_code: c.referrer ? c.referrer.code : "",
    referrer_id: c.referrer ? c.referrer.id : null,
    referrer: c.referrer,
    referral_note: c.note,
    commission_inr: c.commission,
    commission_pct: c.source === SOURCE.REFERRAL && c.referrer ? ratePct(c.referrer.commission_pct) : 0, // for the lead email label
    discount_inr: c.discount || 0, // friend's referral discount (verified referrals only)
  };
}

async function handleRefLookup(url, env) {
  const code = normalizeCode(url.searchParams.get("code"));
  if (!code) return json({ ok: false }, 404);
  try {
    await ensureSchema(env);
    const r = await env.DB.prepare("SELECT code, name, discount_pct, offer_ends FROM referrers WHERE code = ?1").bind(code).first();
    if (!r) return json({ ok: false }, 404);
    const first_name = String(r.name).split(" ")[0];
    // Limited-time offer over: the code is still real (credits the partner), but there is no discount.
    if (offerEnded(r.offer_ends)) return json({ ok: true, code: r.code, first_name, discount: { makeover: 0, "done-for-you": 0 }, discount_pct: 0, offer_ended: true });
    const pct = discountPct(r.discount_pct); // 0 = standard ₹200 / ₹300
    return json({ ok: true, code: r.code, first_name, discount: discountsFor(pct), discount_pct: pct, ...(r.offer_ends ? { offer_ends: r.offer_ends } : {}) });
  } catch (err) {
    console.error("ref lookup failed", err);
    return json({ ok: false }, 500);
  }
}

/** /lokesh → /?ref=LOKESH (keeps utm_* etc. from the link). Unknown or deleted partner → plain home page, never an error. */
async function handleShortLink(url, env, code) {
  let target = "/";
  try {
    await ensureSchema(env);
    const r = await env.DB.prepare("SELECT code FROM referrers WHERE code = ?1").bind(code).first();
    if (r) {
      const q = new URLSearchParams(url.search);
      q.delete("ref");
      q.set("ref", r.code);
      target = "/?" + q.toString();
    }
  } catch (err) {
    console.error("short link failed", err);
  }
  return new Response(null, { status: 302, headers: { Location: new URL(target, url).toString(), "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}

async function handleReferrer(request, env, ctx) {
  const wantsJson = (request.headers.get("Accept") || "").includes("application/json");
  const reply = (status, body) => {
    if (wantsJson) return json(body, status);
    const target = body.ok && body.code ? `/refer/?code=${encodeURIComponent(body.code)}` : "/refer/?error=1";
    return Response.redirect(new URL(target, request.url).toString(), 303);
  };

  const origin = request.headers.get("Origin");
  if (origin) {
    let host = "";
    try { host = new URL(origin).host; } catch {}
    if (host !== new URL(request.url).host) return reply(403, { ok: false, error: "Invalid origin." });
  }
  if (Number(request.headers.get("Content-Length") || 0) > 20_000) return reply(413, { ok: false, error: "Request too large." });

  let data;
  try {
    ({ data } = await readBody(request));
  } catch {
    return reply(400, { ok: false, error: "Could not read the form. Please try again." });
  }
  if (clean(data.company_website, 200)) return reply(200, { ok: true });

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (env.TURNSTILE_SECRET) {
    const passed = await verifyTurnstile(env.TURNSTILE_SECRET, data["cf-turnstile-response"], ip);
    if (!passed) return reply(403, { ok: false, error: "Quick security check failed. Please refresh the page and try again." });
  }

  const p = {
    name: clean(data.name, MAX.name),
    phone: localMobile(data.phone),
    upi_phone: localMobile(data.upi_same ? data.phone : data.upi_phone),
    email: clean(data.email, MAX.email).toLowerCase(),
  };
  if (p.name.length < 2) return reply(422, { ok: false, error: "Please enter your full name." });
  if (!p.phone) return reply(422, { ok: false, error: "Please enter a valid 10-digit mobile number." });
  if (!p.upi_phone) return reply(422, { ok: false, error: "Please enter the 10-digit number linked to your UPI." });
  if (!EMAIL_RE.test(p.email)) return reply(422, { ok: false, error: "Please enter a valid email address." });

  await ensureSchema(env);

  // Already a partner with this mobile → give the same code back (also works as "forgot my code").
  const existing = await env.DB.prepare("SELECT id, code, name, email FROM referrers WHERE phone = ?1").bind(p.phone).first();
  if (existing) {
    // Code, name and stats only when the email matches too: a mobile number alone must not reveal who a partner is
    // or their code (VAPT Dec 2026).
    if (String(existing.email).toLowerCase() !== p.email) {
      return reply(409, { ok: false, error: "This mobile number is already a partner. Enter the same email you joined with to see your code, or WhatsApp us." });
    }
    const stats = await partnerStats(env, existing.id);
    return reply(200, { ok: true, existing: true, code: existing.code, name: existing.name, link: shareLink(env, existing.code), stats });
  }

  const ipHash = await sha256(`${ip}|getrecruitercalls`);
  try {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM referrers WHERE ip_hash = ?1 AND created_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 hour')"
    ).bind(ipHash).first();
    if (row && row.n >= (Number(env.PARTNER_SIGNUPS_PER_IP_PER_HOUR) || PARTNER_SIGNUPS_PER_IP_PER_HOUR)) return reply(429, { ok: false, error: "Too many sign-ups from this network. Please try again later." });
  } catch (err) {
    console.error("partner rate-limit check failed", err);
  }

  // New partners get "first 3 letters of the name + digits" (AKA736). UNIQUE(code) in the database guarantees no
  // duplicates; a clash tries other digits, then 4 digits (AKA7362), then 5.
  let code = "";
  for (let attempt = 0; attempt < 18; attempt++) {
    const candidate = referralCode(p.name, attempt < 6 ? 3 : attempt < 12 ? 4 : 5);
    try {
      await env.DB.prepare(
        "INSERT INTO referrers (code, code_base, name, phone, upi_phone, email, ip_hash) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
      ).bind(candidate, candidate, p.name, p.phone, p.upi_phone, p.email, ipHash).run();
      code = candidate;
      break;
    } catch (err) {
      const msg = String(err && err.message || err);
      if (!/UNIQUE/i.test(msg)) { console.error("partner insert failed", err); break; }
      if (/phone/i.test(msg)) { // same phone registered a moment ago
        const again = await env.DB.prepare("SELECT code, name, email FROM referrers WHERE phone = ?1").bind(p.phone).first();
        if (again && String(again.email).toLowerCase() !== p.email) return reply(409, { ok: false, error: "This mobile number is already a partner. Enter the same email you joined with to see your code, or WhatsApp us." });
        if (again) return reply(200,{ ok: true, existing: true, code: again.code, name: again.name, link: shareLink(env, again.code) });
      }
    }
  }
  if (!code) return reply(500, { ok: false, error: "Could not create your code right now. Please try again or WhatsApp us." });

  ctx.waitUntil(notifyNewPartner(env, { ...p, code }));
  return reply(200, { ok: true, existing: false, code, name: p.name, link: shareLink(env, code) });
}

// Commission lifecycle on leads.commission_status:
//   pending   = friend filled the form, hasn't paid yet
//   earned    = friend paid us → we owe the partner
//   paid      = we sent the partner their money
//   cancelled = friend didn't buy
const FRIEND_STATUS = { pending: "Form filled", earned: "Paid, you’ve earned", paid: "Paid to you", cancelled: "Didn’t join" };

async function partnerStats(env, referrerId) {
  const [tot, recent] = await env.DB.batch([
    env.DB.prepare(
      `SELECT COUNT(*) AS referred,
              SUM(CASE WHEN commission_status IN ('earned','paid') THEN 1 ELSE 0 END) AS paid_clients,
              SUM(CASE WHEN commission_status IN ('earned','paid') THEN commission_inr ELSE 0 END) AS earned_inr,
              SUM(CASE WHEN commission_status = 'paid' THEN commission_inr ELSE 0 END) AS paid_out_inr,
              SUM(CASE WHEN commission_status = 'pending' THEN commission_inr ELSE 0 END) AS potential_inr
         FROM leads WHERE referrer_id = ?1 AND lead_source = 'referral'`
    ).bind(referrerId),
    env.DB.prepare(
      `SELECT created_at, name, commission_status, commission_inr FROM leads
        WHERE referrer_id = ?1 AND lead_source = 'referral' ORDER BY id DESC LIMIT 20`
    ).bind(referrerId),
  ]);
  const t = (tot.results && tot.results[0]) || {};
  return {
    referred: t.referred || 0,
    paid_clients: t.paid_clients || 0,
    earned_inr: t.earned_inr || 0,
    paid_out_inr: t.paid_out_inr || 0,
    due_inr: (t.earned_inr || 0) - (t.paid_out_inr || 0),
    potential_inr: t.potential_inr || 0,
    recent: (recent.results || []).map((r) => ({
      date: String(r.created_at).slice(0, 10),
      friend: String(r.name || "").trim().split(/\s+/)[0] || "Friend", // first name only
      status: FRIEND_STATUS[r.commission_status] || "Form filled",
      amount_inr: r.commission_inr || 0,
    })),
  };
}

async function handlePartnerStats(request, env) {
  const origin = request.headers.get("Origin");
  if (origin) {
    let host = "";
    try { host = new URL(origin).host; } catch {}
    if (host !== new URL(request.url).host) return json({ ok: false, error: "Invalid origin." }, 403);
  }
  if (Number(request.headers.get("Content-Length") || 0) > 20_000) return json({ ok: false, error: "Request too large." }, 413);
  let data;
  try {
    ({ data } = await readBody(request));
  } catch {
    return json({ ok: false, error: "Could not read the form." }, 400);
  }
  const phone = localMobile(data.phone);
  const email = clean(data.email, MAX.email).toLowerCase();
  if (!phone || !EMAIL_RE.test(email)) return json({ ok: false, error: "Enter the mobile number and email you joined with." }, 422);
  await ensureSchema(env);
  const r = await env.DB.prepare("SELECT id, code, name, email, commission_pct, discount_pct, offer_ends FROM referrers WHERE phone = ?1").bind(phone).first();
  if (!r || String(r.email).toLowerCase() !== email) {
    return json({ ok: false, error: "No partner found with this mobile and email. Check both, or join below." }, 404);
  }
  return json({ ok: true, code: r.code, name: r.name, link: shareLink(env, r.code), rate_pct: ratePct(r.commission_pct), stats: { ...(await partnerStats(env, r.id)), rate_pct: ratePct(r.commission_pct), friend_discount_pct: offerEnded(r.offer_ends) ? 0 : discountPct(r.discount_pct), offer_ended: offerEnded(r.offer_ends) } });
}

// All inboxes that get lead / partner emails: NOTIFY_TO plus NOTIFY_CC (both may be comma-separated), de-duplicated.
function notifyInboxes(env) {
  const list = [env.NOTIFY_TO, env.NOTIFY_CC].filter(Boolean).join(",").split(",").map((s) => s.trim()).filter((s) => EMAIL_RE.test(s));
  return [...new Set(list.map((s) => s.toLowerCase()))];
}

// Sends one copy per inbox (Email Routing delivers one recipient per message). Returns how many were sent.
async function sendToInboxes(env, build) {
  let sent = 0;
  for (const to of notifyInboxes(env)) {
    try {
      await env.SEND_EMAIL.send(new EmailMessage(env.NOTIFY_FROM, to, build(to)));
      sent++;
    } catch (err) {
      console.error("email send failed for one inbox", err && err.message ? err.message : err);
    }
  }
  return sent;
}

const shareLink = (env, code) => `${(env.SITE_URL || "https://getshortlisted.in").replace(/\/$/, "")}/?ref=${encodeURIComponent(code)}`;

async function notifyNewPartner(env, p) {
  try {
    if (!(env.SEND_EMAIL && env.NOTIFY_FROM && notifyInboxes(env).length)) return;
    const rows = [["Name", p.name], ["Referral code", p.code], ["Mobile / WhatsApp", p.phone], ["UPI number", p.upi_phone], ["Email", p.email], ["Share link", shareLink(env, p.code)]];
    const text = `New referral partner on GetShortlisted.in\n\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\nThey earn ${Math.round(REFERRAL_RATE * 100)}% of every plan bought by people they refer.\n`;
    const html = cardHtml({
      kicker: "New referral partner",
      title: `${p.name} joined Refer & Earn`,
      rows,
      buttons: [[`https://wa.me/91${p.phone}`, "#1DA851", `WhatsApp ${p.name.split(" ")[0]}`]],
      footer: `Code <b>${esc(p.code)}</b>. They earn ${Math.round(REFERRAL_RATE * 100)}% of every plan bought by people they refer. Pay to the UPI number above after the client pays.`,
    });
    await sendToInboxes(env, (to) => buildMime({
      from: `GetShortlisted Referrals <${env.NOTIFY_FROM}>`, fromAddr: env.NOTIFY_FROM, to, replyTo: p.email,
      subject: `New referral partner: ${p.name} (${p.code})`, text, html,
    }));
  } catch (err) {
    console.error("partner email failed", err && err.message ? err.message : err);
  }
}

async function verifyTurnstile(secret, token, ip) {
  if (!token || typeof token !== "string" || token.length > 2048) return false;
  try {
    const body = new FormData();
    body.append("secret", secret);
    body.append("response", token);
    if (ip && ip !== "unknown") body.append("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
    const j = await r.json();
    return !!(j && j.success);
  } catch (err) {
    console.error("turnstile verify failed", err);
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Resume file checks                                                  */
/* ------------------------------------------------------------------ */

async function checkFile(file) {
  const ext = (String(file.name || "").toLowerCase().match(/\.(pdf|docx|doc)$/) || [])[1];
  if (!ext) return { error: "Please upload your resume as PDF or Word (.pdf, .doc, .docx)." };
  if (file.size > MAX_FILE) return { error: "Your resume file is larger than 5 MB. Please upload a smaller PDF." };
  if (file.size < 100) return { error: "That resume file looks empty. Please choose the file again." };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const t = FILE_TYPES[ext];
  if (!t.magic.every((b, i) => bytes[i] === b)) return { error: "That file doesn’t look like a real PDF or Word document. Please upload your resume again." };
  const base = clean(String(file.name).replace(/\.[^.]+$/, ""), 80).replace(/[^\w .()-]+/g, "_").trim() || "resume";
  return { name: `${base}.${ext}`, mime: t.mime, size: bytes.length, bytes };
}

/* ------------------------------------------------------------------ */
/* Database schema (self-creating + self-upgrading; mirrors migrations/) */
/* ------------------------------------------------------------------ */

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  // Fast path: one round-trip proves the newest columns/tables exist (normal case after the first deploy).
  try {
    await env.DB.batch([
      env.DB.prepare("SELECT phone_local, commission_status, discount_inr FROM leads LIMIT 1"),
      env.DB.prepare("SELECT id, commission_pct, discount_pct, offer_ends FROM referrers LIMIT 1"),
    ]);
    schemaReady = true;
    return;
  } catch {}
  try {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS leads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT NOT NULL,
        naukri_url TEXT, resume_url TEXT, experience TEXT, target_role TEXT, message TEXT,
        source_page TEXT, utm_source TEXT, utm_medium TEXT, utm_campaign TEXT,
        ip_hash TEXT, user_agent TEXT, email_status TEXT NOT NULL DEFAULT 'pending')`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads (created_at)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_leads_ip_hash ON leads (ip_hash, created_at)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS resumes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id INTEGER NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')))`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_resumes_lead ON resumes (lead_id)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS referrers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        code TEXT NOT NULL UNIQUE, code_base TEXT NOT NULL, name TEXT NOT NULL,
        phone TEXT NOT NULL UNIQUE, upi_phone TEXT NOT NULL, email TEXT NOT NULL, ip_hash TEXT,
        status TEXT NOT NULL DEFAULT 'active')`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_referrers_base ON referrers (code_base)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_referrers_ip ON referrers (ip_hash, created_at)"),
    ]);
    // v2 columns (migrations/0002). ALTER fails harmlessly if the column already exists.
    for (const col of ["naukri_login TEXT", "plan TEXT", "resume_name TEXT", "lead_source TEXT", "referral_input TEXT", "referral_code TEXT",
                       "referrer_id INTEGER", "referral_note TEXT", "commission_inr INTEGER", "commission_status TEXT", "phone_local TEXT",
                       "discount_inr INTEGER DEFAULT 0"]) {
      try { await env.DB.prepare(`ALTER TABLE leads ADD COLUMN ${col}`).run(); } catch {}
    }
    // Per-partner commission rate (migrations/0007, 9 Dec 2026). Default 20; owner sets e.g. 30 for an influencer on /admin/.
    try { await env.DB.prepare("ALTER TABLE referrers ADD COLUMN commission_pct INTEGER NOT NULL DEFAULT 20").run(); } catch {}
    // Per-partner friend discount % (migrations/0008, 11 Dec 2026). 0 = standard ₹200 / ₹300.
    try { await env.DB.prepare("ALTER TABLE referrers ADD COLUMN discount_pct INTEGER NOT NULL DEFAULT 0").run(); } catch {}
    // Limited-time offer end (migrations/0009, 12 Dec 2026). NULL = no end.
    try { await env.DB.prepare("ALTER TABLE referrers ADD COLUMN offer_ends TEXT").run(); } catch {}
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_leads_phone ON leads (phone_local, created_at)").run();
    schemaReady = true;
  } catch (err) {
    console.error("schema setup failed", err);
  }
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

async function readBody(request) {
  const type = request.headers.get("Content-Type") || "";
  const out = {};
  let file = null;
  if (type.includes("application/json")) {
    const body = await request.json();
    return { data: body && typeof body === "object" ? body : {}, file };
  }
  if (type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data")) {
    const form = await request.formData();
    for (const [k, v] of form.entries()) {
      if (typeof v === "string") out[k] = v;
      else if (k === "resume" && v && v.size > 0) file = v;
    }
    return { data: out, file };
  }
  throw new Error("Unsupported content type");
}

function clean(value, max, multiline = false) {
  if (value === undefined || value === null) return "";
  let s = String(value);
  s = multiline ? s.replace(/[^\S\n]+/g, " ").replace(/\n{3,}/g, "\n\n") : s.replace(/\s+/g, " ");
  s = s.replace(multiline ? /[\u0000-\u0009\u000B-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g, "");
  return s.trim().slice(0, max);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const indianMobile = (s) => {
  const d = s.replace(/\D/g, "");
  const local = d.length === 12 && d.startsWith("91") ? d.slice(2) : d.length === 11 && d.startsWith("0") ? d.slice(1) : d;
  return /^[6-9]\d{9}$/.test(local);
};

function validate(lead, hasResume) {
  const errors = [];
  if (lead.name.length < 2) errors.push("Please enter your full name.");
  if (!indianMobile(lead.phone)) errors.push("Please enter a valid 10-digit Indian mobile number.");
  if (!EMAIL_RE.test(lead.email)) errors.push("Please enter a valid email address.");
  if (!hasResume) errors.push("Please upload your resume (PDF or Word).");
  if (lead.naukri_login && !EMAIL_RE.test(lead.naukri_login) && !indianMobile(lead.naukri_login))
    errors.push("Naukri login should be the email or mobile number you use on Naukri.");
  if (lead.experience && !EXPERIENCE_OPTIONS.includes(lead.experience)) errors.push("Please choose your experience from the list.");
  if (lead.target_role.length < 2) errors.push("Please enter the job role you are targeting.");
  if (!Object.prototype.hasOwnProperty.call(PLANS, lead.plan)) errors.push("Please choose a plan: Profile Makeover or Done-For-You Job Search.");
  return errors;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

/* ------------------------------------------------------------------ */
/* Email notification (Cloudflare Email Routing `send_email` binding) */
/* ------------------------------------------------------------------ */

async function notifyOwner(env, lead, leadId, resume) {
  let status = "skipped";
  try {
    if (env.SEND_EMAIL && env.NOTIFY_FROM && notifyInboxes(env).length) {
      const text = leadText(lead, leadId), html = leadHtml(lead, leadId);
      const sent = await sendToInboxes(env, (to) => buildMime({
        from: `GetShortlisted Leads <${env.NOTIFY_FROM}>`,
        fromAddr: env.NOTIFY_FROM,
        to,
        replyTo: lead.email,
        subject: leadSubject(lead),
        messageId: leadMessageId(leadId) || undefined,
        text,
        html,
        attachment: resume,
      }));
      status = sent ? "sent" : "failed";
    } else {
      console.warn("SEND_EMAIL binding or NOTIFY_* missing - email skipped");
    }
  } catch (err) {
    status = "failed";
    console.error("email send failed", err && err.message ? err.message : err);
  }
  if (leadId) {
    try {
      await env.DB.prepare("UPDATE leads SET email_status = ?1 WHERE id = ?2").bind(status, leadId).run();
    } catch (err) {
      console.error("email_status update failed", err);
    }
  }
  return status;
}

const FIELDS = [
  ["Lead source", "source_label"], ["Referred by", "referrer_label"], ["Referrer UPI number", "referrer_upi"],
  ["Referral commission", "commission_label"], ["Referral discount (friend)", "discount_label"], ["Referral note", "referral_note"], ["Referral typed by client", "referral_typed"],
  ["Name", "name"], ["Phone / WhatsApp", "phone"], ["Email", "email"], ["Plan", "plan_label"], ["Naukri login", "naukri_login"],
  ["Resume", "resume_name"], ["Experience", "experience"], ["Target role", "target_role"], ["Message", "message"],
  ["Submitted from", "source_page"], ["UTM source", "utm_source"], ["UTM medium", "utm_medium"], ["UTM campaign", "utm_campaign"],
];
const resume_kb = (lead) => (lead.resume_size ? `${Math.round(lead.resume_size / 1024)} KB, ` : "");
const withLabels = (lead) => {
  const r = lead.referrer;
  return {
    ...lead,
    plan_label: PLANS[lead.plan] || "Plan not chosen",
    resume_name: lead.resume_name
      ? `${lead.resume_name} (${resume_kb(lead)}attached${lead.resume_store === "email-only" ? "; too big to keep on the website, SAVE IT FROM THIS EMAIL" : ""})`
      : "",
    source_label: SOURCE_LABEL[lead.lead_source] || "Organic",
    referrer_label: r ? `${r.name} · code ${r.code} · ${r.phone}` : "",
    referrer_upi: r && lead.lead_source === SOURCE.REFERRAL ? r.upi_phone : "",
    commission_label: lead.commission_inr ? `${inr(lead.commission_inr)} (${lead.commission_pct || 20}% partner), pay after this client pays` : lead.lead_source === SOURCE.REFERRAL ? "None (this partner takes no commission)" : "",
    discount_label: lead.discount_inr ? `${inr(lead.discount_inr)} off: client pays ${inr((PLAN_PRICES[lead.plan] || 0) - lead.discount_inr)} instead of ${inr(PLAN_PRICES[lead.plan] || 0)}` : "",
    referral_typed: lead.lead_source === SOURCE.UNVERIFIED ? lead.referral_input : "",
  };
};

function leadText(lead, id) {
  const l = withLabels(lead);
  const lines = FIELDS.filter(([, k]) => l[k]).map(([label, k]) => `${label}: ${l[k]}`);
  return `New lead on GetShortlisted.in${id ? ` (#${id})` : ""}\n\n${lines.join("\n")}\n\nReply to this email to respond to the candidate directly.\nReminder: ask for the Naukri password only on WhatsApp, after the candidate chooses a plan.\n`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function leadHtml(lead, id) {
  // Phone-first, single-column, table-based layout (Gmail/Outlook-safe). Every label sits above its value,
  // so nothing overflows on a narrow screen; colours are chosen to survive Gmail's dark-mode inversion.
  const l = withLabels(lead);
  const waNumber = lead.phone.replace(/\D/g, "").replace(/^0/, "");
  const wa = waNumber.length === 10 ? `91${waNumber}` : waNumber;
  const first = esc(lead.name.split(" ")[0]);
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const value = (k) => {
    const v = esc(l[k]).replace(/\n/g, "<br>");
    if (k === "email") return `<a href="mailto:${esc(lead.email)}" style="color:#1F48D1;text-decoration:none">${v}</a>`;
    if (k === "phone") return `<a href="tel:+${esc(wa)}" style="color:#1F48D1;text-decoration:none">${v}</a>`;
    return v;
  };
  const rows = FIELDS.filter(([, k]) => l[k]).map(([label, k]) => `
<tr><td style="${F}padding:12px 20px;border-bottom:1px solid #EEF0F3">
  <div style="font-size:11px;line-height:16px;letter-spacing:.06em;text-transform:uppercase;color:#6B7280;font-weight:700">${esc(label)}</div>
  <div style="font-size:16px;line-height:22px;color:#111827;margin-top:2px;word-break:break-word;overflow-wrap:anywhere">${value(k)}</div>
</td></tr>`).join("");
  const button = (href, bg, text) =>
    `<a href="${href}" style="${F}display:block;background:${bg};color:#ffffff;text-decoration:none;font-weight:700;font-size:16px;line-height:20px;padding:14px 16px;border-radius:10px;text-align:center">${text}</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>New lead</title></head>
<body style="margin:0;padding:0;background:#F3F4F6;-webkit-text-size-adjust:100%">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F3F4F6">
<tr><td align="center" style="padding:16px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;background:#FFFFFF;border:1px solid #E5E7EB;border-radius:14px;border-collapse:separate;overflow:hidden">
<tr><td style="${F}background:#1F48D1;padding:20px">
  <div style="font-size:12px;line-height:18px;letter-spacing:.06em;text-transform:uppercase;color:#F4B13B;font-weight:700">New lead${id ? ` #${id}` : ""} · ${esc(l.plan_label)} · ${esc(l.source_label)}</div>
  <div style="font-size:21px;line-height:28px;font-weight:700;color:#FFFFFF;margin-top:6px">${esc(lead.name)} wants to get shortlisted</div>
</td></tr>
${rows}
<tr><td style="${F}padding:18px 20px 6px">${button(`https://wa.me/${esc(wa)}`, "#1DA851", `WhatsApp ${first}`)}</td></tr>
<tr><td style="${F}padding:6px 20px 6px">${button(`mailto:${esc(lead.email)}`, "#1F48D1", `Email ${first}`)}</td></tr>
<tr><td style="${F}padding:12px 20px 20px;font-size:12px;line-height:18px;color:#6B7280">
  Tap “Reply” to answer the candidate directly. Ask for the Naukri password only on WhatsApp, after they choose a plan.${lead.resume_name ? " The resume is attached to this email." : ""}
</td></tr>
</table>
</td></tr></table>
</body></html>`;
}

function cardHtml({ kicker, title, rows, buttons = [], footer = "" }) {
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const body = rows.filter(([, v]) => v).map(([k, v]) => `
<tr><td style="${F}padding:12px 20px;border-bottom:1px solid #EEF0F3">
  <div style="font-size:11px;line-height:16px;letter-spacing:.06em;text-transform:uppercase;color:#6B7280;font-weight:700">${esc(k)}</div>
  <div style="font-size:16px;line-height:22px;color:#111827;margin-top:2px;word-break:break-word;overflow-wrap:anywhere">${esc(v)}</div>
</td></tr>`).join("");
  const btns = buttons.map(([href, bg, label]) => `<tr><td style="${F}padding:12px 20px 4px"><a href="${esc(href)}" style="${F}display:block;background:${bg};color:#ffffff;text-decoration:none;font-weight:700;font-size:16px;line-height:20px;padding:14px 16px;border-radius:10px;text-align:center">${esc(label)}</a></td></tr>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#F3F4F6"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F3F4F6"><tr><td align="center" style="padding:16px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;background:#FFFFFF;border:1px solid #E5E7EB;border-radius:14px;border-collapse:separate;overflow:hidden">
<tr><td style="${F}background:#1F48D1;padding:20px"><div style="font-size:12px;line-height:18px;letter-spacing:.06em;text-transform:uppercase;color:#FFD27A;font-weight:700">${esc(kicker)}</div>
<div style="font-size:21px;line-height:28px;font-weight:700;color:#FFFFFF;margin-top:6px">${esc(title)}</div></td></tr>
${body}${btns}
<tr><td style="${F}padding:14px 20px 20px;font-size:12px;line-height:18px;color:#6B7280">${footer}</td></tr>
</table></td></tr></table></body></html>`;
}

// Base64 with 76-char lines (RFC 2045). Encodes 57-byte multiples per chunk so lines never straddle chunks -
// ~6x faster than one big btoa + regex (a 300 KB resume: ~3 ms instead of ~17 ms CPU), identical output.
function b64bytes(bytes) {
  const CHUNK = 57 * 512;
  const lines = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const sub = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    let bin = "";
    for (let j = 0; j < sub.length; j += 0x2000) bin += String.fromCharCode.apply(null, sub.subarray(j, j + 0x2000));
    const b = btoa(bin);
    for (let k = 0; k < b.length; k += 76) lines.push(b.slice(k, k + 76));
  }
  return lines.join("\r\n");
}
const b64utf8 = (str) => b64bytes(new TextEncoder().encode(str));

function encodeHeader(str) {
  // RFC 2047 encoded-word for non-ASCII subjects/names.
  return /^[\x20-\x7E]*$/.test(str) ? str : `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(str)))}?=`;
}

// messageId / inReplyTo let follow-up emails (PAID, Naukri details) join the lead email's Gmail conversation.
function buildMime({ from, fromAddr, to, replyTo, subject, text, html, attachment, messageId, inReplyTo }) {
  const alt = `alt_${crypto.randomUUID()}`;
  const mixed = `mix_${crypto.randomUUID()}`;
  const domain = fromAddr.split("@")[1] || "getshortlisted.in";
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    replyTo ? `Reply-To: ${replyTo}` : null,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${messageId || `${crypto.randomUUID()}@${domain}`}>`,
    inReplyTo ? `In-Reply-To: <${inReplyTo}>` : null,
    inReplyTo ? `References: <${inReplyTo}>` : null,
    "MIME-Version: 1.0",
    attachment ? `Content-Type: multipart/mixed; boundary="${mixed}"` : `Content-Type: multipart/alternative; boundary="${alt}"`,
  ].filter(Boolean);
  const altPart = [
    `--${alt}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64utf8(text),
    `--${alt}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64utf8(html),
    `--${alt}--`,
  ];
  if (!attachment) return [...headers, "", ...altPart, ""].join("\r\n");
  const fname = attachment.name.replace(/"/g, "");
  return [
    ...headers,
    "",
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    ...altPart,
    `--${mixed}`,
    `Content-Type: ${attachment.mime}; name="${fname}"`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${fname}"`,
    "",
    attachment.b64 || (attachment.b64 = b64bytes(attachment.bytes)), // encoded once, reused for every inbox
    `--${mixed}--`,
    "",
  ].join("\r\n");
}

// Lead email subject + a fixed Message-ID per lead, so later emails about the same customer thread under it in Gmail.
function leadSubject(lead) {
  const tag = lead.lead_source === SOURCE.REFERRAL ? `Referral: ${lead.referral_code}` : SOURCE_LABEL[lead.lead_source] || "Organic";
  return `[${tag}] New lead: ${lead.name} | ${PLANS[lead.plan] || "Plan not chosen"}`;
}
const leadMessageId = (id) => (id ? `lead-${id}@getshortlisted.in` : null);

// Exported for tests.
// One email to one address (admin sign-in codes). The address must be a verified Email Routing destination.
const sendMail = (env, to, raw) => env.SEND_EMAIL.send(new EmailMessage(env.NOTIFY_FROM, to, raw));
const payments = createPayments({ json, esc, cardHtml, buildMime, sendToInboxes, sendMail, ensureSchema, clean, leadSubject, leadMessageId });

export const _internal = { validate, clean, buildMime, checkFile, EXPERIENCE_OPTIONS, resolveReferral };
