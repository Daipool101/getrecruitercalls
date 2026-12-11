// Private pages: /payment/, /welcome/, /admin/. The secure query string (?l=…&t=…) was moved out of the address bar
// into sessionStorage by an inline script in <head>, so it never reaches analytics or the referrer.
(function () {
  "use strict";
  var q;
  try { q = new URLSearchParams(location.search || sessionStorage.getItem("gs_priv_q") || ""); } catch (e) { q = new URLSearchParams(location.search); }
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var show = function (el, on) { if (el) el.hidden = !on; };
  var getJSON = function (url, opts) { return fetch(url, Object.assign({ headers: { Accept: "application/json" }, credentials: "same-origin" }, opts || {})).then(function (r) { return r.json().catch(function () { return { ok: false }; }).then(function (j) { j._status = r.status; return j; }); }); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };

  /* ---------------- /payment/ ---------------- */
  var pay = $('[data-page="payment"]');
  if (pay) {
    var st = q.get("status") || "invalid";
    if (!/^[a-z]{1,12}$/.test(st) || !pay.querySelector('[data-st="' + st + '"]')) st = "invalid";
    show(pay.querySelector('[data-st="' + st + '"]'), true);
    var l = q.get("l"), s = q.get("s");
    if (l && s) Array.prototype.forEach.call(pay.querySelectorAll("[data-retry]"), function (a) { a.href = "/api/pay?l=" + encodeURIComponent(l) + "&s=" + encodeURIComponent(s); });
    if (st === "pending" && l && s) {
      var tries = 0;
      var poll = function () {
        tries++;
        getJSON("/api/pay/status?l=" + encodeURIComponent(l) + "&s=" + encodeURIComponent(s)).then(function (j) {
          if (j.paid && j.next) return location.replace(j.next);
          if (j.failed) { show(pay.querySelector('[data-st="pending"]'), false); show(pay.querySelector('[data-st="failed"]'), true); return; }
          if (tries < 40) setTimeout(poll, 3000);
        }).catch(function () { if (tries < 40) setTimeout(poll, 5000); });
      };
      setTimeout(poll, 1500);
    }
  }

  /* ---------------- /welcome/ ---------------- */
  var wel = $('[data-page="welcome"]');
  if (wel) {
    var L = q.get("l"), T = q.get("t");
    var part = function (n) { return document.querySelector('[data-w="' + n + '"]'); };
    var form = $("[data-welcome-form]");
    if (!L || !T) { show(part("loading"), false); show(part("invalid"), true); }
    else getJSON("/api/welcome?l=" + encodeURIComponent(L) + "&t=" + encodeURIComponent(T)).then(function (j) {
      show(part("loading"), false);
      if (!j.ok) return show(part("invalid"), true);
      $("[data-name]").textContent = j.first_name || "there";
      $("[data-plan]").textContent = j.plan || "plan";
      show(part("ready"), true);
      show(part("form"), true);
      if (j.login) form.elements.login.value = j.login;
      if (j.submitted) show($("[data-resubmit]"), true);
    }).catch(function () { show(part("loading"), false); show(part("invalid"), true); });

    var noPass = $("[data-no-pass]");
    if (noPass) noPass.addEventListener("change", function () {
      show($("[data-pass-field]"), !noPass.checked); show($("[data-no-pass-note]"), noPass.checked);
      if (noPass.checked) form.elements.password.value = "";
    });
    var toggle = $("[data-pass-toggle]");
    if (toggle) toggle.addEventListener("click", function () {
      var p = form.elements.password; var hidden = p.type === "password";
      p.type = hidden ? "text" : "password"; toggle.textContent = hidden ? "Hide" : "Show";
    });

    if (form) form.addEventListener("submit", function (e) {
      e.preventDefault();
      var el = form.elements, status = form.querySelector(".form-status"), btn = form.querySelector('button[type="submit"]');
      var err = function (m, f) { status.textContent = m; status.className = "form-status err"; if (f) f.focus(); };
      var login = el.login.value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(login) && !/^(\+?91)?[6-9]\d{9}$/.test(login.replace(/[\s-]/g, ""))) return err("Enter the email or mobile number you use to log in to Naukri.", el.login);
      if (!el.no_password.checked && el.password.value.length < 4) return err("Enter your Naukri password, or tick “I don’t know my password”.", el.password);
      if (!el.consent.checked) return err("Please tick the box to agree.", el.consent);
      btn.disabled = true; btn.textContent = "Submitting…";
      getJSON("/api/welcome", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ l: L, t: T, login: login, password: el.no_password.checked ? "" : el.password.value, no_password: el.no_password.checked, consent: el.consent.checked }),
      }).then(function (j) {
        if (j.ok) {
          el.password.value = "";
          show(part("form"), false); show(part("done"), true);
          part("done").scrollIntoView({ block: "start" });
        } else { btn.disabled = false; btn.textContent = "Submit"; err(j.error || "Something went wrong. Please try again."); }
      }).catch(function () { btn.disabled = false; btn.textContent = "Submit"; err("Network error. Please try again."); });
    });
  }

  /* ---------------- /admin/ ---------------- */
  var adm = $('[data-page="admin"]');
  if (adm) {
    var list = $("[data-admin-list]"), meta = $("[data-admin-meta]"), errBox = $("[data-admin-error]");
    var post = function (path, body) { return getJSON("/api/admin/" + path, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) }); };
    var main = $("[data-admin-main]"), loginBox = $("[data-admin-login]"), signedIn = false;
    var load = function () {
      getJSON("/api/admin/clients").then(function (j) {
        if (j._status === 403) { signedIn = false; show(main, false); show(loginBox, true); var em = $("#adm-email"); if (em) em.focus(); return; }
        show(loginBox, false); show(main, true);
        if (!j.ok) { meta.textContent = ""; errBox.textContent = j.error || "Could not load."; errBox.hidden = false; return; }
        if (!signedIn) { signedIn = true; if (typeof loadPartners === "function") loadPartners(); }
        meta.textContent = j.clients.length + " paid client(s) · signed in as " + j.admin + " · Zoho mode: " + j.mode;
        list.innerHTML = j.clients.map(function (c) {
          var d = {}; try { d = JSON.parse(c.details || "{}"); } catch (e) {}
          var pw = c.has_password ? '<button class="btn btn-sm btn-dark" data-act="reveal" data-id="' + c.id + '">Show password</button> <span class="pw" data-pw="' + c.id + '"></span>'
            : (c.deleted_at ? "<i>Deleted " + esc(c.deleted_at.slice(0, 10)) + "</i>" : d.no_password ? "<b>Customer doesn’t know it: contact on WhatsApp</b>" : "<i>Not shared yet</i>");
          return '<div class="card admin-card"><h3>' + esc(c.name) + ' <small>#' + c.id + "</small></h3>" +
            "<p><b>" + esc(({ makeover: "Profile Makeover", "done-for-you": "Done-For-You Job Search" })[c.plan] || c.plan) + "</b> · ₹" + esc(Number(c.paid_amount || 0).toLocaleString("en-IN")) + (Number(c.discount_inr) > 0 ? " (₹" + esc(Number(c.discount_inr).toLocaleString("en-IN")) + " referral discount)" : "") + " · paid " + esc((c.paid_at || "").slice(0, 10)) + " · " + esc(c.payment_id || "") + "</p>" +
            "<p>📞 " + esc(c.phone) + " · ✉️ " + esc(c.email) + "</p>" +
            "<p>Role: " + esc(c.target_role) + " · " + esc(c.experience) + (c.referral_code ? " · Referral " + esc(c.referral_code) + " (₹" + esc(c.commission_inr) + " " + esc(c.commission_status) + ")" : "") + "</p>" +
            "<p>Naukri login: <b>" + esc(c.login || "-") + "</b> · Password: " + pw + "</p>" +
            '<p class="admin-actions">' + (c.resume_name ? '<a class="btn btn-sm btn-outline" href="/api/admin/resume?lead=' + c.id + '">Resume</a> ' : "") +
            (c.has_password && !c.work_done_at ? '<button class="btn btn-sm btn-outline" data-act="complete" data-id="' + c.id + '">Work complete (delete password in 30 days)</button> ' : "") +
            (c.work_done_at ? "<span class=note-small>Work complete " + esc(c.work_done_at.slice(0, 10)) + ", password deletes " + esc((c.delete_after || "").slice(0, 10)) + "</span> " : "") +
            (c.has_password ? '<button class="btn btn-sm btn-outline" data-act="delete-now" data-id="' + c.id + '">Delete password now</button>' : "") + "</p></div>";
        }).join("") || "<p>No paid clients yet.</p>";
      }).catch(function () { errBox.textContent = "Network error."; errBox.hidden = false; });
    };
    list.addEventListener("click", function (e) {
      var b = e.target.closest("[data-act]"); if (!b) return;
      var id = Number(b.getAttribute("data-id")), act = b.getAttribute("data-act");
      if (act === "reveal") return post("reveal", { lead_id: id }).then(function (j) { var s = list.querySelector('[data-pw="' + id + '"]'); s.textContent = j.ok ? j.password : (j.error || "Error"); setTimeout(function () { s.textContent = ""; }, 30000); });
      if (act === "delete-now" && !confirm("Delete this password permanently?")) return;
      post(act, { lead_id: id }).then(load);
    });

    // Email-code sign-in (used when Cloudflare Access isn't in front of the page).
    var lstatus = $("[data-login-status]"), fEmail = $("[data-login-email]"), fCode = $("[data-login-code]"), loginEmail = "";
    var lsay = function (t, bad) { lstatus.textContent = t; lstatus.className = "form-status" + (bad ? " err" : " ok"); };
    var lpost = function (step, body) { return getJSON("/api/admin-login/" + step, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) }); };
    if (fEmail) fEmail.addEventListener("submit", function (e) {
      e.preventDefault();
      var v = fEmail.elements.email.value.trim(), btn = fEmail.querySelector("button");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) return lsay("Enter a valid email address.", true);
      btn.disabled = true; lsay("Sending…");
      lpost("start", { email: v }).then(function (j) {
        btn.disabled = false;
        if (!j.ok) return lsay(j.error || "Could not send the code.", true);
        loginEmail = v; show(fEmail, false); show(fCode, true); fCode.elements.code.value = ""; fCode.elements.code.focus();
        lsay(j.message || "Code sent. Check your email.");
      }).catch(function () { btn.disabled = false; lsay("Network error. Please try again.", true); });
    });
    if (fCode) fCode.addEventListener("submit", function (e) {
      e.preventDefault();
      var c = fCode.elements.code.value.replace(/\s/g, ""), btn = fCode.querySelector('button[type="submit"]');
      if (!/^\d{6}$/.test(c)) return lsay("Enter the 6-digit code from the email.", true);
      btn.disabled = true; lsay("Checking…");
      lpost("verify", { email: loginEmail, code: c }).then(function (j) {
        btn.disabled = false;
        if (!j.ok) return lsay(j.error || "Wrong code.", true);
        lsay(""); show(fCode, false); show(fEmail, true); load();
      }).catch(function () { btn.disabled = false; lsay("Network error. Please try again.", true); });
    });
    var back = $("[data-login-back]");
    if (back) back.addEventListener("click", function () { show(fCode, false); show(fEmail, true); lsay(""); fEmail.elements.email.focus(); });
    var out = $("[data-admin-logout]");
    if (out) out.addEventListener("click", function () { lpost("logout", {}).then(function () { location.reload(); }); });

    // Referral partners: rate (default 20%, e.g. 30% for an influencer) + "mark as paid".
    var plist = $("[data-partners-list]"), pmeta = $("[data-partners-meta]"), psearch = $("[data-partners-search]"), partners = [], limits = { min: 5, max: 50, maxDisc: 50 };
    var when = function (d) { return d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }); };
    var localInput = function (d) { var z = function (n) { return (n < 10 ? "0" : "") + n; }; return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()) + "T" + z(d.getHours()) + ":" + z(d.getMinutes()); };
    var rupees = function (n) { return "₹" + Number(n || 0).toLocaleString("en-IN"); };
    var renderPartners = function () {
      var q = (psearch.value || "").trim().toLowerCase();
      var rows = partners.filter(function (p) { return !q || [p.name, p.code, p.phone, p.upi_phone].join(" ").toLowerCase().indexOf(q) >= 0; });
      plist.innerHTML = rows.map(function (p) {
        var special = Number(p.commission_pct) !== 20, disc = Number(p.discount_pct) || 0;
        var ends = p.offer_ends ? new Date(p.offer_ends) : null, ended = !!p.offer_ended;
        var offerBadge = ended ? ' <span class="rate-badge rate-ended">Offer ended</span>'
          : ends ? ' <span class="rate-badge rate-special">Ends ' + esc(when(ends)) + '</span>' : '';
        var link = p.short_link ? location.origin + "/" + String(p.code).toLowerCase() : location.origin + "/?ref=" + encodeURIComponent(p.code);
        return '<div class="card admin-card partner-card"><h3>' + esc(p.name) + ' <small>' + esc(p.code) + '</small> <span class="rate-badge' + (special ? " rate-special" : "") + '">' + (Number(p.commission_pct) === 0 ? "No commission" : esc(p.commission_pct) + "%") + '</span>' + (disc && !ended ? ' <span class="rate-badge rate-special">Friends ' + disc + '% off</span>' : '') + offerBadge + '</h3>' +
          "<p>📞 " + esc(p.phone) + " · UPI " + esc(p.upi_phone) + " · ✉️ " + esc(p.email) + " · joined " + esc(String(p.created_at || "").slice(0, 10)) + "</p>" +
          "<p>Share link: <b>" + esc(link) + "</b></p>" +
          "<p>Referred <b>" + esc(p.referred) + "</b> · Paid <b>" + esc(p.paid_clients) + "</b> · <b>Due now " + rupees(p.due_inr) + "</b> · Paid out " + rupees(p.paid_out_inr) + " · Waiting (not paid yet) " + rupees(p.potential_inr) + "</p>" +
          '<p class="admin-actions"><label class="rate-field">Rate <input type="number" inputmode="numeric" min="' + limits.min + '" max="' + limits.max + '" step="1" value="' + esc(p.commission_pct) + '" data-rate="' + p.id + '"> %</label>' +
          '<button class="btn btn-sm btn-dark" data-pact="rate" data-id="' + p.id + '">Save rate</button>' +
          '<label class="rate-field">Friend discount <input type="number" inputmode="numeric" min="0" max="' + limits.maxDisc + '" step="1" value="' + disc + '" data-disc="' + p.id + '"> %</label>' +
          '<button class="btn btn-sm btn-dark" data-pact="disc" data-id="' + p.id + '">Save discount</button>' +
          (Number(p.due_inr) > 0 ? '<button class="btn btn-sm btn-outline" data-pact="paid" data-id="' + p.id + '" data-due="' + esc(p.due_inr) + '" data-name="' + esc(p.name) + '">Mark ' + rupees(p.due_inr) + " as paid</button>" : "") +
          '</p><p class="admin-actions"><label class="rate-field">Code <input type="text" maxlength="15" autocomplete="off" spellcheck="false" value="' + esc(p.code) + '" data-code="' + p.id + '" class="code-input"></label>' +
          '<button class="btn btn-sm btn-dark" data-pact="code" data-id="' + p.id + '">Save code</button>' +
          '</p><p class="admin-actions"><label class="rate-field">Offer ends <input type="datetime-local" value="' + esc(ends && !ended ? localInput(ends) : "") + '" data-ends="' + p.id + '" class="ends-input"></label>' +
          '<button class="btn btn-sm btn-dark" data-pact="ends" data-id="' + p.id + '">Save end date</button>' +
          (ends && !ended ? '<button class="btn btn-sm btn-outline" data-pact="endnow" data-id="' + p.id + '" data-name="' + esc(p.name) + '">End offer now</button>' : "") +
          (ends ? '<button class="btn btn-sm btn-outline" data-pact="noend" data-id="' + p.id + '">' + (ended ? "Restart offer (no end date)" : "Remove end date") + "</button>" : "") +
          '</p><p class="note-small" data-pmsg="' + p.id + '" role="status"></p></div>';
      }).join("") || (partners.length ? "<p>No partner matches your search.</p>" : "<p>No referral partners yet.</p>");
    };
    var loadPartners = function () {
      getJSON("/api/admin/partners").then(function (j) {
        if (!j.ok) { pmeta.textContent = j.error || "Could not load partners."; return; }
        partners = j.partners || []; limits = { min: typeof j.min_pct === "number" ? j.min_pct : 5, max: j.max_pct || 50, maxDisc: j.max_discount_pct || 50 };
        var special = partners.filter(function (p) { return Number(p.commission_pct) !== 20; }).length;
        var discs = partners.filter(function (p) { return Number(p.discount_pct) > 0; }).length;
        pmeta.textContent = partners.length + " partner(s)" + (special ? " · " + special + " on a special rate" : "") + (discs ? " · " + discs + " with a special friend discount" : "");
        renderPartners();
      }).catch(function () { pmeta.textContent = "Network error."; });
    };
    if (plist) {
      psearch.addEventListener("input", renderPartners);
      plist.addEventListener("click", function (e) {
        var b = e.target.closest("[data-pact]"); if (!b) return;
        var id = Number(b.getAttribute("data-id")), msg = plist.querySelector('[data-pmsg="' + id + '"]');
        var say = function (t, bad) { msg.textContent = t; msg.style.color = bad ? "#B42318" : "#1A7F4B"; };
        if (b.getAttribute("data-pact") === "rate") {
          var raw = plist.querySelector('[data-rate="' + id + '"]').value.trim(), pct = Number(raw);
          if (!/^\d+$/.test(raw) || pct < limits.min || pct > limits.max) return say("Enter a whole number from " + limits.min + " to " + limits.max + ".", true);
          b.disabled = true;
          return post("partner-rate", { referrer_id: id, pct: pct }).then(function (j) {
            b.disabled = false;
            if (!j.ok) return say(j.error || "Could not save.", true);
            loadPartners();
            setTimeout(function () { var m = plist.querySelector('[data-pmsg="' + id + '"]'); if (m) { m.textContent = "Saved: " + pct + "% from now" + (j.pending_updated ? " (" + j.pending_updated + " unpaid referral(s) updated)" : "") + "."; m.style.color = "#1A7F4B"; } }, 400);
          }).catch(function () { b.disabled = false; say("Network error.", true); });
        }
        var after = function (text) { loadPartners(); setTimeout(function () { var m = plist.querySelector('[data-pmsg="' + id + '"]'); if (m) { m.textContent = text; m.style.color = "#1A7F4B"; } }, 400); };
        if (b.getAttribute("data-pact") === "code") {
          var code = plist.querySelector('[data-code="' + id + '"]').value.trim().toUpperCase();
          if (!/^[A-Z]{3,12}[0-9]{0,3}$/.test(code)) return say("Code: 3-12 letters, then up to 3 numbers (e.g. LOKESH).", true);
          if (!confirm("Change this partner's code to " + code + "? Their old code and old link stop working.")) return;
          b.disabled = true;
          return post("partner-code", { referrer_id: id, code: code }).then(function (j) {
            b.disabled = false;
            if (!j.ok) return say(j.error || "Could not save.", true);
            after("Saved: code is now " + j.code + "." + (j.short_link ? " Short link works: " + location.host + "/" + j.code.toLowerCase() : ""));
          }).catch(function () { b.disabled = false; say("Network error.", true); });
        }
        if (b.getAttribute("data-pact") === "ends" || b.getAttribute("data-pact") === "endnow" || b.getAttribute("data-pact") === "noend") {
          var act = b.getAttribute("data-pact"), endsVal = null;
          if (act === "ends") {
            var raw2 = plist.querySelector('[data-ends="' + id + '"]').value, d = raw2 ? new Date(raw2) : null;
            if (!d || isNaN(d.getTime()) || d.getTime() <= Date.now()) return say("Pick a date and time in the future.", true);
            endsVal = d.toISOString();
          }
          if (act === "endnow") { if (!confirm("End " + b.getAttribute("data-name") + "'s offer now? New visitors with this code get no discount.")) return; endsVal = "now"; }
          b.disabled = true;
          return post("partner-offer", { referrer_id: id, ends: endsVal }).then(function (j) {
            b.disabled = false;
            if (!j.ok) return say(j.error || "Could not save.", true);
            after(act === "ends" ? "Saved: offer ends " + when(new Date(j.offer_ends)) + "." : act === "endnow" ? "Offer ended. New visitors with this code get no discount." : "Saved: no end date. The offer runs until you change it.");
          }).catch(function () { b.disabled = false; say("Network error.", true); });
        }
        if (b.getAttribute("data-pact") === "disc") {
          var draw = plist.querySelector('[data-disc="' + id + '"]').value.trim(), dpct = Number(draw);
          if (!/^\d+$/.test(draw) || dpct > limits.maxDisc) return say("Friend discount: enter a whole number from 0 to " + limits.maxDisc + " (0 = standard ₹200 / ₹300 off).", true);
          b.disabled = true;
          return post("partner-discount", { referrer_id: id, pct: dpct }).then(function (j) {
            b.disabled = false;
            if (!j.ok) return say(j.error || "Could not save.", true);
            loadPartners();
            setTimeout(function () { var m = plist.querySelector('[data-pmsg="' + id + '"]'); if (m) { m.textContent = "Saved: " + (dpct ? "friends get " + dpct + "% off (" + rupees(Math.round(5999 * dpct / 100)) + " / " + rupees(Math.round(8999 * dpct / 100)) + " off)" : "standard ₹200 / ₹300 off") + " on new sign-ups from now."; m.style.color = "#1A7F4B"; } }, 400);
          }).catch(function () { b.disabled = false; say("Network error.", true); });
        }
        if (b.getAttribute("data-pact") === "paid") {
          if (!confirm("Have you sent " + rupees(b.getAttribute("data-due")) + " to " + b.getAttribute("data-name") + " on UPI? This marks it as paid.")) return;
          b.disabled = true;
          return post("partner-paid", { referrer_id: id }).then(function (j) {
            if (!j.ok) { b.disabled = false; return say(j.error || "Could not save.", true); }
            loadPartners();
          }).catch(function () { b.disabled = false; say("Network error.", true); });
        }
      });
    }
    load();
  }
})();
