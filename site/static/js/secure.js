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
    var load = function () {
      getJSON("/api/admin/clients").then(function (j) {
        if (!j.ok) { meta.textContent = ""; errBox.textContent = j._status === 403 ? "You’re not signed in as an admin." : (j.error || "Could not load."); errBox.hidden = false; return; }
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
    load();
  }
})();
