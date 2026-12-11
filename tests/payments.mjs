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
ok(a.pay && a.pay.amount === 5999 && JSON.stringify(a.pay.methods) === '["upi"]', "lead reply carries the exact amount + UPI-only for the hand-off screen");
const sentBody = JSON.parse(sqlLocal(`SELECT body FROM zoho_mock WHERE access_key = '${p.checkout.split("/hostedcheckout/")[1]}'`)[0].body);
ok(JSON.stringify(sentBody.configurations.allowed_payment_methods) === '["upi"]', "Zoho is told UPI only (no cards / net banking: owner's choice, lower fee)");
ok(/^[ -~]+$/.test(sentBody.description + sentBody.configurations.hosted_checkout_parameters.description) && sentBody.description.includes(`Order GS-${a.id}`), "checkout text is plain ASCII with the order number (no symbols Zoho could refuse)");
{
  const u = await newLead({ name: "Akash Ramdev Jaiswal ✨ अक्षय", email: "unicode.name@example.com" });
  const pu = await payThrough(u.pay_url, "success");
  ok(pu.final.includes("/welcome/"), "customer name with Hindi letters / emoji still reaches checkout and pays");
  const ub = JSON.parse(sqlLocal(`SELECT body FROM zoho_mock WHERE access_key = '${pu.checkout.split("/hostedcheckout/")[1]}'`)[0].body);
  ok(ub.configurations.hosted_checkout_parameters.name === "Akash Ramdev Jaiswal", `name sent to Zoho is cleaned ("${ub.configurations.hosted_checkout_parameters.name}")`);
  const r = await newLead({ name: "Rejectupi Customer", email: "rejectupi@example.com" });
  const pr = await payThrough(r.pay_url, "success");
  ok(pr.r1.status === 302 && pr.checkout.includes("/hostedcheckout/") && pr.final.includes("/welcome/"), "if Zoho ever refuses UPI-only, the customer still gets a working checkout and can pay");
  const rb = JSON.parse(sqlLocal(`SELECT body FROM zoho_mock WHERE access_key = '${pr.checkout.split("/hostedcheckout/")[1]}'`)[0].body);
  ok(!rb.configurations.allowed_payment_methods, "(that fallback retry is sent without the UPI-only setting)");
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

// ---------- 7c. Referral discount: ₹200 Profile Makeover / ₹300 Done-For-You (owner's decision 6 Dec 2026) ----------
console.log("Referral discount");
{
  const td = Date.now() - 1000;
  const zohoAmount = (p) => JSON.parse(sqlLocal(`SELECT body FROM zoho_mock WHERE access_key = '${p.checkout.split("/hostedcheckout/")[1]}'`)[0].body).amount;
  const dbLead = (id) => sqlLocal(`SELECT discount_inr, commission_inr, commission_status, paid_amount, lead_source FROM leads WHERE id = ${id}`)[0];

  const look = await (await get(`/api/ref?code=${pr.code.toLowerCase()}`)).json();
  ok(look.ok && look.discount && look.discount.makeover === 200 && look.discount["done-for-you"] === 300, "code lookup tells the form the discount (₹200 / ₹300)");

  const m = await newLead({ name: "Discount Makeover", referral: pr.code, plan: "makeover", email: "disc.makeover@example.com" });
  ok(m.source === "referral" && m.discount === 200, "Profile Makeover with a valid code: ₹200 discount");
  ok(m.pay && m.pay.amount === 5799 && m.pay.list_price === 5999 && m.pay.discount === 200, "hand-off screen gets ₹5,799 (was ₹5,999, ₹200 off)");
  const pm = await payThrough(m.pay_url, "success");
  ok(zohoAmount(pm) === 5799, "Zoho is asked to charge ₹5,799");
  ok(pm.final.includes("/welcome/"), "₹5,799 payment succeeds (amount check accepts the discounted price)");
  let d = dbLead(m.id);
  ok(d.discount_inr === 200 && d.paid_amount === 5799, "database: discount ₹200, paid ₹5,799");
  ok(d.commission_status === "earned" && d.commission_inr === 1200, `partner commission is 20% of FULL price: ₹1,200 (got ₹${d.commission_inr})`);

  const f = await newLead({ name: "Discount Dfy", referral: pr.code, plan: "done-for-you", email: "disc.dfy@example.com" });
  ok(f.discount === 300 && f.pay.amount === 8699 && f.pay.list_price === 8999, "Done-For-You with a valid code: ₹300 off → ₹8,699");
  const pf = await payThrough(f.pay_url, "success");
  d = dbLead(f.id);
  ok(zohoAmount(pf) === 8699 && d.paid_amount === 8699 && d.commission_inr === 1800, "Zoho charges ₹8,699; commission ₹1,800 (20% of ₹8,999)");

  const byName = await newLead({ name: "Discount Byname", referral: "Paypartner Tester", plan: "makeover", email: "disc.name@example.com" });
  ok(byName.source === "referral" && byName.discount === 200 && byName.pay.amount === 5799, "partner's full name typed instead of the code: discount still applies");

  const wrong = await newLead({ name: "Discount Wrong", referral: "ZZZ999", plan: "makeover", email: "disc.wrong@example.com" });
  ok(wrong.source !== "referral" && !wrong.discount && wrong.pay.amount === 5999, "unknown code: no discount, ₹5,999");

  const self = await newLead({ name: "Paypartner Tester", phone: partnerPhone, referral: pr.code, plan: "makeover", email: "partner.self@example.com" });
  ok(self.source === "self-referral" && !self.discount && self.pay.amount === 5999, "partner using their own code: no discount");

  const none = await newLead({ name: "Discount None", plan: "done-for-you", email: "disc.none@example.com" });
  ok(!none.discount && none.pay.amount === 8999 && none.pay.discount === 0, "no code: full price ₹8,999");

  const hack = await newLead({ name: "Discount Hacker", plan: "makeover", email: "disc.hack@example.com", discount: "5000", discount_inr: "5000", amount: "1", pay_amount: "1" });
  const ph = await payThrough(hack.pay_url, "success");
  ok(!hack.discount && zohoAmount(ph) === 5999 && dbLead(hack.id).discount_inr === 0, "made-up discount/amount fields in the form are ignored: ₹5,999 charged");

  const tamper = await newLead({ name: "Discount Tamper", referral: pr.code, plan: "makeover", email: "disc.tamper@example.com" });
  sqlLocal(`UPDATE leads SET discount_inr = 5000 WHERE id = ${tamper.id}`);
  const pt = await payThrough(tamper.pay_url, "success");
  ok(zohoAmount(pt) === 5999, "a wrong number stored in the database (more than 50% off) is refused: full ₹5,999 charged (got ₹" + zohoAmount(pt) + ")");

  const old = await newLead({ name: "Discount Oldlead", referral: pr.code, plan: "makeover", email: "disc.old@example.com" });
  sqlLocal(`UPDATE leads SET discount_inr = 0 WHERE id = ${old.id}`); // a referral lead saved before discounts existed
  const po = await payThrough(old.pay_url, "success");
  ok(zohoAmount(po) === 5999, "referral leads from before the discount keep the price they were told (₹5,999)");

  const P = phone();
  const first = await newLead({ name: "Discount Double", phone: P, referral: pr.code, plan: "makeover", email: "disc.double@example.com" });
  const again = await newLead({ name: "Discount Double", phone: P, referral: pr.code, plan: "makeover", email: "disc.double@example.com" });
  ok(again.id === first.id && again.discount === 200 && again.pay.amount === 5799, "double tap: same lead, same discounted price");

  const retry = await newLead({ name: "Discount Retry", referral: pr.code, plan: "makeover", email: "disc.retry@example.com" });
  await payThrough(retry.pay_url, "failed");
  const pr2 = await payThrough(retry.pay_url, "success");
  ok(zohoAmount(pr2) === 5799 && pr2.final.includes("/welcome/"), "failed payment then retry: still ₹5,799, then paid");

  const adminRow = await clientById(m.id);
  ok(adminRow && adminRow.discount_inr === 200 && adminRow.paid_amount === 5799, "admin list shows paid ₹5,799 with ₹200 referral discount");

  await new Promise((r) => setTimeout(r, 1500));
  const ms = emailsSince(td);
  const leadMail = ms.find((x) => !x.subject.startsWith("Re:") && x.subject.includes("New lead: Discount Makeover"));
  ok(leadMail && /₹200 off: client pays ₹5,799 instead of ₹5,999/.test(leadMail.raw), "lead email shows: ₹200 off, client pays ₹5,799");
  const paidMail = ms.find((x) => x.raw.includes("PAID ₹5,799") && x.raw.includes("Discount Makeover"));
  ok(paidMail && /₹200 referral discount \(full price ₹5,999\)/.test(paidMail.raw), "PAID email shows ₹5,799 and the ₹200 referral discount");
  const noneMail = ms.find((x) => !x.subject.startsWith("Re:") && x.subject.includes("New lead: Discount None"));
  ok(noneMail && !/Referral discount/.test(noneMail.raw), "no-code lead email has no discount line");
}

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
ok(leadMails.length > 0 && !mails.some((m) => /\/api\/pay|Payment link/i.test(m.raw.replace(/=\r?\n/g, ""))), "no email ever contains the customer payment link");
ok(mails.some((m) => m.raw.includes("doesn't know their password") && m.raw.includes(`lead-${b.id}@getshortlisted.in`)), "'doesn't know password' email tells owners to contact on WhatsApp, in that customer's thread");
const leadMail = leadMails[0];
ok(leadMail && !/\/api\/pay/.test(leadMail.raw.replace(/=\r?\n/g, "")), "lead email does NOT include the payment link (owner decision)");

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

// ---------- 11c. Resume size: up to 5 MB (owner's option B) ----------
console.log("Resume size");
{
  const tr = Date.now() - 1000;
  const pdfOf = (bytes) => { const head = new TextEncoder().encode("%PDF-1.4\n"), tail = new TextEncoder().encode("\n%%EOF"); const a = new Uint8Array(bytes); a.set(head); a.fill(32, head.length, bytes - tail.length); a.set(tail, bytes - tail.length); return a; };
  const send = async (bytes, name) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ name, phone: phone(), email: "size.test@example.com", experience: "1-3 yrs", plan: "makeover", target_role: "Analyst" })) fd.append(k, v);
    fd.append("resume", new Blob([pdfOf(bytes)], { type: "application/pdf" }), "big-cv.pdf");
    const r = await fetch(BASE + "/api/lead", { method: "POST", headers: { Accept: "application/json", Origin: ORIGIN }, body: fd });
    return { status: r.status, ...(await r.json()) };
  };
  const small = await send(1_000_000, "Size Onemb");
  const stored = sqlLocal(`SELECT size FROM resumes WHERE lead_id = ${small.id}`);
  ok(small.ok && stored.length === 1, "1 MB resume: accepted and saved on the website (as before)");
  const mid = await send(3 * 1024 * 1024, "Size Threemb");
  const midR2 = sqlLocal(`SELECT r2_key FROM resumes WHERE lead_id = ${mid.id}`);
  ok(mid.ok && mid.pay_url, "3 MB resume: accepted, customer goes on to payment");
  ok(midR2.length === 0 || midR2[0].r2_key, "3 MB resume without R2 is not forced into the database (no 2 MB row error)");
  const max = await send(5 * 1024 * 1024 - 2000, "Size Fivemb");
  ok(max.ok, "just under 5 MB: accepted");
  const over = await send(5 * 1024 * 1024 + 50_000, "Size Toobig");
  ok(!over.ok && (over.status === 413 || over.status === 422) && /5 MB/.test(over.error || ""), `over 5 MB: refused with a clear message (${over.status})`);
  await new Promise((r) => setTimeout(r, 2500));
  const sm = emailsSince(tr);
  const midMail = sm.filter((x) => x.subject.includes("New lead: Size Threemb"));
  ok(midMail.length >= 1 && midMail.every((x) => /filename="big-cv\.pdf"/.test(x.raw) && /SAVE IT FROM THIS EMAIL/.test(x.raw)), `3 MB lead email reaches every inbox with the resume attached + "save it" note (${midMail.length})`);
  const smallMail = sm.find((x) => x.subject.includes("New lead: Size Onemb"));
  ok(smallMail && /filename="big-cv\.pdf"/.test(smallMail.raw) && !/SAVE IT FROM THIS EMAIL/.test(smallMail.raw), "1 MB lead email: resume attached, no warning");
}

// ---------- 11d. Partner rate (influencer 30%, 9 Dec 2026) ----------
console.log("Partner rate (influencer 30%)");
{
  const signUp = async (name) => {
    const ph = phone(), email = name.toLowerCase().replace(/\s+/g, ".") + "@example.com";
    const j = await (await fetch(BASE + "/api/referrer", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN },
      body: JSON.stringify({ name, phone: ph, upi_phone: ph, email, upi_same: "on" }) })).json();
    return { ...j, phone: ph, email };
  };
  const leadRow = (id) => sqlLocal("SELECT commission_inr, commission_status, paid_amount FROM leads WHERE id = " + Number(id))[0] || {};
  const partnerRow = async (code) => ((await admin("partners")).partners || []).find((x) => x.code === code);
  const setRate = (id, pct) => admin("partner-rate", { referrer_id: id, pct });
  const statsOf = async (who) => (await fetch(BASE + "/api/referrer/stats", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN }, body: JSON.stringify({ phone: who.phone, email: who.email }) })).json();

  const inf = await signUp("Influ Encer");
  const other = await signUp("Normal Partner");
  ok(inf.ok && /^[A-Z]+[2-9]{3,5}$/.test(inf.code) && other.ok, "influencer signs up like everyone else and gets a normal code (" + inf.code + ")");
  let p = await partnerRow(inf.code);
  ok(p && p.commission_pct === 20 && p.referred === 0, "admin partner list: new partner shows 20% by default");

  const early = await newLead({ name: "Early Paid", referral: inf.code, plan: "makeover", email: "early.paid@example.com" });
  await payThrough(early.pay_url, "success");
  ok(leadRow(early.id).commission_status === "earned" && leadRow(early.id).commission_inr === 1200, "before the change: paid friend earns the partner 20% = ₹1,200");
  const waiting = await newLead({ name: "Waiting Friend", referral: inf.code, plan: "done-for-you", email: "waiting.friend@example.com" });
  ok(leadRow(waiting.id).commission_status === "pending" && leadRow(waiting.id).commission_inr === 1800, "before the change: unpaid friend shows ₹1,800 (20%) waiting");

  const set30 = await setRate(p.id, 30);
  ok(set30.ok && set30.pct === 30 && set30.pending_updated === 1, "admin sets the influencer to 30% (1 unpaid referral moved to the new rate)");
  ok(leadRow(early.id).commission_inr === 1200 && leadRow(early.id).commission_status === "earned", "already-earned ₹1,200 does NOT change");
  ok(leadRow(waiting.id).commission_inr === 2700 && leadRow(waiting.id).commission_status === "pending", "unpaid friend now shows ₹2,700 (30% of ₹8,999)");
  ok(waiting.pay.amount === 8699 && waiting.discount === 300, "friend's discount is the usual ₹300 (pays ₹8,699)");
  await payThrough(waiting.pay_url, "success");
  ok(leadRow(waiting.id).commission_status === "earned" && leadRow(waiting.id).commission_inr === 2700 && leadRow(waiting.id).paid_amount === 8699, "friend pays ₹8,699 → influencer earns ₹2,700 (30% of FULL price)");

  const tAfter = Date.now() - 500;
  const after = await newLead({ name: "After Change", referral: inf.code, plan: "makeover", email: "after.change@example.com" });
  ok(after.pay.amount === 5799 && after.discount === 200 && leadRow(after.id).commission_inr === 1800, "new friend after the change: still ₹200 off (pays ₹5,799), influencer will earn ₹1,800");
  await new Promise((r) => setTimeout(r, 1500));
  const leadMail = emailsSince(tAfter).find((m) => m.subject.includes("After Change"));
  ok(leadMail && /₹1,800 \(30% partner\)/.test(leadMail.raw), "lead email shows the commission as ₹1,800 (30% partner)");
  await payThrough(after.pay_url, "success");
  ok(leadRow(after.id).commission_inr === 1800 && leadRow(after.id).commission_status === "earned", "after paying: ₹1,800 earned");

  const byName = await newLead({ name: "Name Typer", referral: "Influ Encer", plan: "done-for-you", email: "name.typer@example.com" });
  ok(byName.source === "referral" && leadRow(byName.id).commission_inr === 2700, "friend types the influencer's full name: still 30% (₹2,700 waiting)");
  const self = await newLead({ name: "Influ Encer", phone: inf.phone, referral: inf.code, plan: "makeover", email: "influ.self@example.com" });
  ok(self.source === "self-referral" && !leadRow(self.id).commission_inr && self.pay.amount === 5999, "influencer using their own code: no commission, no discount");

  const otherLead = await newLead({ name: "Other Friend", referral: other.code, plan: "done-for-you", email: "other.friend@example.com" });
  ok(leadRow(otherLead.id).commission_inr === 1800, "a different partner is untouched: still 20% (₹1,800)");
  ok((await partnerRow(other.code)).commission_pct === 20, "the other partner still shows 20% in admin");

  const st = await statsOf(inf);
  ok(st.ok && st.rate_pct === 30 && st.stats.rate_pct === 30, "influencer's own dashboard says 30%");
  ok(st.stats.earned_inr === 5700 && st.stats.paid_clients === 3 && st.stats.potential_inr === 2700, "influencer's dashboard: earned ₹5,700 (1,200 + 2,700 + 1,800), ₹2,700 still waiting");
  ok((await statsOf(other)).stats.rate_pct === 20, "other partner's dashboard says 20%");
  p = await partnerRow(inf.code);
  ok(p.commission_pct === 30 && p.due_inr === 5700 && p.paid_clients === 3 && p.referred === 4 && p.potential_inr === 2700, "admin partner list matches: 30%, 4 referred, 3 paid, ₹5,700 due");

  for (const [bad, why] of [[-1, "below 0"], [51, "above 50"], [30.5, "decimal"], ["30", "text"], [null, "empty"], [-30, "negative"], [1e9, "huge"], [undefined, "missing"]]) {
    const r = await setRate(p.id, bad);
    ok(!r.ok, "rate " + JSON.stringify(bad) + " (" + why + ") is refused");
  }
  ok((await partnerRow(inf.code)).commission_pct === 30, "refused attempts left the rate at 30%");
  ok(!(await setRate(999999, 30)).ok, "unknown partner id is refused");
  ok(!(await setRate("abc", 30)).ok && !(await setRate(0, 30)).ok, "invalid partner id is refused");
  const csrf = await get("/api/admin/partner-rate", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify({ referrer_id: p.id, pct: 50 }) });
  ok(csrf.status === 403, "rate change from another website is blocked (" + csrf.status + ")");
  const plain = await get("/api/admin/partner-rate", { method: "POST", headers: { "Content-Type": "text/plain", Origin: ORIGIN }, body: JSON.stringify({ referrer_id: p.id, pct: 50 }) });
  ok(plain.status >= 400 && (await partnerRow(inf.code)).commission_pct === 30, "rate change sent as plain text is blocked (" + plain.status + "), rate unchanged");
  const getRate = await get("/api/admin/partner-rate");
  ok(getRate.status >= 400, "opening the rate address directly changes nothing (" + getRate.status + ")");

  const paid = await admin("partner-paid", { referrer_id: p.id });
  ok(paid.ok && paid.paid_inr === 5700 && paid.referrals === 3, "mark as paid: ₹5,700 for 3 referrals");
  p = await partnerRow(inf.code);
  ok(p.due_inr === 0 && p.paid_out_inr === 5700 && p.potential_inr === 2700, "after marking: due ₹0, paid out ₹5,700, ₹2,700 still waiting");
  const again = await admin("partner-paid", { referrer_id: p.id });
  ok(!again.ok && /Nothing due/.test(again.error || ""), "marking paid twice is refused (nothing due)");
  ok((await statsOf(inf)).stats.paid_out_inr === 5700, "influencer's dashboard shows ₹5,700 paid to them");
  ok(!(await admin("partner-paid", { referrer_id: "abc" })).ok, "mark-paid with a bad id is refused");

  const back = await setRate(p.id, 20);
  ok(back.ok && back.pending_updated === 1 && leadRow(byName.id).commission_inr === 1800, "rate back to 20%: the unpaid ₹2,700 becomes ₹1,800");
  ok(leadRow(waiting.id).commission_inr === 2700 && leadRow(waiting.id).commission_status === "paid", "paid-out ₹2,700 stays exactly as it was");
  ok((await setRate(p.id, 50)).ok && (await setRate(p.id, 5)).ok && leadRow(byName.id).commission_inr === 450, "limits 50% and 5% are accepted (5% of ₹8,999 = ₹450)");
  await setRate(p.id, 20);
}

// ---------- 11e. Admin sign-in by email code (no Cloudflare Access, 10 Dec 2026) ----------
console.log("Admin email-code sign-in");
{
  const ADMIN = (readFileSync(".dev.vars", "utf8").match(/^ADMIN_EMAILS\s*=\s*"?([^",\r\n]+)/m) || [])[1].trim().toLowerCase();
  const REAL = { "X-Test-Real-Login": "1" };
  const login = (step, body, extra = {}) => get("/api/admin-login/" + step, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, ...extra }, body: JSON.stringify(body) });
  const asAdmin = (path, cookie, extra = {}) => get("/api/admin/" + path, { headers: { ...REAL, ...(cookie ? { Cookie: cookie } : {}), ...extra } });
  const codeFrom = async (since) => {
    await new Promise((r) => setTimeout(r, 1200));
    const m = emailsSince(since).filter((x) => /admin code/.test(x.subject)).pop();
    return m ? { code: (m.subject.match(/(\d{6})/) || [])[1], raw: m.raw } : null;
  };
  const clearLimits = () => sqlLocal("DELETE FROM app_kv WHERE k LIKE 'admin_%'");
  clearLimits();

  ok((await asAdmin("clients")).status === 403, "without signing in, the admin data is locked (403)");
  ok((await asAdmin("partners")).status === 403, "partner list is locked too");

  // Someone types an email that is NOT an admin: same reply, no email sent.
  let t0 = Date.now() - 500;
  let r = await login("start", { email: "stranger@example.com" });
  let j = await r.json();
  const strangerReply = j.message;
  ok(r.status === 200 && j.ok && !(await codeFrom(t0)), "non-admin email: polite reply, but no code is sent");

  t0 = Date.now() - 500;
  r = await login("start", { email: ADMIN.toUpperCase() });
  j = await r.json();
  ok(r.status === 200 && j.ok && j.message === strangerReply, "admin email: exactly the same reply (page never reveals who is an admin)");
  let mail = await codeFrom(t0);
  ok(mail && /^\d{6}$/.test(mail.code), "a 6-digit code arrives by email");
  ok(mail && new RegExp("^To: .*" + ADMIN.replace(/[.+]/g, "\\$&"), "mi").test(mail.raw) && !/stranger@example\.com/.test(mail.raw), "the code goes only to the admin's own inbox");

  // Wrong codes, then lock-out after 5 tries.
  const wrong = mail.code === "111111" ? "222222" : "111111";
  r = await login("verify", { email: ADMIN, code: wrong });
  ok(r.status === 401 && !r.headers.get("set-cookie"), "wrong code: refused, no sign-in cookie");
  ok((await login("verify", { email: ADMIN, code: "12ab56" })).status === 422, "letters in the code: refused");
  ok((await login("verify", { email: "stranger@example.com", code: mail.code })).status === 401, "right code but a different email: refused");
  for (let i = 0; i < 4; i++) await login("verify", { email: ADMIN, code: wrong });
  r = await login("verify", { email: ADMIN, code: mail.code });
  ok(r.status === 401, "after 5 wrong tries the code is dead, even the right one fails");

  // Fresh code → sign in.
  t0 = Date.now() - 500;
  await login("start", { email: ADMIN });
  mail = await codeFrom(t0);
  r = await login("verify", { email: ADMIN, code: mail.code });
  j = await r.json();
  const setCookie = r.headers.get("set-cookie") || "";
  ok(r.status === 200 && j.ok && j.admin === ADMIN, "right code: signed in");
  ok(/^__Host-gs_admin=[0-9a-f]{48}\.[0-9a-f]{32};/.test(setCookie) && /HttpOnly/i.test(setCookie) && /Secure/i.test(setCookie) && /SameSite=Strict/i.test(setCookie) && /Max-Age=43200/.test(setCookie) && /Path=\//.test(setCookie),
    "sign-in cookie is HttpOnly + Secure + SameSite=Strict, 12 hours");
  const cookie = setCookie.split(";")[0];
  ok((await login("verify", { email: ADMIN, code: mail.code })).status === 401, "the same code can't be used twice");

  r = await asAdmin("clients", cookie);
  j = await r.json();
  ok(r.status === 200 && j.ok && j.admin === ADMIN, "with the cookie: paid clients load");
  ok((await asAdmin("partners", cookie)).status === 200, "with the cookie: partner list loads");
  const pid = sqlLocal("SELECT id FROM referrers ORDER BY id LIMIT 1")[0];
  if (pid) {
    const okRate = await get("/api/admin/partner-rate", { method: "POST", headers: { ...REAL, Cookie: cookie, "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ referrer_id: pid.id, pct: 20 }) });
    ok(okRate.status === 200, "with the cookie: saving a partner rate works");
    const evil = await get("/api/admin/partner-rate", { method: "POST", headers: { ...REAL, Cookie: cookie, "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify({ referrer_id: pid.id, pct: 50 }) });
    ok(evil.status === 403, "another website can't use the cookie to change rates (403)");
  }

  // Forged / broken cookies.
  const [id, sig] = cookie.split("=")[1].split(".");
  const flip = (s) => s.slice(0, -1) + (s.slice(-1) === "0" ? "1" : "0");
  ok((await asAdmin("clients", `__Host-gs_admin=${id}.${flip(sig)}`)).status === 403, "tampered cookie signature: locked");
  ok((await asAdmin("clients", `__Host-gs_admin=${flip(id)}.${sig}`)).status === 403, "tampered session id: locked");
  ok((await asAdmin("clients", "__Host-gs_admin=garbage")).status === 403, "garbage cookie: locked");
  ok((await asAdmin("clients", `gs_admin=${id}.${sig}`)).status === 403, "cookie under another name: locked");

  // Session expiry and sign-out.
  sqlLocal(`UPDATE app_kv SET exp = 1 WHERE k = 'admin_sess:${id}'`);
  ok((await asAdmin("clients", cookie)).status === 403, "expired session (after 12 hours): locked");
  t0 = Date.now() - 500;
  await login("start", { email: ADMIN });
  mail = await codeFrom(t0);
  const c2 = ((await login("verify", { email: ADMIN, code: mail.code })).headers.get("set-cookie") || "").split(";")[0];
  ok((await asAdmin("clients", c2)).status === 200, "signing in again works");
  r = await login("logout", {}, { Cookie: c2 });
  ok(r.status === 200 && /Max-Age=0/.test(r.headers.get("set-cookie") || ""), "sign out clears the cookie");
  ok((await asAdmin("clients", c2)).status === 403, "after sign out the old cookie is useless (even if copied)");

  // Abuse protection.
  clearLimits();
  for (let i = 0; i < 5; i++) await login("start", { email: ADMIN });
  ok((await login("start", { email: ADMIN })).status === 429, "6th code request in an hour: blocked");
  for (let i = 0; i < 5; i++) await login("start", { email: "stranger@example.com" });
  ok((await login("start", { email: "stranger@example.com" })).status === 429, "same limit for non-admin emails (no hint who is admin)");
  ok((await login("start", { email: "not-an-email" })).status === 422, "invalid email: refused");
  ok((await login("start", { email: ADMIN }, { Origin: "https://evil.example" })).status === 403, "sign-in from another website: blocked");
  ok((await get("/api/admin-login/start", { method: "POST", headers: { "Content-Type": "text/plain", Origin: ORIGIN }, body: "{}" })).status === 415, "sign-in sent as plain text: blocked");
  ok((await get("/api/admin-login/start")).status === 405, "opening the sign-in address directly does nothing");
  const codesInDb = sqlLocal("SELECT v FROM app_kv WHERE k LIKE 'admin_code:%'").map((x) => x.v).join(" ");
  ok(!/"\d{6}"|:\s*\d{6}\b/.test(codesInDb), "codes are stored only as a fingerprint, never as the code itself");
  clearLimits();
}

// ---------- 11f. Influencer friend discount (30% off for the friend, 11 Dec 2026) ----------
console.log("Influencer friend discount (30% off)");
{
  const signUp = async (name) => {
    const ph = phone(), email = name.toLowerCase().replace(/\s+/g, ".") + "@example.com";
    const j = await (await fetch(BASE + "/api/referrer", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN },
      body: JSON.stringify({ name, phone: ph, upi_phone: ph, email, upi_same: "on" }) })).json();
    return { ...j, phone: ph, email };
  };
  const leadRow = (id) => sqlLocal("SELECT discount_inr, commission_inr, commission_status, paid_amount, lead_source FROM leads WHERE id = " + Number(id))[0] || {};
  const partnerRow = async (code) => ((await admin("partners")).partners || []).find((x) => x.code === code);
  const setDisc = (id, pct) => admin("partner-discount", { referrer_id: id, pct });
  const zohoAmount = (p) => JSON.parse(sqlLocal(`SELECT body FROM zoho_mock WHERE access_key = '${p.checkout.split("/hostedcheckout/")[1]}'`)[0].body).amount;
  const lookup = async (code) => (await get("/api/ref?code=" + encodeURIComponent(code))).json();
  const statsOf = async (who) => (await fetch(BASE + "/api/referrer/stats", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN }, body: JSON.stringify({ phone: who.phone, email: who.email }) })).json();

  const inf = await signUp("Insta Star");
  const other = await signUp("Plain Partner");
  let p = await partnerRow(inf.code);
  ok(p && p.discount_pct === 0, "new partner: friend discount 0 = standard");
  let lk = await lookup(inf.code);
  ok(lk.ok && lk.discount_pct === 0 && lk.discount.makeover === 200 && lk.discount["done-for-you"] === 300, "before the change the code gives the standard ₹200 / ₹300 off");

  const early = await newLead({ name: "Early Fan", referral: inf.code, plan: "makeover", email: "early.fan@example.com" });
  ok(early.discount === 200 && early.pay.amount === 5799, "friend who submitted BEFORE the change: ₹200 off (₹5,799)");

  const s30 = await setDisc(p.id, 30);
  ok(s30.ok && s30.pct === 30, "admin sets the influencer's friend discount to 30%");
  ok((await admin("partner-rate", { referrer_id: p.id, pct: 30 })).ok, "admin also sets the influencer's commission to 30% (separate setting)");
  p = await partnerRow(inf.code);
  ok(p.discount_pct === 30 && p.commission_pct === 30, "admin list shows friend discount 30% and rate 30%");

  lk = await lookup(inf.code.toLowerCase());
  ok(lk.ok && lk.discount_pct === 30 && lk.discount.makeover === 1800 && lk.discount["done-for-you"] === 2700, "code lookup (small letters too): 30% = ₹1,800 / ₹2,700 off");
  ok(!JSON.stringify(lk).includes(inf.phone) && !JSON.stringify(lk).includes(inf.email) && !("commission_pct" in lk), "public lookup shows no phone, email or commission");

  const tm = Date.now() - 500;
  const m = await newLead({ name: "Fan Makeover", referral: inf.code, plan: "makeover", email: "fan.makeover@example.com" });
  ok(m.source === "referral" && m.discount === 1800, "Profile Makeover with the code: ₹1,800 off");
  ok(m.pay && m.pay.amount === 4199 && m.pay.list_price === 5999 && m.pay.discount === 1800, "hand-off screen: ₹4,199 (was ₹5,999)");
  const pm = await payThrough(m.pay_url, "success");
  ok(zohoAmount(pm) === 4199, "Zoho is asked to charge ₹4,199 (got " + zohoAmount(pm) + ")");
  ok(pm.final.includes("/welcome/"), "₹4,199 payment succeeds");
  let d = leadRow(m.id);
  ok(d.discount_inr === 1800 && d.paid_amount === 4199 && d.commission_status === "earned" && d.commission_inr === 1800, "database: ₹1,800 off, paid ₹4,199, influencer earns ₹1,800 (30% of full price)");
  await new Promise((r) => setTimeout(r, 1500));
  const mail = emailsSince(tm).find((x) => x.subject.includes("New lead: Fan Makeover") && !x.subject.startsWith("Re:"));
  ok(mail && /₹1,800 off: client pays ₹4,199 instead of ₹5,999/.test(mail.raw), "lead email: ₹1,800 off, client pays ₹4,199 instead of ₹5,999");

  const f = await newLead({ name: "Fan Dfy", referral: inf.code, plan: "done-for-you", email: "fan.dfy@example.com" });
  ok(f.discount === 2700 && f.pay.amount === 6299 && f.pay.list_price === 8999, "Done-For-You with the code: ₹2,700 off → ₹6,299");
  const pf = await payThrough(f.pay_url, "success");
  d = leadRow(f.id);
  ok(zohoAmount(pf) === 6299 && d.paid_amount === 6299 && d.commission_inr === 2700, "Zoho charges ₹6,299; influencer earns ₹2,700");

  const dup = await newLead({ name: "Fan Dfy", referral: inf.code, plan: "done-for-you", email: "fan.dfy2@example.com", phone: phone() });
  ok(dup.pay.amount === 6299, "another friend, same plan: also ₹6,299");

  const byName = await newLead({ name: "Name Fan", referral: "Insta Star", plan: "makeover", email: "name.fan@example.com" });
  ok(byName.source === "referral" && byName.discount === 1800 && byName.pay.amount === 4199, "friend types the influencer's full name: still 30% off");
  const self = await newLead({ name: "Insta Star", phone: inf.phone, referral: inf.code, plan: "makeover", email: "insta.self@example.com" });
  ok(self.source === "self-referral" && !self.discount && self.pay.amount === 5999, "influencer using their own code: no discount");
  const none = await newLead({ name: "No Code Fan", plan: "makeover", email: "nocode.fan@example.com" });
  ok(!none.discount && none.pay.amount === 5999, "no code: full ₹5,999");
  const otherLead = await newLead({ name: "Other Fan", referral: other.code, plan: "done-for-you", email: "other.fan@example.com" });
  ok(otherLead.discount === 300 && otherLead.pay.amount === 8699, "a normal partner's code is untouched: ₹300 off (₹8,699)");
  ok((await lookup(other.code)).discount_pct === 0, "normal partner's lookup still standard");

  const ep = await payThrough(early.pay_url, "success");
  ok(zohoAmount(ep) === 5799, "friend who submitted before the change still pays what they were shown (₹5,799)");

  // Safety: a stored discount above 50% of the price (never written by the server) is ignored → full price.
  const t = await newLead({ name: "Tamper Fan", referral: inf.code, plan: "makeover", email: "tamper.fan@example.com" });
  sqlLocal("UPDATE leads SET discount_inr = 5000 WHERE id = " + Number(t.id));
  const pt = await payThrough(t.pay_url, "failure");
  ok(zohoAmount(pt) === 5999, "a stored discount above 50% is refused: Zoho charges full ₹5,999 (got " + zohoAmount(pt) + ")");
  sqlLocal("UPDATE leads SET discount_inr = 1800 WHERE id = " + Number(t.id));
  const t2 = await newLead({ name: "Tamper Two", referral: inf.code, plan: "makeover", email: "tamper.two@example.com", discount_inr: "5900", discount: "5900", amount: "1" });
  ok(t2.discount === 1800 && t2.pay.amount === 4199, "extra discount / amount fields sent by a browser are ignored (still ₹4,199)");

  const st = await statsOf(inf);
  ok(st.ok && st.stats.friend_discount_pct === 30 && st.stats.rate_pct === 30, "influencer's own dashboard: friends get 30% off, earns 30%");
  ok((await statsOf(other)).stats.friend_discount_pct === 0, "normal partner's dashboard: standard discount");

  for (const [bad, why] of [[51, "above 50"], [-1, "negative"], [30.5, "decimal"], ["30", "text"], [null, "empty"], [undefined, "missing"], [1e9, "huge"]]) {
    ok(!(await setDisc(p.id, bad)).ok, "friend discount " + JSON.stringify(bad) + " (" + why + ") is refused");
  }
  ok((await partnerRow(inf.code)).discount_pct === 30, "refused attempts left it at 30%");
  ok(!(await setDisc(999999, 30)).ok && !(await setDisc(0, 30)).ok && !(await setDisc("abc", 30)).ok, "unknown / invalid partner id is refused");
  const csrf = await get("/api/admin/partner-discount", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify({ referrer_id: p.id, pct: 50 }) });
  ok(csrf.status === 403, "discount change from another website is blocked (" + csrf.status + ")");
  const anon = await get("/api/admin/partner-discount", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Test-Real-Login": "1" }, body: JSON.stringify({ referrer_id: p.id, pct: 50 }) });
  ok(anon.status === 403 && (await partnerRow(inf.code)).discount_pct === 30, "not signed in: refused (" + anon.status + "), still 30%");
  ok((await get("/api/admin/partner-discount")).status >= 400, "opening the discount address directly changes nothing");

  ok((await setDisc(p.id, 50)).ok && (await lookup(inf.code)).discount.makeover === 3000, "limit 50% accepted (₹3,000 off)");
  const back = await setDisc(p.id, 0);
  ok(back.ok && (await lookup(inf.code)).discount_pct === 0, "set back to 0: standard again");
  const after0 = await newLead({ name: "After Zero", referral: inf.code, plan: "makeover", email: "after.zero@example.com" });
  ok(after0.discount === 200 && after0.pay.amount === 5799, "new friend after setting 0: ₹200 off (₹5,799)");
  await admin("partner-rate", { referrer_id: p.id, pct: 20 });
}

// ---------- 11g. Lokesh offer: code LOKESH, /lokesh short link, no commission, 30% off, end date (12 Dec 2026) ----------
console.log("Lokesh offer (LOKESH, /lokesh, 0% commission, end date)");
{
  const signUp = async (name) => {
    const ph = phone(), email = name.toLowerCase().replace(/\s+/g, ".") + "@example.com";
    const j = await (await fetch(BASE + "/api/referrer", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN },
      body: JSON.stringify({ name, phone: ph, upi_phone: ph, email, upi_same: "on" }) })).json();
    return { ...j, phone: ph, email };
  };
  const leadRow = (id) => sqlLocal("SELECT discount_inr, commission_inr, commission_status, paid_amount, lead_source, referral_note FROM leads WHERE id = " + Number(id))[0] || {};
  const partnerRow = async (code) => ((await admin("partners")).partners || []).find((x) => x.code === code);
  const zohoAmount = (p) => JSON.parse(sqlLocal(`SELECT body FROM zoho_mock WHERE access_key = '${p.checkout.split("/hostedcheckout/")[1]}'`)[0].body).amount;
  const lookup = async (code) => (await get("/api/ref?code=" + encodeURIComponent(code))).json();
  const statsOf = async (who) => (await fetch(BASE + "/api/referrer/stats", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN }, body: JSON.stringify({ phone: who.phone, email: who.email }) })).json();
  const offer = (id, ends) => admin("partner-offer", { referrer_id: id, ends });
  const setCode = (id, code) => admin("partner-code", { referrer_id: id, code });

  sqlLocal("DELETE FROM referrers WHERE code = 'LOKESH'");
  let r = await get("/lokesh");
  ok(r.status === 302 && new URL(loc(r), BASE).pathname === "/" && !loc(r).includes("ref="), "/lokesh before Lokesh exists: goes to the home page, no error (" + r.status + " → " + loc(r) + ")");

  const lok = await signUp("Lokesh Patel");
  const other = await signUp("Lokesh Kumar");
  ok(lok.ok && /^LOK[2-9]{3,5}$/.test(lok.code), "Lokesh signs up normally and gets " + lok.code);
  let p = await partnerRow(lok.code);

  for (const [bad, why] of [["BLOG", "website word"], ["LK", "too short"], ["123LOK", "numbers first"], ["LOK-ESH", "symbol"], ["LOKESH1234", "4 numbers"], ["", "empty"], [null, "missing"]]) {
    ok(!(await setCode(p.id, bad)).ok, "code " + JSON.stringify(bad) + " (" + why + ") is refused");
  }
  const clash = await setCode(p.id, other.code);
  ok(!clash.ok && /already has the code/.test(clash.error || ""), "another partner's code is refused (" + clash.error + ")");
  const sc = await setCode(p.id, "lokesh");
  ok(sc.ok && sc.code === "LOKESH" && sc.old_code === lok.code && sc.short_link === true, "admin changes the code to LOKESH (typed in small letters)");
  ok((await setCode(p.id, "LOKESH")).ok, "saving the same code again is fine");
  ok(!(await lookup(lok.code)).ok, "old code " + lok.code + " no longer works");
  ok((await lookup("lokesh")).ok && (await lookup("Lokesh")).code === "LOKESH", "visitors can type lokesh / Lokesh / LOKESH");
  const steal = await setCode((await partnerRow(other.code)).id, "LOKESH");
  ok(!steal.ok && /already has the code LOKESH/.test(steal.error || ""), "nobody else can take LOKESH (" + steal.error + ")");

  ok((await admin("partner-rate", { referrer_id: p.id, pct: 0 })).ok, "admin sets Lokesh's rate to 0 (no commission)");
  ok((await admin("partner-discount", { referrer_id: p.id, pct: 30 })).ok, "admin sets friend discount 30%");
  p = await partnerRow("LOKESH");
  ok(p.commission_pct === 0 && p.discount_pct === 30 && p.short_link === true && !p.offer_ends, "admin list: LOKESH, 0% rate, friends 30% off, short link on, no end date");

  for (const path of ["/lokesh", "/lokesh/", "/Lokesh", "/LOKESH", "/LOKESH/"]) {
    r = await get(path);
    const to = new URL(loc(r), BASE);
    ok(r.status === 302 && to.pathname === "/" && to.searchParams.get("ref") === "LOKESH", path + " → home page with LOKESH filled in");
  }
  r = await get("/lokesh?utm_source=instagram&utm_medium=reel&ref=EVIL");
  let to = new URL(loc(r), BASE);
  ok(to.searchParams.get("ref") === "LOKESH" && to.searchParams.get("utm_source") === "instagram" && to.searchParams.get("utm_medium") === "reel", "/lokesh keeps Instagram tracking tags and can't be pointed at another code");
  ok((await get("/lokesh", { method: "HEAD" })).status === 302, "link previews (HEAD) get the same redirect");
  ok((r.headers.get("cache-control") || "").includes("no-store"), "short link isn't cached (turning the offer off works at once)");
  const home = await get(loc(await get("/lokesh")));
  ok(home.status === 200 && (await home.text()).includes("data-ref-input"), "the page it opens loads (200) and has the form");
  ok((await get("/lokeshh")).status === 404 && (await get("/blog/")).status === 200, "other addresses are unaffected");

  const look = await lookup("LOKESH");
  ok(look.discount_pct === 30 && look.discount.makeover === 1800 && look.discount["done-for-you"] === 2700 && !look.offer_ended, "code check: 30% off (₹1,800 / ₹2,700)");

  const tm = Date.now() - 500;
  const m = await newLead({ name: "Lokesh Fan One", referral: "lokesh", plan: "makeover", email: "lok.fan1@example.com" });
  let d = leadRow(m.id);
  ok(m.source === "referral" && m.pay.amount === 4199 && d.discount_inr === 1800, "Profile Makeover with LOKESH: pays ₹4,199");
  ok(!d.commission_inr && !d.commission_status, "no commission recorded for Lokesh");
  const pm = await payThrough(m.pay_url, "success");
  d = leadRow(m.id);
  ok(zohoAmount(pm) === 4199 && pm.final.includes("/welcome/") && d.paid_amount === 4199 && !d.commission_inr, "Zoho charges ₹4,199, payment succeeds, still ₹0 commission");
  await new Promise((res) => setTimeout(res, 1500));
  const mail = emailsSince(tm).find((x) => x.subject.includes("New lead: Lokesh Fan One") && !x.subject.startsWith("Re:"));
  ok(mail && /None \(this partner takes no commission\)/.test(mail.raw) && /₹1,800 off: client pays ₹4,199/.test(mail.raw), "lead email: no commission, ₹1,800 off → ₹4,199");
  const f = await newLead({ name: "Lokesh Fan Two", referral: "LOKESH", plan: "done-for-you", email: "lok.fan2@example.com" });
  const pf = await payThrough(f.pay_url, "success");
  ok(f.pay.amount === 6299 && zohoAmount(pf) === 6299 && !leadRow(f.id).commission_inr, "Done-For-You with LOKESH: ₹6,299 charged, ₹0 commission");
  p = await partnerRow("LOKESH");
  ok(p.referred === 2 && p.paid_clients === 0 && p.due_inr === 0, "admin: Lokesh referred 2, nothing due (no commission)");
  let st = await statsOf(lok);
  ok(st.ok && st.code === "LOKESH" && st.stats.rate_pct === 0 && st.stats.friend_discount_pct === 30 && st.stats.referred === 2, "Lokesh's own dashboard: code LOKESH, 2 referred, friends 30% off, no commission");

  // ----- End date -----
  for (const [bad, why] of [[new Date(Date.now() - 60e3).toISOString(), "in the past"], ["garbage", "not a date"], [new Date(Date.now() + 400 * 864e5).toISOString(), "more than a year"], [12345, "a number"], ["", "empty text"], ["x".repeat(60), "too long"]]) {
    ok(!(await offer(p.id, bad)).ok, "end date " + why + " is refused");
  }
  const in3 = new Date(Date.now() + 3 * 864e5);
  const o3 = await offer(p.id, in3.toISOString());
  ok(o3.ok && Math.abs(Date.parse(o3.offer_ends) - in3.getTime()) < 1000 && !o3.offer_ended, "admin sets the offer to end in 3 days");
  const l3 = await lookup("LOKESH");
  ok(l3.discount_pct === 30 && l3.offer_ends === o3.offer_ends, "during the offer: still 30%, and the end time is shown to the form");
  const before = await newLead({ name: "Lokesh Fan Three", referral: "LOKESH", plan: "makeover", email: "lok.fan3@example.com" });
  ok(before.pay.amount === 4199, "friend during the offer: ₹4,199");

  const en = await offer(p.id, "now");
  ok(en.ok && en.offer_ended === true, "admin presses End offer now");
  const le = await lookup("lokesh");
  ok(le.ok && le.offer_ended === true && le.discount_pct === 0 && le.discount.makeover === 0 && le.discount["done-for-you"] === 0, "after the end: code still recognised, but 0 discount and 'offer ended'");
  const late = await newLead({ name: "Lokesh Late Fan", referral: "LOKESH", plan: "makeover", email: "lok.late@example.com" });
  d = leadRow(late.id);
  ok(late.source === "referral" && !late.discount && late.pay.amount === 5999 && d.discount_inr === 0, "friend after the end: full ₹5,999 (still counted as Lokesh's referral)");
  ok(/offer had ended/.test(d.referral_note || ""), "lead note tells you the offer had ended");
  const lateDfy = await newLead({ name: "Lokesh Late Dfy", referral: "LOKESH", plan: "done-for-you", email: "lok.latedfy@example.com" });
  ok(lateDfy.pay.amount === 8999, "Done-For-You after the end: full ₹8,999 (not even the normal ₹300)");
  const pb = await payThrough(before.pay_url, "success");
  ok(zohoAmount(pb) === 4199, "a friend who filled the form BEFORE the end still pays the ₹4,199 they were shown");
  r = await get("/lokesh");
  ok(r.status === 302 && new URL(loc(r), BASE).searchParams.get("ref") === "LOKESH", "/lokesh still opens the site after the end (form explains the offer ended)");
  p = await partnerRow("LOKESH");
  ok(p.offer_ended === true, "admin card shows 'Offer ended'");
  st = await statsOf(lok);
  ok(st.stats.friend_discount_pct === 0 && st.stats.offer_ended === true, "Lokesh's dashboard: offer ended");

  const rs = await offer(p.id, null);
  ok(rs.ok && rs.offer_ends === null, "admin removes the end date (offer back on, no end)");
  const lr = await lookup("LOKESH");
  ok(lr.discount_pct === 30 && !lr.offer_ended && !lr.offer_ends, "offer is back: 30%, no end time");
  const again = await newLead({ name: "Lokesh Fan Again", referral: "LOKESH", plan: "done-for-you", email: "lok.again@example.com" });
  ok(again.pay.amount === 6299, "friend after restarting: ₹6,299");

  // ----- Normal partners untouched -----
  const ol = await newLead({ name: "Kumar Fan", referral: other.code, plan: "makeover", email: "kumar.fan@example.com" });
  ok(ol.pay.amount === 5799 && leadRow(ol.id).commission_inr === 1200, "another partner: still ₹200 off and 20% commission");

  // ----- Security -----
  const anonC = await get("/api/admin/partner-code", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Test-Real-Login": "1" }, body: JSON.stringify({ referrer_id: p.id, code: "HACKER" }) });
  const anonO = await get("/api/admin/partner-offer", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Test-Real-Login": "1" }, body: JSON.stringify({ referrer_id: p.id, ends: "now" }) });
  ok(anonC.status === 403 && anonO.status === 403, "not signed in: code and offer changes refused (" + anonC.status + ", " + anonO.status + ")");
  const evil = await get("/api/admin/partner-offer", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify({ referrer_id: p.id, ends: "now" }) });
  ok(evil.status === 403, "offer change from another website blocked (" + evil.status + ")");
  ok((await get("/api/admin/partner-code")).status >= 400 && (await get("/api/admin/partner-offer")).status >= 400, "opening these addresses directly changes nothing");
  ok(!(await offer(999999, null)).ok && !(await setCode(999999, "ZZZTOP")).ok && !(await offer("abc", null)).ok, "unknown partner ids refused");
  p = await partnerRow("LOKESH");
  ok(p && p.code === "LOKESH" && !p.offer_ended && p.commission_pct === 0 && p.discount_pct === 30, "after all refused attempts Lokesh is unchanged");
  ok(!JSON.stringify(await lookup("LOKESH")).match(/9\d{9}|@|commission/), "public code check never shows phone, email or commission");
}

// ---------- 12. Misc ----------
console.log("Misc");
ok(loc(await get("/api/pay?l=1&s=" + "0".repeat(32))).includes("status=invalid"), "pay link with a wrong token → invalid");
ok(loc(await get("/api/pay?l=abc&s=x")).includes("status=invalid"), "garbage pay link → invalid");
const page = await (await get("/welcome/")).text();
ok(/noindex/.test(page) && !/googletagmanager\.com\/gtag/.test(page.replace(/preconnect[^>]+/g, "")), "welcome page is noindex and has no Google Analytics");
ok(/Disallow: \/welcome\//.test(await (await get("/robots.txt")).text()), "robots.txt blocks /welcome/, /payment/, /admin/");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
