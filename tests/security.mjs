// Security (VAPT) regression tests against the LOCAL dev server with the fake Zoho (ZOHO_MOCK=1, PAYMENTS_ENABLED=1,
// DEV_ADMIN_EMAIL set in .dev.vars). Each block is an attack that must FAIL.
// Run: npm run dev (another terminal), then: npm run test:security
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";

const BASE = (process.env.BASE || "http://127.0.0.1:8787").replace(/\/$/, "");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("  ✓ " + m); } else { fail++; console.log("  ✗ " + m); } };
const retry = (go) => go().catch(() => new Promise((r) => setTimeout(r, 600)).then(go));
const get = (p, o = {}) => retry(() => fetch(p.startsWith("http") ? p : BASE + p, { redirect: "manual", ...o }));
const post = (p, body, headers = {}) => retry(() => fetch(BASE + p, { method: "POST", redirect: "manual", headers: { Origin: BASE, Accept: "application/json", ...headers }, body }));
const loc = (r) => r.headers.get("location") || "";
const abs = (u) => (u.startsWith("http") ? u : BASE + u);
const vars = Object.fromEntries(readFileSync(".dev.vars", "utf8").split(/\r?\n/).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const PDF = new Uint8Array([...new TextEncoder().encode("%PDF-1.4\n"), ...new Uint8Array(400).fill(32), ...new TextEncoder().encode("\n%%EOF")]);
let seq = 0;
const phone = () => "9" + String(Date.now() % 1e6).padStart(6, "0") + String(seq++ % 1000).padStart(3, "0");

async function lead(fields, fileName = "cv.pdf") {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ name: "Sec Test", phone: phone(), email: "victim@example.com", experience: "1-3 yrs", plan: "makeover", target_role: "Analyst", ...fields })) fd.append(k, v);
  fd.append("resume", new Blob([PDF], { type: "application/pdf" }), fileName);
  return (await post("/api/lead", fd)).json();
}
async function payAndWelcome(payUrl) {
  const r1 = await get(payUrl);
  const r2 = await get(abs(loc(r1)) + "?outcome=success");
  const r3 = await get(abs(loc(r2)));
  return loc(r3);
}
const json = (o) => JSON.stringify(o);

console.log("1. Duplicate-lead hijack (attacker re-submits a victim's mobile number)");
{
  const P = phone();
  const v = await lead({ phone: P, email: "victim@example.com", name: "Victim Person" });
  const welcome = await payAndWelcome(v.pay_url);
  ok(welcome.includes("/welcome/"), "victim pays (setup)");
  const w = new URL(abs(welcome));
  await post("/api/welcome", json({ l: w.searchParams.get("l"), t: w.searchParams.get("t"), login: "victim@example.com", password: "victim-secret-pw", consent: true }), { "Content-Type": "application/json" });
  const a = await lead({ phone: P, email: "attacker@example.com", name: "Attacker" });
  ok(a.ok && a.id !== v.id, "attacker with the same mobile but another email gets a NEW lead, not the victim's");
  const r = a.pay_url ? await get(a.pay_url) : null;
  ok(!r || !loc(r).includes(`/welcome/?l=${v.id}&`), "attacker can't reach the victim's private Naukri page");
  const again = await lead({ phone: P, email: "victim@example.com", name: "Victim Person" });
  ok(again.ok && again.id === v.id && !again.pay_url, "victim's own double-tap after paying: same lead, no new payment link");
}

console.log("2. Partner lookup by mobile number");
{
  const P = phone();
  const j1 = await (await post("/api/referrer", json({ name: "Secret Fullname", phone: P, upi_phone: P, email: "partner@example.com", upi_same: "on" }), { "Content-Type": "application/json" })).json();
  ok(j1.ok && j1.code, "partner signs up (setup)");
  const r = await post("/api/referrer", json({ name: "Someone Else", phone: P, upi_phone: P, email: "stranger@example.com", upi_same: "on" }), { "Content-Type": "application/json" });
  const j2 = await r.json();
  ok(!j2.code && !String(j2.name || "").includes("Fullname"), "a stranger who knows the mobile does NOT get the partner's code or name");
  const j3 = await (await post("/api/referrer", json({ name: "Secret Fullname", phone: P, upi_phone: P, email: "PARTNER@example.com", upi_same: "on" }), { "Content-Type": "application/json" })).json();
  ok(j3.ok && j3.existing && j3.code === j1.code && j3.stats, "the real partner (same mobile + email) still gets their code back");
}

console.log("3. Cross-site request forgery on the admin API");
{
  const r = await post("/api/admin/delete-now", json({ lead_id: 1 }), { Origin: "https://evil.example", "Content-Type": "text/plain" });
  ok(r.status === 403, `forged admin POST from another site is refused (${r.status})`);
  const r2 = await post("/api/admin/delete-now", json({ lead_id: 1 }), { "Content-Type": "text/plain" });
  ok(r2.status === 415 || r2.status === 403, `admin POST that isn't JSON is refused (${r2.status})`);
  const r3 = await post("/api/admin/complete", json({ lead_id: 999999 }), { "Content-Type": "application/json" });
  ok(r3.status === 200, "a real admin JSON request from our own page still works");
}

console.log("4. Oversized requests");
{
  const big = "x".repeat(300_000);
  const w = await post("/api/zoho/webhook", big, { "Content-Type": "application/json", "X-Zoho-Webhook-Signature": "t=1,v=00" });
  ok(w.status === 413, `300 KB webhook body → ${w.status}`);
  const wl = await post("/api/welcome", json({ l: 1, t: "x", password: big }), { "Content-Type": "application/json" });
  ok(wl.status === 413, `300 KB welcome form → ${wl.status}`);
  const st = await post("/api/referrer/stats", json({ phone: "9999999999", email: big }), { "Content-Type": "application/json" });
  ok(st.status === 413, `300 KB partner-dashboard request → ${st.status}`);
  const ad = await post("/api/admin/reveal", json({ lead_id: 1, pad: big }), { "Content-Type": "application/json" });
  ok(ad.status === 413, `300 KB admin request → ${ad.status}`);
}

console.log("5. Forged payment signals");
{
  const v = await lead({});
  const r1 = await get(v.pay_url);
  const key = loc(r1).split("/hostedcheckout/")[1];
  ok(!!key, "checkout session created (setup)");
  const fakeReturn = await get(`/api/pay/return?payments_session_id=123456&payment_status=succeeded&signature=deadbeef`);
  ok(loc(fakeReturn).includes("status=invalid"), "a made-up return URL is refused");
  const body = json({ event_type: "payment.succeeded", data: { reference_number: `GS-${v.id}` } });
  const fw = await post("/api/zoho/webhook", body, { "Content-Type": "application/json", "X-Zoho-Webhook-Signature": `t=${Date.now()},v=${"0".repeat(64)}` });
  ok(fw.status === 401, "a webhook with a forged signature is refused");
  const st = await (await get(`/api/pay/status?l=${v.id}&s=${new URL(v.pay_url).searchParams.get("s")}`)).json();
  ok(st.ok && !st.paid, "the lead is still unpaid after forged signals");
  const guess = await get(`/api/pay?l=${v.id}&s=${"0".repeat(32)}`);
  ok(loc(guess).includes("status=invalid"), "a guessed payment link is refused");
  const otherLead = await get(`/api/pay?l=${v.id + 1}&s=${new URL(v.pay_url).searchParams.get("s")}`);
  ok(loc(otherLead).includes("status=invalid"), "a payment link can't be reused for another lead id");
  const forgedWelcome = await get(`/api/welcome?l=${v.id}&t=${createHmac("sha256", "wrong-secret").update(`welcome:${v.id}`).digest("hex").slice(0, 40)}`);
  ok(forgedWelcome.status === 404, "a forged private-page link is refused");
}

console.log("6. Injection payloads are stored as plain text");
{
  const xss = `<img src=x onerror=alert(1)>"'; DROP TABLE leads;--`;
  const v = await lead({ name: `Xss ${xss}`.slice(0, 80), target_role: xss, message: xss, referral: `' OR 1=1 --` }, `../../etc/passwd<script>.pdf`);
  ok(v.ok && v.id, "lead with HTML/SQL payloads is accepted as text (no crash)");
  const after = await lead({});
  ok(after.ok && after.id > v.id, "leads table still works afterwards (no SQL injection)");
  const ref = await get(`/api/ref?code=${encodeURIComponent("' OR '1'='1")}`);
  ok(ref.status === 404, "SQL-style referral code finds nothing");
  const bad = await post("/api/lead", "name=x", { "Content-Type": "text/plain" });
  ok(bad.status === 400, "unexpected content type is refused");
  const evil = await post("/api/lead", new FormData(), { Origin: "https://evil.example" });
  ok(evil.status === 403, "form posted from another website is refused");
}

console.log("7. Locked endpoints");
{
  ok((await get("/api/zoho/diag")).status === 403, "connection check needs the setup key");
  ok((await get(`/api/zoho/diag?key=${"a".repeat(32)}`)).status === 403, "connection check with a wrong key is refused");
  const cb = await get("/api/zoho/callback?code=x&state=1.<script>");
  const t = await cb.text();
  ok(!t.includes("<script>") && /expired/i.test(t), "OAuth callback refuses a forged state and reflects nothing");
  const wa = await get("/api/whatsapp?from=https://evil.example");
  ok(/^https:\/\/api\.whatsapp\.com\/send\?/.test(loc(wa)) || loc(wa).endsWith("/contact/"), "WhatsApp link can't be turned into an open redirect");
  const pg = await get("/payment/?status=x%22%5D");
  ok(pg.status === 200, "payment page loads with a junk status (client falls back to 'invalid')");
}

console.log("8. Security headers");
{
  const r = await get("/");
  const csp = r.headers.get("content-security-policy") || "";
  ok(/frame-ancestors 'none'/.test(csp) && /object-src 'none'/.test(csp) && /base-uri 'self'/.test(csp), "CSP blocks framing, plugins and base-tag tricks");
  ok(!/script-src[^;]*'unsafe-inline'/.test(csp), "CSP does not allow arbitrary inline scripts");
  const st = await get("/.well-known/security.txt");
  ok(st.status === 200 && /Contact: mailto:/.test(await st.text()), "security.txt tells researchers how to report issues");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
void vars;
