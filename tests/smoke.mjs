// Smoke tests against a running server.
// Usage: start `npm run dev` in one terminal, then `npm test` (or BASE=https://getshortlisted.in npm test — read-only checks only with READONLY=1).
const BASE = process.env.BASE || "http://127.0.0.1:8787";
const READONLY = process.env.READONLY === "1";
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log("  ✓", msg); } else { fail++; console.log("  ✗", msg); } };

async function get(path) {
  const r = await fetch(BASE + path, { redirect: "manual" });
  return { status: r.status, headers: r.headers, text: await r.text() };
}

console.log(`Testing ${BASE}\n`);

// 1. Every sitemap URL renders with complete SEO tags
console.log("Pages:");
const sitemap = await get("/sitemap.xml");
ok(sitemap.status === 200, "sitemap.xml 200");
const paths = [...sitemap.text.matchAll(/<loc>https:\/\/getshortlisted\.in([^<]*)<\/loc>/g)].map((m) => m[1]);
ok(paths.length >= 10, `sitemap lists ${paths.length} URLs`);
const titles = new Set(), descs = new Set();
for (const p of paths) {
  const r = await get(p);
  const title = (r.text.match(/<title>([^<]+)<\/title>/) || [])[1];
  const desc = (r.text.match(/<meta name="description" content="([^"]+)"/) || [])[1];
  const canon = (r.text.match(/<link rel="canonical" href="([^"]+)"/) || [])[1];
  const h1s = (r.text.match(/<h1[\s>]/g) || []).length;
  let ldOk = false;
  try {
    const ld = JSON.parse(r.text.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    ldOk = Array.isArray(ld["@graph"]) && ld["@graph"].length >= 2;
  } catch {}
  const good = r.status === 200 && title && desc && canon === `https://getshortlisted.in${p}` && h1s === 1 && ldOk && !titles.has(title) && !descs.has(desc);
  titles.add(title); descs.add(desc);
  ok(good, `${p} — 200, unique title/description, canonical, single H1, JSON-LD (title ${title?.length}ch, desc ${desc?.length}ch)`);
}

// 2. Static files
console.log("\nStatic files:");
for (const f of ["/robots.txt", "/llms.txt", "/favicon.svg", "/favicon.ico", "/site.webmanifest", "/img/share-blue.jpg", "/css/styles.css", "/js/main.js"]) {
  ok((await get(f)).status === 200, `${f} 200`);
}
const robots = await get("/robots.txt");
ok(robots.text.includes("Sitemap: https://getshortlisted.in/sitemap.xml"), "robots.txt points to sitemap");
const nf = await get("/this-page-does-not-exist/");
ok(nf.status === 404 && nf.text.includes("This page took a different job"), "unknown URL returns custom 404");
const ty = await get("/thank-you/");
ok(ty.text.includes('content="noindex, follow"'), "thank-you page is noindex");
const home = await get("/");
ok(home.headers.get("x-frame-options") === "DENY", "security headers applied");

// 3. API
console.log("\nAPI:");
const health = await fetch(BASE + "/api/health").then((r) => r.json());
ok(health.ok === true, "GET /api/health ok");
const getLead = await fetch(BASE + "/api/lead");
ok(getLead.status === 405, "GET /api/lead -> 405");
ok(!home.text.includes("wa.me/"), "WhatsApp number is not in the page HTML");
const wa = await fetch(BASE + "/api/whatsapp?from=test&plan=makeover", { redirect: "manual" });
ok(wa.status === 302 && /^(https:\/\/api\.whatsapp\.com\/send\?phone=\d{10,}&text=.*%F0%9F%98%AD|.*\/contact\/$)/.test(wa.headers.get("location") || ""), `GET /api/whatsapp redirects (${(wa.headers.get("location") || "").slice(0, 24)}…)`);
ok(wa.headers.get("x-robots-tag") === "noindex, nofollow", "API responses are noindex");
for (const [from, must] of [["welcome-done", "just paid"], ["payment", "didn’t go through"], ["welcome-invalid", "isn’t opening"]]) {
  const w = await fetch(BASE + `/api/whatsapp?from=${from}`, { redirect: "manual" });
  const text = decodeURIComponent((w.headers.get("location") || "").split("text=")[1] || "");
  ok(w.status === 302 && (text.includes(must) || /\/contact\/$/.test(w.headers.get("location") || "")) && !text.includes("rare sight"), `WhatsApp message after payment (${from}) fits the situation`);
}

if (!READONLY) {
  const PDF = new Uint8Array([...new TextEncoder().encode("%PDF-1.4\n"), ...new Uint8Array(400).fill(32), ...new TextEncoder().encode("\n%%EOF")]);
  // Every test lead gets its own mobile number (the 10-minute duplicate guard would otherwise merge them).
  let seq = 0;
  const uniqPhone = () => "9" + String(Date.now() % 1e6).padStart(6, "0") + String(seq++ % 1000).padStart(3, "0");
  const DEFAULT_RESUME = { bytes: PDF, name: "Test Resume.pdf" };
  // Resume is required on every lead: attached by default, pass { file: null } to test without it.
  const post = (fields, { file = DEFAULT_RESUME, headers = {} } = {}) => {
    const fd = new FormData();
    if (fields.phone === "+91 98765 43210") fields = { ...fields, phone: uniqPhone() };
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    if (file) fd.append("resume", new Blob([file.bytes], { type: file.type || "application/pdf" }), file.name);
    return fetch(BASE + "/api/lead", { method: "POST", redirect: "manual", headers: { Accept: "application/json", ...headers }, body: fd });
  };
  const valid = {
    name: "Test Candidate", phone: "+91 98765 43210", email: "test.candidate@example.com",
    naukri_login: "test.candidate@example.com", plan: "makeover",
    experience: "3-6 yrs", target_role: "Data Analyst", message: "Smoke test — please ignore.", source_page: "/",
    utm_source: "smoke", utm_medium: "test", utm_campaign: "ci",
  };
  const resume = { bytes: PDF, name: "Test Resume.pdf" };

  let r = await post(valid, { file: resume });
  let j = await r.json();
  ok(r.status === 200 && j.ok && j.id, `valid lead with resume upload accepted (id ${j.id})`);

  r = await post({ ...valid, phone: "12345" });
  j = await r.json();
  ok(r.status === 422 && /mobile/.test(j.error), "invalid phone rejected");

  r = await post({ ...valid, email: "nope" });
  ok(r.status === 422, "invalid email rejected");

  r = await post(valid, { file: null });
  j = await r.json();
  ok(r.status === 422 && /upload your resume/.test(j.error), "lead without a resume rejected");

  r = await post({ ...valid, target_role: "" });
  j = await r.json();
  ok(r.status === 422 && /job role/.test(j.error), "lead without a target job role rejected");

  r = await post({ ...valid, naukri_login: "" });
  j = await r.json();
  ok(r.status === 200 && j.ok, "Naukri login is optional when the resume is uploaded");

  r = await post({ ...valid, naukri_login: "not a login" });
  ok(r.status === 422, "invalid Naukri login rejected");

  r = await post(valid, { file: { bytes: new TextEncoder().encode("MZ".padEnd(500, "x")), name: "resume.pdf" } });
  j = await r.json();
  ok(r.status === 422 && /real PDF/.test(j.error), "fake PDF (wrong file content) rejected");

  r = await post(valid, { file: { bytes: PDF, name: "resume.exe", type: "application/octet-stream" } });
  ok(r.status === 422, "non-resume file type rejected");

  r = await post({ ...valid, plan: "free-iphone" });
  ok(r.status === 422, "unknown plan rejected");

  r = await post({ ...valid, experience: "100 yrs" });
  ok(r.status === 422, "unknown experience option rejected");

  r = await post({ ...valid, company_website: "http://spam.example" });
  j = await r.json();
  ok(r.status === 200 && j.ok && !j.id, "honeypot silently ignored (not saved)");

  r = await post(valid, { headers: { Origin: "https://evil.example" } });
  ok(r.status === 403, "cross-origin post blocked");

  // No-JS fallback: plain multipart form post -> 303 redirect to /thank-you/
  const fd = new FormData();
  for (const [k, v] of Object.entries({ ...valid, name: "No JS Candidate" })) fd.append(k, v);
  fd.append("resume", new Blob([PDF], { type: "application/pdf" }), "No JS Resume.pdf");
  r = await fetch(BASE + "/api/lead", { method: "POST", redirect: "manual", body: fd });
  ok(r.status === 303 && /\/thank-you\/$|\/api\/pay\?l=\d+&s=[0-9a-f]{32}$/.test(r.headers.get("location") || ""), "no-JS form post redirects to /thank-you/ (or to payment when payments are on)");

  // ---------------- Referral programme ----------------
  console.log("\nReferrals:");
  const rnd = () => Array.from({ length: 6 }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(Math.random() * 26)]).join("");
  const first = "Zz" + rnd();
  const NEW_CODE = /^[A-Z]{3}[2-9]{3,5}$/; // first 3 letters of the name + digits, e.g. AKA736
  let CODE = "";
  const phoneA = "9" + String(Math.floor(1e8 + Math.random() * 8e8)).padStart(9, "0");
  const phoneB = "8" + String(Math.floor(1e8 + Math.random() * 8e8)).padStart(9, "0");
  const partner = (fields) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    return fetch(BASE + "/api/referrer", { method: "POST", headers: { Accept: "application/json" }, body: fd });
  };

  r = await partner({ name: `${first} Tester`, phone: phoneA, upi_same: "1", email: "partner.a@example.com" });
  j = await r.json();
  CODE = j.code || "";
  ok(r.status === 200 && j.ok && NEW_CODE.test(CODE) && !j.existing && j.link.endsWith(`/?ref=${CODE}`), `partner sign-up returns name + digits code (${j.code}) + share link`);
  ok(CODE.startsWith(first.toUpperCase().slice(0, 3)), "the code starts with the first 3 letters of the name");

  r = await partner({ name: `${first} Again`, phone: `+91 ${phoneA}`, upi_same: "1", email: "Partner.A@example.com" });
  j = await r.json();
  ok(r.status === 200 && j.ok && j.existing && j.code === CODE, "same mobile + email again returns the existing code");

  r = await partner({ name: `${first} Second`, phone: phoneB, upi_phone: "9123456780", email: "partner.b@example.com" });
  j = await r.json();
  ok(r.status === 200 && j.ok && NEW_CODE.test(j.code) && j.code !== CODE, `same first name gets a different code (${j.code})`);
  // 30 people with the SAME first name signing up at the same moment → 30 different codes (forces clashes + retries).
  const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => partner({ name: `Burst Tester${i}`, phone: "7" + String(Math.floor(1e8 + Math.random() * 8e8)).padStart(9, "0"), upi_same: "1", email: `burst${i}@example.com` }).then((x) => x.json())));
  const codes = burst.map((x) => x.code);
  ok(burst.every((x) => x.ok && NEW_CODE.test(x.code) && x.code.startsWith("BUR")) && new Set(codes).size === codes.length, `30 people named "Burst…" at once → 30 unique BUR codes`);

  r = await partner({ name: "X", phone: phoneB, upi_same: "1", email: "a@b.co" });
  ok(r.status === 422, "partner: short name rejected");
  r = await partner({ name: "Valid Name", phone: "12345", upi_same: "1", email: "a@b.co" });
  ok(r.status === 422, "partner: bad mobile rejected");
  r = await partner({ name: "Valid Name", phone: "9876501234", upi_phone: "", email: "a@b.co" });
  ok(r.status === 422, "partner: missing UPI number rejected");
  r = await partner({ name: "Valid Name", phone: "9876501234", upi_same: "1", email: "nope" });
  ok(r.status === 422, "partner: bad email rejected");
  r = await partner({ name: "Bot", phone: "9876501234", upi_same: "1", email: "a@b.co", company_website: "x" });
  j = await r.json();
  ok(r.status === 200 && j.ok && !j.code, "partner: honeypot ignored");

  r = await fetch(`${BASE}/api/ref?code=${CODE.toLowerCase()}`);
  j = await r.json();
  ok(r.status === 200 && j.ok && j.code === CODE && j.first_name === first, "code lookup returns first name only");
  r = await fetch(`${BASE}/api/ref?code=NOSUCHCODE999`);
  ok(r.status === 404, "unknown code lookup -> 404");
  r = await fetch(`${BASE}/api/ref?code=${encodeURIComponent(" " + CODE.slice(0, 2).toLowerCase() + " " + CODE.slice(2).toLowerCase())}`);
  j = await r.json();
  ok(r.status === 200 && j.code === CODE, "code typed in small letters with a space still matches");
  r = await fetch(`${BASE}/api/ref?code=${CODE.slice(0, 4)}O`);
  ok(r.status === 404, "a mistyped code (letter O) is not matched to anyone");

  const lead = (extra) => post({ ...valid, name: `Ref ${rnd()}`, ...extra });
  r = await lead({ referral: "" }); j = await r.json();
  ok(j.ok && j.source === "organic", "lead without referral -> organic");
  r = await lead({ referral: CODE.toLowerCase(), plan: "done-for-you" }); j = await r.json();
  ok(j.ok && j.source === "referral", "lead with code -> referral");
  r = await lead({ referral: `${first} tester` }); j = await r.json();
  ok(j.ok && j.source === "referral", "lead with partner's full name -> referral");
  r = await lead({ referral: "Some Random Person" }); j = await r.json();
  ok(j.ok && j.source === "referral-unverified", "lead with unknown name -> referral-unverified");
  r = await lead({ referral: CODE, phone: phoneA }); j = await r.json();
  ok(j.ok && j.source === "self-referral", "partner using own code -> self-referral");

  // Partner dashboard: 2 verified referrals so far (by code + by full name); self-referral & unverified don't count.
  const stats = (fields) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    return fetch(BASE + "/api/referrer/stats", { method: "POST", headers: { Accept: "application/json" }, body: fd });
  };
  r = await stats({ phone: phoneA, email: "partner.a@example.com" }); j = await r.json();
  ok(r.status === 200 && j.ok && j.code === CODE && j.stats.referred === 2 && j.stats.paid_clients === 0 && j.stats.earned_inr === 0
     && j.stats.potential_inr === 3000 && j.stats.recent.length === 2 && j.stats.recent.every((x) => x.status === "Form filled" && !/\s/.test(x.friend)),
     `partner dashboard: 2 referred, 0 paid, first names only (potential ₹${j.stats && j.stats.potential_inr})`);
  r = await stats({ phone: phoneA, email: "someone.else@example.com" });
  ok(r.status === 404, "dashboard needs the matching email (phone alone shows nothing)");
  r = await partner({ name: `${first} Tester`, phone: phoneA, upi_same: "1", email: "partner.a@example.com" }); j = await r.json();
  ok(j.ok && j.existing && j.stats && j.stats.referred === 2, "re-joining with same mobile + email shows the dashboard");
  r = await partner({ name: `${first} Tester`, phone: phoneA, upi_same: "1", email: "other@example.com" }); j = await r.json();
  ok(r.status === 409 && !j.ok && !j.code && !j.name && !j.stats, "re-joining with a different email reveals nothing (no code, name or stats)");

  // Duplicate guard: same mobile twice within 10 minutes -> one lead (no second email).
  const dupPhone = uniqPhone();
  r = await post({ ...valid, phone: dupPhone }); j = await r.json();
  const r2 = await post({ ...valid, phone: dupPhone, name: "Double Tap" }); const j2 = await r2.json();
  ok(j.ok && j2.ok && j2.duplicate === true && j2.id === j.id, "double submit (same mobile) -> same lead, no duplicate");

  // Abuse ceiling: real users are never blocked at normal volumes; ~300/hour from ONE network address -> 429.
  const ceiling = Number(process.env.IP_CEILING || 300);
  let accepted = 0, saw429 = false;
  for (let i = 0; i < ceiling + 10; i++) {
    const rr = await post({ ...valid, name: `Spike ${i}` });
    if (rr.status === 429) { saw429 = true; break; }
    if (rr.status === 200) accepted++;
  }
  ok(accepted >= 25, `25+ different people on one shared mobile-network IP are all accepted (${accepted} accepted)`);
  ok(saw429, `abuse ceiling still kicks in after ~${ceiling}/hour from one IP (429)`);
}

console.log("\nForm + referral discount wording (6 Dec 2026)");
{
  const home = await get("/");
  ok(!/name="naukri_login"/.test(home.text) && !/Naukri login email or mobile/.test(home.text), "lead form no longer asks for the Naukri login (asked after payment)");
  ok(/max 5 MB/.test(home.text), "form says resumes up to 5 MB");
  ok((home.text.match(/class="po-price" data-price="\d+"/g) || []).length >= 2, "plan cards carry their price for the discount preview");
  const refer = await get("/refer/");
  ok(/Your friends save too: <b>₹200 off<\/b> Profile Makeover or <b>₹300 off<\/b> Done-For-You/.test(refer.text), "Refer page tells partners their friend gets ₹200 / ₹300 off");
  ok(/Help a friend\. Earn up to ₹1,800\./.test(refer.text) && /paid directly to you via UPI/.test(refer.text) && /Unlimited referrals\. No earning limits\./.test(refer.text) && !/Google Pay/.test(refer.text), "Refer page: new intro, paid via UPI (no 'Google Pay')");
  ok(/same mobile number and email/.test(refer.text), "'forgot my code' explains: same mobile + email");
  for (const path of ["/", "/pricing/", "/faq/", "/payment/?status=failed", "/refund-policy/"]) {
    const pg = await get(path);
    ok(pg.status === 200 && !/net banking|debit\/credit card|UPI, card or/i.test(pg.text), `${path}: no card / net banking wording (UPI only)`);
  }
  const js = await get("/js/main.js");
  ok(/5 \* 1024 \* 1024/.test(js.text) && /Referral discount/.test(js.text) && /off Profile Makeover/.test(js.text) && /data-price/.test(js.text) && !/el\.naukri_login/.test(js.text), "site script: 5 MB limit, discount preview on the form + hand-off screen, no Naukri field");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
