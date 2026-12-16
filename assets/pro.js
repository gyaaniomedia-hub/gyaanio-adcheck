/* Gyaanio AdCheck Pro, loaded on every page.
   1. Sends the signed in session token (x-pro-token) with every call to the AdCheck functions,
      so paid accounts use their plan instead of the free limits.
   2. Shows the upgrade box when a function answers 429 with { upgrade: true }.
   3. Shows "Sign in" or the plan name in the nav, and skips the free lead forms for signed in accounts.
   Public API: window.GyaanioPro = { api, token, me, signOut, setToken, showUpgrade } */
(function () {
  var BASE = "https://fktqdtxlbgixvozllnbq.supabase.co/functions/v1/";
  var TOKEN_KEY = "gy_pro_token", ME_KEY = "gy_pro_me";
  function ga(name, params) { if (window.gtag) window.gtag("event", name, params || {}); }
  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} }
  function token() { return get(TOKEN_KEY) || ""; }
  function cachedMe() { try { return JSON.parse(get(ME_KEY) || "null"); } catch (e) { return null; } }

  // 1. Add the token to function calls made by any page script.
  var realFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var isFn = url.indexOf(BASE) === 0 || url.indexOf("/functions/v1/") !== -1;
    if (!isFn) return realFetch(input, init);
    var t = token();
    if (t && typeof input === "string") {
      init = init || {};
      var h = new Headers(init.headers || {});
      if (!h.has("x-pro-token")) h.set("x-pro-token", t);
      init = Object.assign({}, init, { headers: h });
    }
    return realFetch(input, init).then(function (res) {
      if (res.status === 429 || res.status === 401) {
        res.clone().json().then(function (j) {
          if (j && j.upgrade) showUpgrade(j);
          if (j && j.signed_out) clearSession();
        }).catch(function () {});
      }
      return res;
    });
  };

  function api(fn, body) {
    return window.fetch(BASE + fn, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok || j.error) { var e = new Error(j.error || "status " + r.status); e.friendly = !!j.error; e.status = r.status; e.body = j; throw e; }
          return j;
        });
      });
  }

  function clearSession() { set(TOKEN_KEY, null); set(ME_KEY, null); paintNav(null); }
  function setToken(t, me) {
    set(TOKEN_KEY, t);
    if (me) { me._at = Date.now(); set(ME_KEY, JSON.stringify(me)); }
    paintNav(me || null); unlockLeadForms(me);
  }
  function me(force) {
    if (!token()) return Promise.resolve(null);
    var c = cachedMe();
    if (!force && c && Date.now() - (c._at || 0) < 5 * 60 * 1000) return Promise.resolve(c);
    return api("pro-auth", { action: "me" }).then(function (m) {
      m._at = Date.now(); set(ME_KEY, JSON.stringify(m)); paintNav(m); unlockLeadForms(m); return m;
    }).catch(function (e) { if (e.status === 401) clearSession(); return null; });
  }
  function signOut() {
    var done = function () { clearSession(); };
    return api("pro-auth", { action: "logout" }).then(done, done);
  }

  // 3. Nav: "Sign in" or the plan name.
  function paintNav(m) {
    var links = document.querySelectorAll("[data-pro-nav]");
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      if (!m) { a.textContent = "Sign in"; a.classList.remove("is-pro"); continue; }
      a.textContent = m.plan === "free" ? "Account" : m.plan_name || "Pro";
      a.classList.toggle("is-pro", m.plan !== "free");
    }
  }
  // Signed in people already gave their name and email: do not ask again before a PDF or report.
  function unlockLeadForms(m) {
    if (!m || !m.account || !m.account.email) return;
    var lead = { name: m.account.name || m.account.email.split("@")[0], email: m.account.email, whatsapp: m.account.whatsapp || "", brokerage: m.account.company || "", company: m.account.company || "" };
    try {
      if (!localStorage.getItem("adcheck_lead_v1")) localStorage.setItem("adcheck_lead_v1", JSON.stringify(lead));
      if (!localStorage.getItem("aivis_lead_v1")) localStorage.setItem("aivis_lead_v1", JSON.stringify(lead));
    } catch (e) {}
  }

  // 2. Upgrade box.
  var box;
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function showUpgrade(info) {
    info = info || {};
    var paid = info.code === "plan_limit";
    ga("upgrade_prompt_shown", { tool: info.tool || "", code: info.code || "", page: location.pathname });
    if (!box) {
      box = document.createElement("div");
      box.className = "gate";
      box.setAttribute("role", "dialog"); box.setAttribute("aria-modal", "true"); box.setAttribute("aria-labelledby", "upTitle");
      document.body.appendChild(box);
      box.addEventListener("click", function (e) { if (e.target === box || (e.target.closest && e.target.closest(".gate-x"))) close(); });
      document.addEventListener("keydown", function (e) { if (e.key === "Escape" && box.classList.contains("on")) close(); });
    }
    var signedIn = !!token();
    box.innerHTML =
      '<div class="gate-card up-card">' +
        '<button type="button" class="gate-x" aria-label="Close">&times;</button>' +
        '<div class="eyebrow">' + (paid ? "Monthly allowance reached" : "Free limit reached") + "</div>" +
        '<h3 id="upTitle">' + (paid ? "Your team has been busy." : "Keep going with <span>AdCheck Pro</span>") + "</h3>" +
        '<p class="gate-sub">' + esc(info.error || "") + "</p>" +
        (paid ? "" : '<ul class="up-list"><li>300 ad checks and bulk audits a month</li><li>60 AI listings in English and Arabic</li><li>4 AI visibility reports a month</li><li>PDF reports with no forms</li></ul>') +
        '<a class="btn gold gate-go" href="' + (paid ? "account.html" : "pricing.html") + '" data-up-go>' + (paid ? "See my plan" : "See plans from AED 149") + "</a>" +
        (signedIn || paid ? "" : '<p class="gate-fine">Already on Pro? <a href="account.html?next=' + encodeURIComponent(location.pathname.replace(/^\//, "") || "index.html") + '">Sign in</a></p>') +
      "</div>";
    box.querySelector("[data-up-go]").addEventListener("click", function () { ga("upgrade_prompt_click", { tool: info.tool || "", code: info.code || "" }); });
    box.classList.add("on"); document.body.classList.add("gate-open");
  }
  function close() { if (box) box.classList.remove("on"); document.body.classList.remove("gate-open"); }

  window.GyaanioPro = { api: api, token: token, me: me, signOut: signOut, setToken: setToken, showUpgrade: showUpgrade, base: BASE };

  function boot() { paintNav(token() ? cachedMe() || { plan: "free" } : null); if (token()) me(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
