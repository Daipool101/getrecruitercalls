// Unit tests for the referral logic (no server needed). Run: npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  localMobile, codeBase, codeCandidates, normalizeCode, cleanReferralInput, commissionFor, classifyReferral, SOURCE, PLAN_PRICES,
} from "../src/referral.js";
import { PLANS } from "../site/config.mjs";

test("localMobile accepts common Indian formats", () => {
  assert.equal(localMobile("9876543210"), "9876543210");
  assert.equal(localMobile("+91 98765 43210"), "9876543210");
  assert.equal(localMobile("09876543210"), "9876543210");
  assert.equal(localMobile("91-9876543210"), "9876543210");
  assert.equal(localMobile("12345"), "");
  assert.equal(localMobile("5876543210"), ""); // must start 6-9
  assert.equal(localMobile(""), "");
});

test("codeBase uses the first name, letters only, capitals", () => {
  assert.equal(codeBase("Akash Jaiswal"), "AKASH");
  assert.equal(codeBase("  priya   sharma "), "PRIYA");
  assert.equal(codeBase("O'Brien"), "OBRIEN");
  assert.equal(codeBase("José"), "JOSE");
  assert.equal(codeBase("Supercalifragilistic"), "SUPERCALIFRA"); // capped at 12
  assert.equal(codeBase("अमित"), "REF"); // non-Latin → fallback
  assert.equal(codeBase("A"), "REF");
  assert.equal(codeBase(""), "REF");
});

test("codeCandidates gives AKASH, AKASH2, AKASH3…", () => {
  const c = codeCandidates("Akash", 4);
  assert.deepEqual(c, ["AKASH", "AKASH2", "AKASH3", "AKASH4"]);
});

test("normalizeCode recognises codes and rejects names/junk", () => {
  assert.equal(normalizeCode(" akash "), "AKASH");
  assert.equal(normalizeCode("Akash2"), "AKASH2");
  assert.equal(normalizeCode("akash jaiswal"), "AKASHJAISWAL"); // space-joined still code-shaped
  assert.equal(normalizeCode("a"), "");
  assert.equal(normalizeCode("akash@x"), "");
  assert.equal(normalizeCode("AKASH12345"), "");
  assert.equal(normalizeCode(""), "");
});

test("cleanReferralInput trims, collapses spaces, strips control chars, caps length", () => {
  assert.equal(cleanReferralInput("  Akash \n  Jaiswal\t"), "Akash Jaiswal");
  assert.equal(cleanReferralInput("x".repeat(200)).length, 80);
  assert.equal(cleanReferralInput("Ak\u0000ash"), "Akash");
});

test("commission is 20% of the plan price and matches the website prices", () => {
  assert.equal(commissionFor("makeover"), 1200);
  assert.equal(commissionFor("done-for-you"), 1800);
  assert.equal(commissionFor("unknown"), 0);
  for (const p of PLANS) assert.equal(PLAN_PRICES[p.id], p.price, `price for ${p.id} out of sync with site/config.mjs`);
});

const akash = { id: 1, code: "AKASH", name: "Akash Jaiswal", phone: "9324700000" };

test("no input → organic", () => {
  const r = classifyReferral({ input: "", plan: "makeover" });
  assert.equal(r.source, SOURCE.ORGANIC);
  assert.equal(r.commission, 0);
});

test("valid code → referral with 20% commission", () => {
  const r = classifyReferral({ input: "akash", byCode: akash, sameBaseCount: 1, leadPhone: "9876543210", plan: "done-for-you" });
  assert.equal(r.source, SOURCE.REFERRAL);
  assert.equal(r.referrer.code, "AKASH");
  assert.equal(r.commission, 1800);
  assert.equal(r.note, "");
});

test("bare first name while AKASH2 exists → credited but flagged", () => {
  const r = classifyReferral({ input: "Akash", byCode: akash, sameBaseCount: 2, leadPhone: "9876543210", plan: "makeover" });
  assert.equal(r.source, SOURCE.REFERRAL);
  assert.match(r.note, /2 partners share this first name/);
});

test("explicit numbered code is not flagged", () => {
  const akash2 = { ...akash, id: 2, code: "AKASH2", phone: "9000000000" };
  const r = classifyReferral({ input: "AKASH2", byCode: akash2, sameBaseCount: 2, leadPhone: "9876543210", plan: "makeover" });
  assert.equal(r.note, "");
});

test("full name match → referral", () => {
  const r = classifyReferral({ input: "Akash Jaiswal", byName: [akash], leadPhone: "9876543210", plan: "makeover" });
  assert.equal(r.source, SOURCE.REFERRAL);
  assert.equal(r.commission, 1200);
});

test("ambiguous full name → unverified, no commission", () => {
  const r = classifyReferral({ input: "Akash Jaiswal", byName: [akash, { ...akash, id: 9 }], leadPhone: "9876543210", plan: "makeover" });
  assert.equal(r.source, SOURCE.UNVERIFIED);
  assert.equal(r.commission, 0);
  assert.equal(r.referrer, null);
});

test("unknown code/name → unverified, text kept for the owner", () => {
  const r = classifyReferral({ input: "Rahul from office", leadPhone: "9876543210", plan: "makeover" });
  assert.equal(r.source, SOURCE.UNVERIFIED);
  assert.match(r.note, /No partner/);
});

test("partner using own code → self-referral, no commission", () => {
  const r = classifyReferral({ input: "AKASH", byCode: akash, sameBaseCount: 1, leadPhone: "+91 93247 00000", plan: "done-for-you" });
  assert.equal(r.source, SOURCE.SELF);
  assert.equal(r.commission, 0);
});

/* ---------------- Referral discount (6 Dec 2026) ---------------- */
import { REFERRAL_DISCOUNT, discountFor } from "../src/referral.js";
import { REFERRAL_DISCOUNT as SITE_DISCOUNT } from "../site/config.mjs";

test("referral discount: ₹200 Profile Makeover, ₹300 Done-For-You; website shows the same numbers", () => {
  assert.equal(discountFor("makeover"), 200);
  assert.equal(discountFor("done-for-you"), 300);
  assert.equal(discountFor("unknown"), 0);
  assert.deepEqual(SITE_DISCOUNT, REFERRAL_DISCOUNT);
});

test("discount only for verified referrals (code or unique name), never unverified / self / organic", () => {
  const plan = "makeover";
  assert.equal(classifyReferral({ input: "AKASH", byCode: akash, sameBaseCount: 1, leadPhone: "9876543210", plan: "done-for-you" }).discount, 300);
  assert.equal(classifyReferral({ input: "Akash Jaiswal", byName: [akash], leadPhone: "9876543210", plan }).discount, 200);
  assert.ok(!classifyReferral({ input: "Akash Jaiswal", byName: [akash, { ...akash, id: 9 }], leadPhone: "9876543210", plan }).discount);
  assert.ok(!classifyReferral({ input: "Rahul from office", leadPhone: "9876543210", plan }).discount);
  assert.ok(!classifyReferral({ input: "AKASH", byCode: akash, sameBaseCount: 1, leadPhone: "+91 93247 00000", plan }).discount);
  assert.ok(!classifyReferral({ input: "", plan }).discount);
});

test("commission stays 20% of the FULL price even with the friend's discount", () => {
  const r = classifyReferral({ input: "AKASH", byCode: akash, sameBaseCount: 1, leadPhone: "9876543210", plan: "makeover" });
  assert.equal(r.discount, 200);
  assert.equal(r.commission, 1200);
});

/* ---------------- Payments (src/payments.js) ---------------- */
import { createHmac, generateKeyPairSync, createSign } from "node:crypto";
import {
  returnSignatureBase, verifyReturnSignature, verifyWebhookSignature, payToken, welcomeToken, encryptText, decryptText,
  sessionOutcome, deepFind, verifyAccessJwt, safeEqual,
} from "../src/payments.js";

const hmac = (k, s) => createHmac("sha256", k).update(s).digest("hex");

test("return-URL signature base matches Zoho's documented order (empty fields kept)", () => {
  const p = new URLSearchParams({ payments_session_id: "4000000106013", payment_session_status: "succeeded", payment_id: "4000000106034",
    payment_status: "succeeded", amount: "5.000", udf1: "customerid1234", udf2: "orderref5678", udf3: "productskuabc", udf4: "merchantrefxyz", udf5: "campaignsummer24" });
  assert.equal(returnSignatureBase(p), "4000000106013.succeeded.4000000106034.succeeded.5.000..customerid1234.orderref5678.productskuabc.merchantrefxyz.campaignsummer24");
});

test("return-URL signature: valid passes, tampered/missing fails", async () => {
  const p = new URLSearchParams({ payments_session_id: "1", payment_session_status: "succeeded", payment_id: "9", payment_status: "succeeded", amount: "5999.000", udf1: "42" });
  p.set("signature", hmac("key", returnSignatureBase(p)));
  assert.equal(await verifyReturnSignature(p, "key"), true);
  assert.equal(await verifyReturnSignature(p, "other-key"), false);
  const t = new URLSearchParams(p); t.set("amount", "1.000");
  assert.equal(await verifyReturnSignature(t, "key"), false);
  const u = new URLSearchParams(p); u.set("signature", p.get("signature").toUpperCase());
  assert.equal(await verifyReturnSignature(u, "key"), true); // hex is case-insensitive
  assert.equal(await verifyReturnSignature(p, ""), false); // no key configured → never trusted
});

test("webhook signature: t=…,v=… over '<t>.<raw body>'", async () => {
  const body = '{"event_type":"payment.succeeded"}';
  const good = `t=1734340423138,v=${hmac("wk", `1734340423138.${body}`)}`;
  assert.equal(await verifyWebhookSignature(good, body, "wk"), true);
  assert.equal(await verifyWebhookSignature(good, body + " ", "wk"), false);
  assert.equal(await verifyWebhookSignature(good, body, "nope"), false);
  assert.equal(await verifyWebhookSignature("garbage", body, "wk"), false);
  assert.equal(await verifyWebhookSignature(null, body, "wk"), false);
});

test("pay and welcome tokens are stable, different, and secret-dependent", async () => {
  const a = await payToken("s1", 7), b = await payToken("s1", 7), c = await payToken("s2", 7), w = await welcomeToken("s1", 7);
  assert.equal(a, b); assert.notEqual(a, c); assert.notEqual(a, w.slice(0, 32));
  assert.equal(a.length, 32); assert.equal(w.length, 40);
  assert.notEqual(await payToken("s1", 8), a);
});

test("password encryption: round-trip, random IV, wrong key or tampering fails", async () => {
  const e1 = await encryptText("app-secret", "Naukri@123"), e2 = await encryptText("app-secret", "Naukri@123");
  assert.match(e1, /^v1\./); assert.notEqual(e1, e2); assert.ok(!e1.includes("Naukri@123"));
  assert.equal(await decryptText("app-secret", e1), "Naukri@123");
  await assert.rejects(decryptText("other-secret", e1));
  const parts = e1.split("."); const ct = Buffer.from(parts[2], "base64"); ct[0] ^= 1;
  await assert.rejects(decryptText("app-secret", `${parts[0]}.${parts[1]}.${ct.toString("base64")}`));
  await assert.rejects(decryptText("app-secret", "not-a-blob"));
});

test("sessionOutcome understands succeeded / failed / pending shapes", () => {
  assert.deepEqual(sessionOutcome({ payments_session: { status: "succeeded", amount: "5999.00", payments: [{ payment_id: "p1", status: "succeeded", amount: "5999.00" }] } }),
    { paid: true, failed: false, amount: 5999, paymentId: "p1", status: "succeeded" });
  assert.equal(sessionOutcome({ payments_session: { status: "created", payments: [{ payment_id: "p", status: "failed" }] } }).paid, false);
  assert.equal(sessionOutcome({ payments_session: { status: "failed" } }).failed, true);
  assert.equal(sessionOutcome({ payments_session: { status: "expired" } }).failed, true);
  const pend = sessionOutcome({ payments_session: { status: "created", amount: "8999.00" } });
  assert.equal(pend.paid, false); assert.equal(pend.failed, false);
  assert.equal(sessionOutcome({}).paid, false);
});

test("deepFind locates nested webhook fields", () => {
  assert.equal(deepFind({ data: { payment: { payments_session_id: "s9" } } }, ["payments_session_id"]), "s9");
  assert.equal(deepFind({ a: [{ b: { reference_number: "GS-5" } }] }, ["reference_number"]), "GS-5");
  assert.equal(deepFind({ a: 1 }, ["x"]), undefined);
});

test("safeEqual is exact (and case-insensitive for hex)", () => {
  assert.equal(safeEqual("abc", "abc"), true); assert.equal(safeEqual("ABC", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false); assert.equal(safeEqual("", ""), false); assert.equal(safeEqual("a", "ab"), false);
});

test("Cloudflare Access JWT: valid accepted; wrong audience, issuer, expiry, key or signature rejected", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" };
  const certs = { keys: [jwk] };
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const make = (payload, kid = "k1", key = privateKey) => {
    const head = b64u({ alg: "RS256", kid }), body = b64u(payload);
    const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(key).toString("base64url");
    return `${head}.${body}.${sig}`;
  };
  const iss = "https://team.cloudflareaccess.com", aud = "aud123", exp = Math.floor(Date.now() / 1000) + 600;
  assert.equal(await verifyAccessJwt(make({ aud: [aud], iss, exp, email: "Akash@Example.com" }), { aud, issuer: iss, certs }), "akash@example.com");
  assert.equal(await verifyAccessJwt(make({ aud: ["other"], iss, exp, email: "a@b.c" }), { aud, issuer: iss, certs }), "");
  assert.equal(await verifyAccessJwt(make({ aud: [aud], iss: "https://evil", exp, email: "a@b.c" }), { aud, issuer: iss, certs }), "");
  assert.equal(await verifyAccessJwt(make({ aud: [aud], iss, exp: 1000, email: "a@b.c" }), { aud, issuer: iss, certs }), "");
  assert.equal(await verifyAccessJwt(make({ aud: [aud], iss, exp, email: "a@b.c" }, "unknown"), { aud, issuer: iss, certs }), "");
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  assert.equal(await verifyAccessJwt(make({ aud: [aud], iss, exp, email: "a@b.c" }, "k1", other), { aud, issuer: iss, certs }), "");
  assert.equal(await verifyAccessJwt("not.a.jwt", { aud, issuer: iss, certs }), "");
});



/* ---------------- Random referral codes (since 2 Dec 2026) ---------------- */
import { randomCode, isRandomCode, CODE_ALPHABET } from "../src/referral.js";

test("random codes: 5 characters from the safe alphabet (no 0/O, 1/I/L, no vowels)", () => {
  assert.equal(CODE_ALPHABET.length, 28);
  for (const bad of "01OILAEU") assert.ok(!CODE_ALPHABET.includes(bad), `alphabet must not contain ${bad}`);
  for (let i = 0; i < 2000; i++) { const c = randomCode(); assert.equal(c.length, 5); assert.ok(isRandomCode(c), c); }
});

test("random codes are spread evenly and rarely repeat", () => {
  const counts = Object.fromEntries([...CODE_ALPHABET].map((ch) => [ch, 0]));
  const seen = new Set(); let dup = 0;
  for (let i = 0; i < 20000; i++) { const c = randomCode(); if (seen.has(c)) dup++; seen.add(c); for (const ch of c) counts[ch]++; }
  const expected = (20000 * 5) / 28;
  for (const [ch, n] of Object.entries(counts)) assert.ok(Math.abs(n - expected) < expected * 0.08, `${ch}: ${n} vs ~${Math.round(expected)}`);
  assert.ok(dup < 30, `${dup} repeats in 20,000 (17 million possible codes)`);
});

test("random codes: bytes that would bias the result are skipped", () => {
  // 252 = largest multiple of 28 below 256: bytes 252-255 must be thrown away, never mapped.
  const seq = [255, 254, 253, 252, 0, 27, 28, 251, 56];
  let k = 0;
  const fake = (a) => { for (let i = 0; i < a.length; i++) a[i] = seq[k++ % seq.length]; return a; };
  assert.equal(randomCode(5, fake), CODE_ALPHABET[0] + CODE_ALPHABET[27] + CODE_ALPHABET[0] + CODE_ALPHABET[251 % 28] + CODE_ALPHABET[0]);
});

test("normalizeCode accepts new codes (any case, spaces) and old name codes", () => {
  assert.equal(normalizeCode("k7m2q"), "K7M2Q");
  assert.equal(normalizeCode(" K7M 2Q "), "K7M2Q");
  assert.equal(normalizeCode("7KM2Q"), "7KM2Q"); // may start with a digit
  assert.equal(normalizeCode("JOHN2"), "JOHN2"); // old codes keep working
  assert.equal(normalizeCode("K7M2"), ""); // too short and not an old-style code
  assert.equal(normalizeCode("K7M2Q9"), "");
  assert.equal(normalizeCode("K7M-2Q"), "");
  assert.equal(isRandomCode("K7M2O"), false); // O is not in the alphabet
});


/* ---------------- Name + digits codes (since 3 Dec 2026) ---------------- */
import { referralCode, namePrefix, isNameDigitCode } from "../src/referral.js";

test("referral code = first 3 letters of the name + 3 digits (2-9)", () => {
  for (let i = 0; i < 500; i++) {
    const c = referralCode("Akash Jaiswal");
    assert.match(c, /^AKA[2-9]{3}$/);
    assert.ok(isNameDigitCode(c));
  }
  assert.match(referralCode("Nishit Salian"), /^NIS[2-9]{3}$/);
  assert.match(referralCode("Akash", 4), /^AKA[2-9]{4}$/);
  assert.match(referralCode("Akash", 5), /^AKA[2-9]{5}$/);
});

test("name prefix handles short, accented, punctuated and non-Latin names", () => {
  assert.equal(namePrefix("Om Prakash"), "OMP"); // short first name borrows from the surname
  assert.equal(namePrefix("  priya   sharma "), "PRI");
  assert.equal(namePrefix("José María"), "JOS");
  assert.equal(namePrefix("O'Brien"), "OBR");
  assert.match(namePrefix("Jo"), /^JO[BCDFGHJKMNPQRSTVWXYZ]$/); // padded with a random consonant
  assert.match(namePrefix("A"), /^A[BCDFGHJKMNPQRSTVWXYZ]{2}$/);
  assert.match(namePrefix("अमित शर्मा"), /^[BCDFGHJKMNPQRSTVWXYZ]{3}$/); // non-Latin → random letters
  assert.match(namePrefix(""), /^[BCDFGHJKMNPQRSTVWXYZ]{3}$/);
});

test("name + digits codes are normalised from any case; digits 0/1 are never used", () => {
  assert.equal(normalizeCode("aka736"), "AKA736");
  assert.equal(normalizeCode(" Aka 7362 "), "AKA7362");
  assert.equal(isNameDigitCode("AKA0736"), false);
  assert.equal(isNameDigitCode("AKA1736"), false);
  const digits = new Set();
  for (let i = 0; i < 3000; i++) for (const d of referralCode("Test").slice(3)) digits.add(d);
  assert.deepEqual([...digits].sort().join(""), "23456789");
});

import { ratePct, DEFAULT_RATE_PCT } from "../src/referral.js";
test("partner rate: 30% influencer commission is 30% of the FULL price", () => {
  assert.equal(commissionFor("makeover", 30), 1800);
  assert.equal(commissionFor("done-for-you", 30), 2700);
  assert.equal(commissionFor("makeover", 20), 1200);
  assert.equal(commissionFor("makeover"), 1200);
  assert.equal(commissionFor("unknown", 30), 0);
});
test("partner rate: anything invalid falls back to 20%", () => {
  assert.equal(DEFAULT_RATE_PCT, 20);
  for (const v of [undefined, null, "", 51, 30.5, -5, -1, NaN, Infinity, true, false, "abc"]) assert.equal(ratePct(v), 20, String(v));
  for (const v of [0, 4, 5, 20, 30, 50]) assert.equal(ratePct(v), v);
});

/* ---------------- Influencer friend discount % (11 Dec 2026) ---------------- */
import { discountPct, discountsFor, safeDiscount, MAX_DISCOUNT_PCT } from "../src/referral.js";
test("friend discount %: 30% = ₹1,800 / ₹2,700 off (friend pays ₹4,199 / ₹6,299); 0 = standard ₹200 / ₹300", () => {
  assert.equal(discountFor("makeover", 30), 1800);
  assert.equal(discountFor("done-for-you", 30), 2700);
  assert.equal(5999 - discountFor("makeover", 30), 4199);
  assert.equal(8999 - discountFor("done-for-you", 30), 6299);
  assert.deepEqual(discountsFor(0), { makeover: 200, "done-for-you": 300 });
  assert.deepEqual(discountsFor(30), { makeover: 1800, "done-for-you": 2700 });
  assert.equal(discountFor("unknown", 30), 0);
});
test("friend discount %: anything invalid means standard (0)", () => {
  assert.equal(MAX_DISCOUNT_PCT, 50);
  for (const v of [undefined, null, "", 0, -5, 51, 30.5, NaN, Infinity, "abc"]) assert.equal(discountPct(v), 0, String(v));
  for (const v of [1, 30, 50]) assert.equal(discountPct(v), v);
  assert.equal(discountFor("makeover", 99), 200);
});
test("safeDiscount: only whole rupees from ₹1 up to 50% of the plan price", () => {
  assert.equal(safeDiscount("makeover", 200), 200);
  assert.equal(safeDiscount("makeover", 1800), 1800);
  assert.equal(safeDiscount("makeover", 3000), 3000);
  assert.equal(safeDiscount("makeover", 3001), 0);
  assert.equal(safeDiscount("done-for-you", 2700), 2700);
  for (const v of [0, -200, 200.5, "abc", null, undefined, 1e9]) assert.equal(safeDiscount("makeover", v), 0, String(v));
  assert.equal(safeDiscount("unknown", 200), 0);
});
test("classifyReferral uses the partner's friend discount %; self / unverified never get one", () => {
  const star = { id: 9, code: "INS234", name: "Insta Star", phone: "9800000009", discount_pct: 30, commission_pct: 30 };
  const r = classifyReferral({ input: "INS234", byCode: star, leadPhone: "9876543210", plan: "makeover" });
  assert.equal(r.discount, 1800);
  assert.equal(r.commission, 1800);
  assert.equal(classifyReferral({ input: "Insta Star", byName: [star], leadPhone: "9876543210", plan: "done-for-you" }).discount, 2700);
  assert.equal(classifyReferral({ input: "INS234", byCode: star, leadPhone: "9800000009", plan: "makeover" }).discount, undefined);
  assert.equal(classifyReferral({ input: "ZZZ999", leadPhone: "9876543210", plan: "makeover" }).discount, undefined);
});

/* ---------------- Influencer offer: no commission, custom code, short link, end date (12 Dec 2026) ---------------- */
import { offerEnded, friendDiscount, customCode, shortLinkCode, SHORT_LINK_CODES, MIN_RATE_PCT } from "../src/referral.js";
import { readFileSync as readFileSync_ } from "node:fs";
test("0% commission is allowed (influencer takes nothing): ₹0 per sale", () => {
  assert.equal(MIN_RATE_PCT, 0);
  assert.equal(ratePct(0), 0);
  assert.equal(commissionFor("makeover", 0), 0);
  assert.equal(commissionFor("done-for-you", 0), 0);
  const lok = { id: 1, code: "LOKESH", name: "Lokesh Patel", phone: "9800000001", commission_pct: 0, discount_pct: 30 };
  const r = classifyReferral({ input: "lokesh", byCode: lok, leadPhone: "9876543210", plan: "done-for-you" });
  assert.equal(r.source, SOURCE.REFERRAL);
  assert.equal(r.commission, 0);
  assert.equal(r.discount, 2700);
});
test("offer end: before the time → discount; at/after it → none; empty → no end; garbage → ended", () => {
  const now = Date.parse("2026-12-15T10:00:00Z");
  assert.equal(offerEnded(null, now), false);
  assert.equal(offerEnded("", now), false);
  assert.equal(offerEnded(undefined, now), false);
  assert.equal(offerEnded("2026-12-15T10:00:01Z", now), false);
  assert.equal(offerEnded("2026-12-15T10:00:00Z", now), true);
  assert.equal(offerEnded("2026-12-14T00:00:00Z", now), true);
  assert.equal(offerEnded("not a date", now), true);
  const p = { discount_pct: 30, offer_ends: "2026-12-15T12:00:00Z" };
  assert.equal(friendDiscount("makeover", p, now), 1800);
  assert.equal(friendDiscount("makeover", p, Date.parse("2026-12-15T12:00:00Z")), 0);
  assert.equal(friendDiscount("done-for-you", { discount_pct: 0, offer_ends: "2026-12-01T00:00:00Z" }, now), 0, "ended offer: not even the standard ₹300");
  assert.equal(friendDiscount("done-for-you", { discount_pct: 0, offer_ends: null }, now), 300);
  const ended = classifyReferral({ input: "LOKESH", byCode: { id: 1, code: "LOKESH", name: "L P", phone: "9800000001", commission_pct: 0, discount_pct: 30, offer_ends: "2026-12-14T00:00:00Z" }, leadPhone: "9876543210", plan: "makeover", now });
  assert.equal(ended.source, SOURCE.REFERRAL);
  assert.equal(ended.discount, 0);
  assert.match(ended.note, /offer had ended/);
});
test("custom code: LOKESH ok; short, numbers-first, symbols, website words refused", () => {
  assert.equal(customCode("lokesh"), "LOKESH");
  assert.equal(customCode(" Lokesh30 "), "LOKESH30");
  for (const bad of ["", "LK", "123LOK", "LOK-ESH", "LOKESH1234", "LOK ESH", "ABCDEFGHIJKLM", "blog", "ADMIN", "pricing", "<script>", null, undefined]) assert.equal(customCode(bad), "", String(bad));
  assert.equal(normalizeCode("lokesh"), "LOKESH", "a visitor typing lokesh is understood");
});
test("short link: /lokesh in any case, with or without the slash; nothing else", () => {
  for (const p of ["/lokesh", "/lokesh/", "/Lokesh", "/LOKESH/"]) assert.equal(shortLinkCode(p), "LOKESH", p);
  for (const p of ["/", "/blog/", "/lokesh/x", "/lokeshh", "/api/ref", "lokesh", "/lok", ""]) assert.equal(shortLinkCode(p), "", p);
});
test("every short link is switched on in wrangler.jsonc (run_worker_first), in all three spellings", () => {
  const w = readFileSync_(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  for (const c of SHORT_LINK_CODES) {
    const low = c.toLowerCase(), cap = low[0].toUpperCase() + low.slice(1);
    for (const p of [low, cap, c]) for (const s of ["", "/"]) assert.ok(w.includes('"/' + p + s + '"'), "/" + p + s);
  }
});
