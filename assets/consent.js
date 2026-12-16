/* Gyaanio AdCheck cookie consent, loaded on every page right after the Google Analytics snippet.
   Google Analytics stays off until the visitor says yes: the gtag.js library is not even downloaded
   before that, and consent mode starts as "denied". The choice is kept in localStorage (gy_consent).
   Any element with data-cookie-settings reopens the choice. Public API: window.GyaanioConsent */
(function () {
  var KEY = "gy_consent", GA_ID = "G-QRQ4XKT8R8";
  var loaded = false, box = null;
  function get() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function set(v) { try { localStorage.setItem(KEY, v); } catch (e) {} }
  function gt() { if (window.gtag) window.gtag.apply(null, arguments); }

  function loadGA() {
    gt("consent", "update", { analytics_storage: "granted" });
    if (loaded) return;
    loaded = true;
    var s = document.createElement("script");
    s.async = true;
    s.src = "https://www.googletagmanager.com/gtag/js?id=" + GA_ID;
    document.head.appendChild(s);
  }
  function clearGA() {
    gt("consent", "update", { analytics_storage: "denied" });
    var names = document.cookie.split(";").map(function (c) { return c.split("=")[0].trim(); }).filter(function (n) { return /^_ga/.test(n); });
    var host = location.hostname, parts = host.split("."), domains = ["", host, "." + host];
    if (parts.length > 2) domains.push("." + parts.slice(-2).join("."));
    names.forEach(function (n) { domains.forEach(function (d) { document.cookie = n + "=; Max-Age=0; path=/" + (d ? "; domain=" + d : ""); }); });
  }

  function close() { if (box) box.classList.remove("on"); }
  function choose(v) {
    set(v);
    if (v === "granted") loadGA(); else clearGA();
    close();
  }
  function open() {
    if (!box) {
      var priv = (location.pathname.indexOf("/") === 0 ? "/" : "") + "privacy.html";
      box = document.createElement("div");
      box.className = "consent-bar";
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-label", "Cookie choice");
      box.innerHTML =
        '<p><b>Analytics cookies?</b> We would like to use Google Analytics to see which tools help Dubai agents most. It stays off unless you say yes. The tools work the same either way. <a href="' + priv + '#cookies">Privacy notice</a></p>' +
        '<div class="consent-actions"><button type="button" class="btn ghost" data-c="denied">Decline</button><button type="button" class="btn ghost" data-c="granted">Accept analytics</button></div>';
      box.addEventListener("click", function (e) {
        var b = e.target.closest && e.target.closest("[data-c]");
        if (b) choose(b.getAttribute("data-c"));
      });
      document.body.appendChild(box);
    }
    box.classList.add("on");
  }

  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("[data-cookie-settings]");
    if (a) { e.preventDefault(); open(); }
  });

  var c = get();
  if (c === "granted") loadGA();
  else if (c !== "denied") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", open); else open();
  }
  window.GyaanioConsent = { open: open, state: function () { return get() || "unset"; } };
})();
