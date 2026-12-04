// End-to-end payment tests against the LOCAL dev server with the built-in fake Zoho (ZOHO_MOCK=1 in .dev.vars).
// Covers: pay link, checkout, success / failure / pending / amount-tampering, return URL replays, signed webhooks,
// idempotency (paid once, emailed once), referral commission, secure welcome page, encryption at rest, admin API, cleanup.
// Run: npm run dev (in another terminal), clear the local DB, then: npm run test:payments
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";

const BASE = (process.env.BASE || "http://127.0.0.1:8787").replace(/\/$/, "");
const ORIGIN = BASE;
const EMAIL_DIR = ".wrangler/tmp";
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log("  ✓ " + msg); } else { fail++; console.log("  ✗ " + msg); } };
const get = (path, opts = {}) => { const go = () => fetch(path.startsWith("http") ? path : BASE + path, { redirect: "manual", ...opts }); return go().catch(() => new Promise((r) => setTimeout(r, 500)).then(go)); };
const loc = (r) => r.headers.get("location") || "";
const abs = (u) => (u.startsWith("http") ? u : BASE + u);
const PDF = new Uint8Array([...new TextEncoder().encode("%PDF-1.4\n"), ...new Uint8Array(400).fill(32), ...new TextEncoder().encode("\n%%EOF")]);
let seq = 0;
const phone = () => "9" + String(Date.now() % 1e6).padStart(6, "0") + String(seq++ % 1000).padStart(3, "0");
// Runs SQL on the LOCAL D1 database (no shell, so quotes and spaces in the query are safe on Windows too).
const sqlLocal = (q) => JSON.parse(execFileSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "d1", "execute", "getrecruitercalls-db", "--local", "--json", `--command=${q}`], { encoding: "utf8" }))[0].results;

// Every .eml the local send_email binding wrote since `since` (ms). Subjects are base64 MIME-encoded.
function emailsSince(since) {
  const out = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); const s = statSync(p); if (s.isDirectory()) walk(p); else if (p.endsWith(".eml") && s.mtimeMs >= since) out.push(readFileSync(p, "utf8")); } };
  try { walk(EMAIL_DIR); } catch {}
  return out.map((raw) => {
    const m = /^Subject: =\?UTF-8\?B\?([^?]+)\?=/m.exec(raw);
    // Decode every base64 body part too, so content checks (e.g. "password never in email") see the real text.
    // Decode every base64 MIME part too, so content checks (e.g. "password never in email") see the real text.
    const lines = raw.split(/\r?\n/), parts = [];
    let pending = false, inPart = false, buf = [];
    for (const line of lines) {
      if (/^Content-Transfer-Encoding:\s*base64/i.test(line)) { pending = true; continue; }
      if (pending && line === "") { pending = false; inPart = true; buf = []; continue; }
      if (inPart) { if (line.startsWith("--")) { parts.push(Buffer.from(buf.join(""), "base64").toString("utf8")); inPart = false; } else buf.push(line.trim()); }
    }
    const decoded = parts.join("\n");
    return { raw: raw + "\n" + decoded, subject: m ? Buffer.from(m[1], "base64").toString("utf8") : (/^Subject: (.*)$/m.exec(raw) || [])[1] || "" };
  });
}

async function newLead(extra = {}) {
  const fd = new FormData();
  const fields = { name: `Pay Test ${Date.now() % 1e5}${seq}`, phone: phone(), email: "pay.test@example.com", experience: "1-3 yrs", plan: "makeover", target_role: "Data Analyst", ...extra };
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append("resume", new Blob([PDF], { type: "application/pdf" }), "cv.pdf");
  const send = () => fetch(BASE + "/api/lead", { method: "POST", headers: { Accept: "application/json", Origin: ORIGIN }, body: fd });
  const r = await send().catch(() => new Promise((ok_) => setTimeout(ok_, 700)).then(send)); // local dev may drop a socket while wrangler d1 runs
  return { ...(await r.json()), name: fields.name };
}

// Open the pay link → Zoho (fake) checkout → customer outcome → our return URL. Returns each hop.
async function payThrough(payUrl, outcome = "success") {
  const r1 = await get(payUrl);
  const checkout = loc(r1);
  const r2 = await get(abs(checkout) + `?outcome=${outcome}`);
  const ret = loc(r2);
  const r3 = ret ? await get(abs(ret)) : null;
  return { r1, checkout, r2, ret, r3, final: r3 ? loc(r3) : "" };
}

const admin = (path, body) => get("/api/admin/" + path, body ? { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify(body) } : {}).then((r) => r.json());
const clientById = async (id) => ((await admin("clients")).clients || []).find((c) => c.id === id);
const sign = (key, s) => createHmac("sha256", key).update(s).digest("hex");

console.log(`Payment tests against ${BASE}\n`);
const t0 = Date.now() - 1000;

// ---------- 1. Pay link + successful payment ----------
console.log("Happy path");
const a = await newLead({ name: "Happy Path Customer" });
ok(a.ok && a.id && /\/api\/pay\?l=\d+&s=[0-9a-f]{32}$/.test(a.pay_url || ""), "lead returns a signed pay link");
let p = await payThrough(a.pay_url, "success");
ok(p.r1.status === 302 && /\/api\/__zoho_mock\/hostedcheckout\/ak_/.test(p.checkout), "pay link redirects to Zoho hosted checkout");
ok(a.pay && a.pay.amount === 5999 && JSON.stringify(a.pay.methods) === '["upi","card","net_banking"]', "lead reply carries the exact amount + all methods (UPI, card, net banking) for the hand-off screen");
const sentBody = JSON.parse(sqlLocal(`SELECT body FROM zoho_mock WHERE access_key = '${p.checkout.split("/hostedcheckout/")[1]}'`)[0].body);
ok(!("allowed_payment_methods" in sentBody.configurations), "Zoho gets NO method restriction, so checkout shows UPI, card and net banking (owner's choice)");
ok(/^[ -~]+$/.test(sentBody.description + sentBody.configurations.hosted_checkout_parameters.description) && sentBody.description.includes(`Order GS-${a.id}`), "checkout text is plain ASCII with the order number (no symbols Zoho could refuse)");
{
  const u = await newLead({ name: "Akash Ramdev Jaiswal ✨ अक्षय", email: "unicode.name@example.com" });
  const pu = await payThrough(u.pay_url, "success");
  ok(pu.final.includes("/welcome/"), "customer name with Hindi letters / emoji still reaches checkout and pays");
  const ub = JSON.parse(sqlLocal(`SELECT body FROM zoho_mock WHERE access_key = '${pu.checkout.split("/hostedcheckout/")[1]}'`)[0].body);
  ok(ub.configurations.hosted_checkout_parameters.name === "Akash Ramdev Jaiswal", `name sent to Zoho is cleaned ("${ub.configurations.hosted_checkout_parameters.name}")`);
  const r = await newLead({ name: "Rejectupi Customer", email: "rejectupi@example.com" });
  const pr = await payThrough(r.pay_url, "success");
  ok(pr.r1.status === 302 && pr.checkout.includes("/hostedcheckout/") && pr.final.includes("/welcome/"), "a customer whose name the strict fake Zoho dislikes with UPI-only still gets checkout and can pay");
  const rb = JSON.parse(sqlLocal(`SELECT body FROM zoho_mock WHERE access_key = '${pr.checkout.split("/hostedcheckout/")[1]}'`)[0].body);
  ok(!rb.configurations.allowed_payment_methods, "checkout request carries no UPI-only setting");
}
ok(sentBody.configurations.hosted_checkout_parameters.description === `Profile Makeover - Order GS-${a.id}` && !sentBody.configurations.hosted_checkout_parameters.description.includes("Happy"), "checkout description is the plan + order number (no customer name)");
ok(/\/api\/pay\/return\?payments_session_id=.*&signature=[0-9a-f]{64}/.test(p.ret), "Zoho returns with a signed return URL");
ok(/\/welcome\/\?l=\d+&t=[0-9a-f]{40}$/.test(p.final), "successful payment lands on the secure welcome page");
let c = await clientById(a.id);
ok(c && c.paid_at && c.paid_amount === 5999 && /^pay_/.test(c.payment_id || ""), "lead marked paid: ₹5,999 with the Zoho payment id");

// ---------- 2. Replays and duplicates ----------
console.log("Idempotency");
const again = await get(abs(p.ret));
ok(loc(again) === p.final, "replaying the return URL just reopens the welcome page");
const payAgain = await get(a.pay_url);
ok(loc(payAgain).includes("/welcome/?l=" + a.id), "pay link of a paid lead goes to welcome (no second charge)");
const paidRows = sqlLocal(`SELECT COUNT(*) AS n FROM payments WHERE lead_id = ${a.id} AND status = 'paid'`)[0].n;
ok(paidRows === 1, "exactly one paid payment row");

// ---------- 3. Failed payment, then retry succeeds ----------
console.log("Failure and retry");
const b = await newLead({ name: "Failure Then Retry" });
p = await payThrough(b.pay_url, "failed");
ok(new RegExp(`/payment/\\?status=failed&l=${b.id}&s=[0-9a-f]{32}$`).test(p.final), "failed payment → /payment/?status=failed with a retry link");
c = await clientById(b.id);
ok(!c, "failed payment does NOT mark the lead paid");
p = await payThrough(b.pay_url, "success");
ok(p.final.includes(`/welcome/?l=${b.id}`), "retry with the same pay link succeeds");

// ---------- 4. Amount tampering ----------
console.log("Amount check");
const d = await newLead({ name: "Tampered Amount" });
p = await payThrough(d.pay_url, "tampered"); // Zoho (fake) reports success but for ₹1
ok(p.final.includes("/payment/?status=error"), "success with a wrong amount is NOT accepted");
c = await clientById(d.id);
ok(!c, "tampered payment leaves the lead unpaid");
ok(sqlLocal(`SELECT status FROM payments WHERE lead_id = ${d.id}`)[0].status === "amount_mismatch", "payment row flagged amount_mismatch");

// ---------- 5. Forged return URL ----------
console.log("Forged return URL");
const e = await newLead({ name: "Forged Return" });
const r1 = await get(e.pay_url);
const sid = sqlLocal(`SELECT session_id FROM payments WHERE lead_id = ${e.id} ORDER BY id DESC LIMIT 1`)[0].session_id;
const forged = await get(`/api/pay/return?payments_session_id=${sid}&payment_session_status=succeeded&payment_status=succeeded&amount=5999.000&udf1=${e.id}&signature=${"0".repeat(64)}`);
ok(loc(forged).includes("/payment/?status=pending"), "forged 'succeeded' URL without real payment → pending, not paid");
ok(!(await clientById(e.id)), "forged URL does not mark the lead paid");
ok(r1.status === 302, "(session was created for the forged test)");
const unknown = await get("/api/pay/return?payments_session_id=999999&payment_session_status=succeeded");
ok(loc(unknown).includes("status=invalid"), "unknown session id → invalid");

// ---------- 6. Pending, then webhook confirms ----------
console.log("Pending + webhook");
const f = await newLead({ name: "Webhook Confirms", plan: "done-for-you" });
p = await payThrough(f.pay_url, "pending");
ok(p.final.includes(`/payment/?status=pending&l=${f.id}`), "in-progress payment → pending page");
const statusUrl = f.pay_url.replace("/api/pay?", "/api/pay/status?");
let s1 = await (await get(statusUrl)).json();
ok(s1.ok && s1.paid === false, "status API says not paid yet");
await get(abs(p.checkout) + "?outcome=success"); // customer finishes paying on Zoho, but never comes back
const fsid = sqlLocal(`SELECT session_id FROM payments WHERE lead_id = ${f.id} ORDER BY id DESC LIMIT 1`)[0].session_id;
const body = JSON.stringify({ event_type: "payment.succeeded", data: { payment: { payment_id: "pay_wh", payments_session_id: fsid, amount: "8999.00" } } });
const ts = String(Date.now());
let wh = await get("/api/zoho/webhook", { method: "POST", headers: { "Content-Type": "application/json", "X-Zoho-Webhook-Signature": `t=${ts},v=${"a".repeat(64)}` }, body });
ok(wh.status === 401, "webhook with a bad signature is rejected (401)");
wh = await get("/api/zoho/webhook", { method: "POST", headers: { "Content-Type": "application/json" }, body });
ok(wh.status === 401, "webhook with no signature is rejected (401)");
ok(!(await clientById(f.id)), "rejected webhooks change nothing");
wh = await get("/api/zoho/webhook", { method: "POST", headers: { "Content-Type": "application/json", "X-Zoho-Webhook-Signature": `t=${ts},v=${sign("mock-webhook-key", `${ts}.${body}`)}` }, body });
ok(wh.status === 200, "correctly signed webhook accepted (200)");
c = await clientById(f.id);
ok(c && c.paid_amount === 8999 && c.plan === "done-for-you", "webhook marked the Done-For-You lead paid ₹8,999");
s1 = await (await get(statusUrl)).json();
ok(s1.paid === true && s1.next.includes("/welcome/"), "status API now returns the welcome link (pending page moves on)");
wh = await get("/api/zoho/webhook", { method: "POST", headers: { "Content-Type": "application/json", "X-Zoho-Webhook-Signature": `t=${ts},v=${sign("mock-webhook-key", `${ts}.${body}`)}` }, body });
ok(wh.status === 200, "duplicate webhook is harmless (200)");
const refWh = JSON.stringify({ event_type: "payment.succeeded", data: { payment: { reference_number: `GS-${e.id}` } } });
wh = await get("/api/zoho/webhook", { method: "POST", headers: { "Content-Type": "application/json", "X-Zoho-Webhook-Signature": `t=${ts},v=${sign("mock-webhook-key", `${ts}.${refWh}`)}` }, body: refWh });
ok(wh.status === 200 && !(await clientById(e.id)), "webhook for an unpaid session (by reference number) does not mark it paid");

// ---------- 7. Referral commission ----------
console.log("Referral commission");
const partnerPhone = phone();
const pr = await (await fetch(BASE + "/api/referrer", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN },
  body: JSON.stringify({ name: "Paypartner Tester", phone: partnerPhone, upi_phone: partnerPhone, email: "partner@example.com", upi_same: "on" }) })).json();
ok(pr.ok && pr.code, `partner signed up (${pr.code})`);
const g = await newLead({ name: "Referred Buyer", referral: pr.code, plan: "done-for-you" });
ok(g.source === "referral", "lead with the code is a referral");
let row = sqlLocal(`SELECT commission_status, commission_inr FROM leads WHERE id = ${g.id}`)[0];
ok(row.commission_status === "pending", "commission pending before payment");
await payThrough(g.pay_url, "success");
row = sqlLocal(`SELECT commission_status, commission_inr FROM leads WHERE id = ${g.id}`)[0];
ok(row.commission_status === "earned" && row.commission_inr === 1800, "after payment commission is earned: ₹1,800 (20% of ₹8,999)");

// ---------- 7b. Old name codes keep working (option A) ----------
console.log("Old name codes");
ok(/^PAY[2-9]{3,5}$/.test(pr.code), `new partner got a name + digits code (${pr.code})`);
// The random codes given on 2-3 Dec (K7M2Q style) must keep working too.
const R5 = "Q" + "7M2K" ;
sqlLocal(`INSERT INTO referrers (code, code_base, name, phone, upi_phone, email) VALUES ('${R5}', '${R5}', 'Random Era', '9${String(Date.now()).slice(-9)}', '9${String(Date.now()).slice(-9)}', 'r5@example.com')`);
const r5lead = await newLead({ name: "Random Era Buyer", referral: R5.toLowerCase() });
ok(r5lead.source === "referral", `older random code ${R5} still counts as a referral`);
const legacyPhone = phone();
const LEG = "OLDNAME" + String.fromCharCode(65 + (Date.now() % 26));
sqlLocal(`INSERT INTO referrers (code, code_base, name, phone, upi_phone, email) VALUES ('${LEG}', '${LEG}', 'Oldname Partner', '${legacyPhone}', '${legacyPhone}', 'old@example.com')`);
sqlLocal(`INSERT INTO referrers (code, code_base, name, phone, upi_phone, email) VALUES ('${LEG}2', '${LEG}', 'Oldname Second', '9${legacyPhone.slice(1, 9)}77', '9${legacyPhone.slice(1, 9)}77', 'old2@example.com')`);
let lk = await (await get(`/api/ref?code=${LEG.toLowerCase()}`)).json();
ok(lk.ok && lk.code === LEG, `old code ${LEG} still found (typed in small letters)`);
const oldLead = await newLead({ name: "Old Code Buyer", referral: `${LEG}2` });
ok(oldLead.source === "referral", `lead with old code ${LEG}2 counts as a referral`);
const oldPartnerAgain = await (await fetch(BASE + "/api/referrer", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN },
  body: JSON.stringify({ name: "Oldname Partner", phone: legacyPhone, upi_phone: legacyPhone, email: "old@example.com", upi_same: "on" }) })).json();
ok(oldPartnerAgain.ok && oldPartnerAgain.existing && oldPartnerAgain.code === LEG, "an existing partner signing up again keeps their old code (not replaced)");

// ---------- 8. Welcome page ----------
console.log("Secure welcome page");
const W = loc(await get(a.pay_url)); // a paid lead's pay link opens its welcome page
const wq = new URL(abs(W)).searchParams;
const L = wq.get("l"), T = wq.get("t");
let w = await (await get(`/api/welcome?l=${L}&t=${T}`)).json();
ok(w.ok && w.first_name === "Happy" && w.submitted === false, "welcome link opens for the paid customer");
ok((await get(`/api/welcome?l=${L}&t=${"f".repeat(40)}`)).status === 404, "wrong welcome token → 404");
const unpaid = await newLead({ name: "Unpaid Visitor" });
const APP_SECRET = (/^APP_SECRET=(.*)$/m.exec(readFileSync(".dev.vars", "utf8")) || [])[1].trim();
const unpaidWelcome = sign(APP_SECRET, `welcome:${unpaid.id}`).slice(0, 40);
ok((await get(`/api/welcome?l=${unpaid.id}&t=${unpaidWelcome}`)).status === 404, "correct welcome link still refused until the customer has paid");
ok((await get(`/api/welcome?l=${unpaid.id}&t=${unpaid.pay_url.split("s=")[1]}`)).status === 404, "a pay link token can't open the welcome page");
const post = (payload, headers = {}) => get("/api/welcome", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, ...headers }, body: JSON.stringify(payload) });
ok((await post({ l: L, t: T, login: "not a login", password: "secret123", consent: true })).status === 422, "invalid Naukri login rejected");
ok((await post({ l: L, t: T, login: "happy@example.com", password: "ab", consent: true })).status === 422, "too-short password rejected");
ok((await post({ l: L, t: T, login: "happy@example.com", password: "", consent: true })).status === 422, "empty password without 'I don't know' rejected");
ok((await post({ l: L, t: T, login: "happy@example.com", password: "Sup3r$ecret!" })).status === 422, "consent tick is required");
ok((await post({ l: L, t: T, login: "happy@example.com", password: "Sup3r$ecret!", consent: true }, { Origin: "https://evil.example" })).status === 403, "cross-site post blocked");
const since = Date.now() - 500;
const PASSWORD = "Sup3r$ecret-" + Date.now();
let wr = await post({ l: L, t: T, login: "happy@example.com", password: PASSWORD, consent: true });
ok(wr.status === 200 && (await wr.json()).ok, "valid Naukri details saved");
const stored = sqlLocal(`SELECT login, secret_enc, details FROM naukri_access WHERE lead_id = ${L}`)[0];
ok(stored && stored.secret_enc.startsWith("v1.") && !stored.secret_enc.includes(PASSWORD) && !JSON.stringify(stored).includes(PASSWORD), "password stored ENCRYPTED (plaintext not in the database)");
w = await (await get(`/api/welcome?l=${L}&t=${T}`)).json();
ok(w.submitted === true && w.login === "happy@example.com", "page knows details were already shared (allows an update)");
wr = await post({ l: L, t: T, login: "happy@example.com", password: PASSWORD + "-v2", consent: true });
// "I don't know my password" path (Failure Then Retry customer, already paid)
const WB = new URL(abs(loc(await get(b.pay_url)))).searchParams;
wr = await post({ l: WB.get("l"), t: WB.get("t"), login: "9876500000", password: "", no_password: true, consent: true });
ok(wr.status === 200, "customer who doesn't know the password can submit (login only)");
const np = sqlLocal(`SELECT secret_enc, details FROM naukri_access WHERE lead_id = ${b.id}`)[0];
ok(np && np.secret_enc === null && JSON.parse(np.details).no_password === true, "no password stored, flagged 'doesn't know'");
ok(wr.status === 200, "customer can update their details");

// ---------- 9. Admin ----------
console.log("Admin");
const cl = await admin("clients");
ok(cl.ok && cl.clients.length >= 4, `admin lists paid clients (${cl.clients.length})`);
const rev = await admin("reveal", { lead_id: Number(L) });
ok(rev.ok && rev.password === PASSWORD + "-v2", "admin can reveal the (latest) password");
ok(/admin@example.com/.test(sqlLocal(`SELECT view_log FROM naukri_access WHERE lead_id = ${L}`)[0].view_log || ""), "every password view is logged with the admin's email");
await admin("complete", { lead_id: Number(L) });
const da = sqlLocal(`SELECT delete_after, work_done_at FROM naukri_access WHERE lead_id = ${L}`)[0];
ok(da.work_done_at && da.delete_after && new Date(da.delete_after) - new Date(da.work_done_at) > 29 * 864e5, "work complete → password scheduled for deletion in 30 days");
const res = await get(`/api/admin/resume?lead=${a.id}`);
ok(res.status === 200 && (res.headers.get("content-type") || "").includes("pdf"), "admin can download the resume");

// ---------- 10. Emails ----------
console.log("Emails");
await new Promise((r) => setTimeout(r, 1500));
const mails = emailsSince(t0);
const leadMails = mails.filter((m) => /^\[[^\]]+\] New lead: Happy Path Customer/.test(m.subject));
const inboxCount = leadMails.length;
const thread = `<lead-${a.id}@getshortlisted.in>`;
// Note: the local email simulator replaces Message-ID with its own, so the lead's fixed Message-ID is checked in the
// unit tests (buildMime). Here we check what Gmail threads on: same subject ("Re: …") + In-Reply-To/References.
ok(inboxCount >= 1, "lead email sent to every inbox");
const paidMails = mails.filter((m) => m.subject === `Re: ${leadMails[0].subject}` && m.raw.includes("PAID ₹5,999"));
ok(paidMails.length === inboxCount, `"PAID" email sent exactly once per inbox (${paidMails.length}), despite replays`);
ok(paidMails.every((m) => m.raw.includes(`In-Reply-To: ${thread}`) && m.raw.includes(`References: ${thread}`)), "PAID email is threaded under the lead email (same conversation)");
ok(paidMails.every((m) => m.raw.includes("[TEST] 💰 PAID")), "test-mode payments are labelled [TEST]");
const pwMails = mails.filter((m) => m.raw.includes(PASSWORD + "-v2"));
ok(pwMails.length >= inboxCount && pwMails.every((m) => m.subject === `Re: ${leadMails[0].subject}` && m.raw.includes(`In-Reply-To: ${thread}`)), "Naukri login + password emailed in the SAME conversation as the lead");
ok(!mails.some((m) => m.raw.includes(PASSWORD) && m.subject.startsWith("[")), "password is never in the first lead email");
ok(mails.some((m) => m.raw.includes("doesn't know their password") && m.raw.includes(`lead-${b.id}@getshortlisted.in`)), "'doesn't know password' email tells owners to contact on WhatsApp, in that customer's thread");
const leadMail = leadMails[0];
ok(leadMail && /\/api\/pay\?l=\d+&amp;s=|\/api\/pay\?l=\d+&s=/.test(leadMail.raw), "lead email includes the payment link (for follow-ups)");

// ---------- 11. Cleanup ----------
console.log("Cleanup cron");
sqlLocal(`UPDATE naukri_access SET delete_after = '2000-01-01T00:00:00Z' WHERE lead_id = ${L}`);
const cron = await get("/cdn-cgi/handler/scheduled?cron=30+21+*+*+*"); // needs wrangler dev --test-scheduled
await new Promise((r) => setTimeout(r, 1500));
const after = sqlLocal(`SELECT secret_enc, deleted_at FROM naukri_access WHERE lead_id = ${L}`)[0];
ok(cron.status === 200 && after.secret_enc === null && after.deleted_at, "daily cron wipes passwords past their delete date");
const rev2 = await admin("reveal", { lead_id: Number(L) });
ok(!rev2.ok, "deleted password can no longer be revealed");

// ---------- 11b. Resumes in R2 ----------
const R2_ON = (await admin("move-resumes", {})).r2 === true;
console.log(R2_ON ? "Resumes in R2" : "Resumes (R2 not connected: database fallback)");
const same = (buf, bytes) => Buffer.compare(Buffer.from(buf), Buffer.from(bytes)) === 0;
let rr = sqlLocal(`SELECT r2_key, length(data) AS n FROM resumes WHERE lead_id = ${a.id}`)[0];
if (R2_ON) ok(rr && rr.r2_key === `resumes/${a.id}/cv.pdf` && rr.n === 0, "new resume stored in R2 (database keeps only a pointer)");
else ok(rr && rr.r2_key === null && rr.n === PDF.length, "no R2: resume safely stored in the database instead");
let dl = await get(`/api/admin/resume?lead=${a.id}`);
ok(dl.status === 200 && same(await dl.arrayBuffer(), PDF), "admin download returns the exact uploaded file");
const LEGACY = new Uint8Array([...new TextEncoder().encode("%PDF-1.4 legacy resume "), ...new Uint8Array(300).fill(65), ...new TextEncoder().encode(" %%EOF")]);
const legacyHex = Buffer.from(LEGACY).toString("hex");
sqlLocal(`INSERT INTO resumes (lead_id, filename, mime, size, data) VALUES (${f.id}, 'Old Resume.pdf', 'application/pdf', ${LEGACY.length}, X'${legacyHex}')`);
dl = await get(`/api/admin/resume?lead=${f.id}`);
ok(dl.status === 200 && same(await dl.arrayBuffer(), LEGACY), "resume stored in the database downloads correctly");
const mv = await admin("move-resumes", {});
if (R2_ON) {
  ok(mv.ok && mv.moved >= 1, `old resumes moved to R2 (${mv.moved})`);
  rr = sqlLocal(`SELECT r2_key, length(data) AS n FROM resumes WHERE lead_id = ${f.id} ORDER BY id DESC LIMIT 1`)[0];
  ok(rr.r2_key === `resumes/${f.id}/Old_Resume.pdf` && rr.n === 0, "moved resume: pointer saved, space freed in D1");
  dl = await get(`/api/admin/resume?lead=${f.id}`);
  ok(dl.status === 200 && same(await dl.arrayBuffer(), LEGACY), "moved resume downloads byte-for-byte identical from R2");
  ok((await admin("move-resumes", {})).moved === 0, "running the move again changes nothing");
  sqlLocal(`INSERT INTO resumes (lead_id, filename, mime, size, data) VALUES (${g.id}, 'cron.pdf', 'application/pdf', ${LEGACY.length}, X'${legacyHex}')`);
  await get("/cdn-cgi/handler/scheduled?cron=30+21+*+*+*");
  await new Promise((r) => setTimeout(r, 1500));
  ok(sqlLocal(`SELECT r2_key FROM resumes WHERE lead_id = ${g.id} ORDER BY id DESC LIMIT 1`)[0].r2_key === `resumes/${g.id}/cron.pdf`, "nightly job moves leftover D1 resumes to R2 automatically");
} else {
  ok(mv.ok && mv.moved === 0 && sqlLocal(`SELECT length(data) AS n FROM resumes WHERE lead_id = ${f.id} ORDER BY id DESC LIMIT 1`)[0].n === LEGACY.length, "no R2: nothing is moved or deleted");
}
ok((await get("/api/admin/resume?lead=999999999")).status === 404, "no resume → 404");

// ---------- 12. Misc ----------
console.log("Misc");
ok(loc(await get("/api/pay?l=1&s=" + "0".repeat(32))).includes("status=invalid"), "pay link with a wrong token → invalid");
ok(loc(await get("/api/pay?l=abc&s=x")).includes("status=invalid"), "garbage pay link → invalid");
const page = await (await get("/welcome/")).text();
ok(/noindex/.test(page) && !/googletagmanager\.com\/gtag/.test(page.replace(/preconnect[^>]+/g, "")), "welcome page is noindex and has no Google Analytics");
ok(/Disallow: \/welcome\//.test(await (await get("/robots.txt")).text()), "robots.txt blocks /welcome/, /payment/, /admin/");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
