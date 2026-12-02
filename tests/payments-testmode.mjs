// Private ₹1 TEST MODE (PAYMENTS_ENABLED=test) against the local dev server + fake Zoho.
// .dev.vars must contain: PAYMENTS_ENABLED=test, TEST_EMAILS=tester@example.com, TEST_AMOUNT_INR=1, SETUP_KEY=<16+ chars>.
// Run: npm run test:payments:testmode
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const BASE = "http://127.0.0.1:8787";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("  ✓ " + m); } else { fail++; console.log("  ✗ " + m); } };
// Local dev can drop an idle socket while wrangler d1 runs: retry once.
const fetchR = (u, o) => fetch(u, o).catch(() => new Promise((r) => setTimeout(r, 700)).then(() => fetch(u, o)));
const get = (p, o = {}) => fetchR(p.startsWith("http") ? p : BASE + p, { redirect: "manual", ...o });
const loc = (r) => r.headers.get("location") || "";
const abs = (u) => (u.startsWith("http") ? u : BASE + u);
const sql = (q) => JSON.parse(execFileSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "d1", "execute", "getrecruitercalls-db", "--local", "--json", `--command=${q}`], { encoding: "utf8" }))[0].results;
const vars = Object.fromEntries(readFileSync(".dev.vars", "utf8").split(/\r?\n/).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const PDF = new Uint8Array([...new TextEncoder().encode("%PDF-1.4\n"), ...new Uint8Array(400).fill(32), ...new TextEncoder().encode("\n%%EOF")]);
let n = 0;
async function lead(email, extra = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ name: `Mode Test ${n}`, phone: "9" + String(Date.now() % 1e6).padStart(6, "0") + String(n++).padStart(3, "0"), email, experience: "1-3 yrs", plan: "done-for-you", target_role: "Analyst", ...extra })) fd.append(k, v);
  fd.append("resume", new Blob([PDF], { type: "application/pdf" }), "cv.pdf");
  return (await fetchR(BASE + "/api/lead", { method: "POST", headers: { Accept: "application/json", Origin: BASE }, body: fd })).json();
}

console.log("₹1 test mode");
ok(vars.PAYMENTS_ENABLED === "test" && vars.TEST_EMAILS && vars.SETUP_KEY, ".dev.vars is in test mode");
const testEmail = vars.TEST_EMAILS.split(",")[0].trim();

const pub = await lead("real.visitor@example.com");
ok(pub.ok && !pub.pay_url, "a normal visitor gets NO payment step (site behaves as before)");
const hmac = (await import("node:crypto")).createHmac("sha256", vars.APP_SECRET).update(`pay:${pub.id}`).digest("hex").slice(0, 32);
ok(loc(await get(`/api/pay?l=${pub.id}&s=${hmac}`)) === "/contact/", "even with a valid pay link, a normal visitor can't open checkout in test mode");

const t = await lead(testEmail.toUpperCase()); // case-insensitive match
ok(t.ok && /\/api\/pay\?l=\d+&s=[0-9a-f]{32}$/.test(t.pay_url || ""), "the test email gets the payment step");
const r1 = await get(t.pay_url);
const key = loc(r1).split("/hostedcheckout/")[1];
const body = JSON.parse(sql(`SELECT body FROM zoho_mock WHERE access_key = '${key}'`)[0].body);
ok(body.amount === 1, `checkout amount is ₹${body.amount} (not ₹8,999)`);
const r2 = await get(abs(loc(r1)) + "?outcome=success");
const r3 = await get(abs(loc(r2)));
ok(loc(r3).includes("/welcome/"), "₹1 payment succeeds and opens the welcome page");
const p = sql(`SELECT amount_inr, mode, status FROM payments WHERE lead_id = ${t.id}`)[0];
ok(p.amount_inr === 1 && p.mode === "mock-test" && p.status === "paid", `payment recorded as a TEST payment (${p.mode}, ₹${p.amount_inr})`);
const l = sql(`SELECT paid_amount FROM leads WHERE id = ${t.id}`)[0];
ok(l.paid_amount === 1, "lead shows ₹1 paid");

const partnerPhone = "8" + String(Date.now() % 1e9).padStart(9, "0");
const pr = await (await fetchR(BASE + "/api/referrer", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: BASE },
  body: JSON.stringify({ name: "Modetest Partner", phone: partnerPhone, upi_phone: partnerPhone, email: "mp@example.com", upi_same: "on" }) })).json();
const rl = await lead(testEmail, { referral: pr.code });
const a1 = await get(rl.pay_url); const a2 = await get(abs(loc(a1)) + "?outcome=success"); await get(abs(loc(a2)));
const c = sql(`SELECT commission_status FROM leads WHERE id = ${rl.id}`)[0];
ok(c.commission_status === "pending", "a ₹1 test payment never marks a referral commission as earned");

console.log("Setup link (Connect Zoho)");
ok((await get("/api/zoho/connect")).status === 403, "connect without a key → 403");
ok((await get("/api/zoho/connect?key=wrong-key-1234567890")).status === 403, "connect with a wrong key → 403");
ok((await get(`/api/zoho/connect?key=${vars.SETUP_KEY}x`)).status === 403, "connect with an almost-right key → 403");
const good = await get(`/api/zoho/connect?key=${vars.SETUP_KEY}`);
const to = new URL(loc(good) || "http://x/");
ok(good.status === 302 && to.pathname.endsWith("/oauth/v2/org/auth") && to.searchParams.get("access_type") === "offline" && /payments\.CREATE/.test(to.searchParams.get("scope") || "")
  && to.searchParams.get("redirect_uri") === `${BASE}/api/zoho/callback` && /^\d+\.[0-9a-f]{32}$/.test(to.searchParams.get("state") || ""), "correct setup key → sends the owner to Zoho's consent page (offline access, signed state)");
const cb = await get("/api/zoho/callback?code=abc&state=123.deadbeefdeadbeefdeadbeefdeadbeef");
ok(cb.status === 200 && /expired/i.test(await cb.text()), "callback with a forged state is refused");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
