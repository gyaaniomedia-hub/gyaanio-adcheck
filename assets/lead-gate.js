/* Gyaanio AdCheck lead gate: asks for name and email once before the first PDF download.
   Usage: GyaanioLeadGate.require({ page: "check" | "audit", context: {...} }).then(download)
   The lead is remembered in this browser, so later downloads go straight through. */
(function () {
  var ENDPOINT = "https://fktqdtxlbgixvozllnbq.supabase.co/functions/v1/adcheck-lead";
  var STORE = "adcheck_lead_v1";

  function saved() { try { return JSON.parse(localStorage.getItem(STORE) || "null"); } catch (e) { return null; } }
  function remember(l) { try { localStorage.setItem(STORE, JSON.stringify(l)); } catch (e) {} }
  function utm() {
    var q = new URLSearchParams(location.search);
    return { source: q.get("utm_source") || "", medium: q.get("utm_medium") || "", campaign: q.get("utm_campaign") || "", referrer: document.referrer || "" };
  }
  function send(lead, opts) {
    return fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: lead.name, email: lead.email, whatsapp: lead.whatsapp, brokerage: lead.brokerage,
        website: lead.website || "", page: opts.page, context: opts.context || {}, utm: utm(),
        contact_ok: lead.contact === true
      })
    }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok || j.error) { var e = new Error(j.error || "status " + r.status); e.friendly = !!j.error; throw e; } return j; }); });
  }

  var modal;
  var DEFAULT_COPY = {
    eyebrow: "Your PDF report",
    title: "Where should we send updates when the rules change?",
    sub: "Your report downloads straight away. Tick the box if you would also like DLD rule updates or a free review of your templates.",
    button: "Download my report"
  };
  function applyCopy(c) {
    c = c || DEFAULT_COPY;
    modal.querySelector(".eyebrow").textContent = c.eyebrow || DEFAULT_COPY.eyebrow;
    modal.querySelector("#gateTitle").textContent = c.title || DEFAULT_COPY.title;
    modal.querySelector(".gate-sub").textContent = c.sub || DEFAULT_COPY.sub;
    modal.querySelector(".gate-go .label").textContent = c.button || DEFAULT_COPY.button;
  }
  function build() {
    modal = document.createElement("div");
    modal.className = "gate";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "gateTitle");
    modal.innerHTML =
      '<form class="gate-card" novalidate>' +
        '<button type="button" class="gate-x" aria-label="Close">&times;</button>' +
        '<div class="eyebrow">Your PDF report</div>' +
        '<h3 id="gateTitle">Where should we send updates when the rules change?</h3>' +
        '<p class="gate-sub">Your report downloads straight away. Tick the box if you would also like DLD rule updates or a free review of your templates.</p>' +
        '<label class="field" for="gName">Name</label><input id="gName" name="name" autocomplete="name" required>' +
        '<label class="field" for="gEmail">Work email</label><input id="gEmail" name="email" type="email" autocomplete="email" required>' +
        '<label class="field" for="gWa">WhatsApp <span class="hint">Optional</span></label><input id="gWa" name="whatsapp" type="tel" autocomplete="tel" placeholder="+971 5X XXX XXXX">' +
        '<label class="field" for="gBroker">Brokerage or developer <span class="hint">Optional</span></label><input id="gBroker" name="brokerage" autocomplete="organization">' +
        '<label class="gate-consent"><input type="checkbox" name="contact"> <span>Send me DLD rule updates and contact me about my report. Optional.</span></label>' +
        '<input class="gate-hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">' +
        '<div class="error" role="alert"></div>' +
        '<button type="submit" class="btn gold gate-go"><span class="spinner" aria-hidden="true"></span><span class="label">Download my report</span></button>' +
        '<p class="gate-fine">We contact you only if you tick the box. Guidance only, not legal advice. <a href="privacy.html" target="_blank" rel="noopener">Privacy notice</a></p>' +
      '</form>';
    document.body.appendChild(modal);
    return modal;
  }

  function require(opts) {
    opts = opts || {};
    var have = saved();
    if (have && have.email) {
      // Already known: log this report against the lead quietly, never block the download on it.
      send(have, opts).catch(function () {});
      return Promise.resolve(have);
    }
    if (!modal) build();
    applyCopy(opts.copy);
    var form = modal.querySelector("form"), err = modal.querySelector(".error"), go = modal.querySelector(".gate-go");
    var preset = document.getElementById("brokerName") || document.getElementById("brokerNameAudit");
    if (preset && preset.value && !form.brokerage.value) form.brokerage.value = preset.value;
    modal.classList.add("on");
    document.body.classList.add("gate-open");
    setTimeout(function () { form.name.focus(); }, 30);

    return new Promise(function (resolve, reject) {
      function close(ok, lead) {
        modal.classList.remove("on");
        document.body.classList.remove("gate-open");
        form.onsubmit = null; modal.onclick = null; document.removeEventListener("keydown", onKey);
        ok ? resolve(lead) : reject(Object.assign(new Error("cancelled"), { cancelled: true }));
      }
      function onKey(e) { if (e.key === "Escape") close(false); }
      document.addEventListener("keydown", onKey);
      modal.onclick = function (e) { if (e.target === modal || e.target.classList.contains("gate-x")) close(false); };
      form.onsubmit = function (e) {
        e.preventDefault();
        err.classList.remove("show");
        var lead = { name: form.name.value.trim(), email: form.email.value.trim(), whatsapp: form.whatsapp.value.trim(), brokerage: form.brokerage.value.trim(), website: form.website.value, contact: form.contact.checked };
        if (lead.name.length < 2) { err.textContent = "Please enter your name."; err.classList.add("show"); form.name.focus(); return; }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(lead.email)) { err.textContent = "Please enter a valid email address."; err.classList.add("show"); form.email.focus(); return; }
        go.disabled = true; go.classList.add("loading");
        send(lead, opts).then(function () {
          remember({ name: lead.name, email: lead.email, whatsapp: lead.whatsapp, brokerage: lead.brokerage });
          if (window.gtag) window.gtag("event", "generate_lead", { source: "adcheck", page: opts.page });
          close(true, lead);
        }).catch(function (x) {
          if (x && x.friendly) { err.textContent = x.message; err.classList.add("show"); return; }
          // Never hold the report hostage to a network error.
          remember({ name: lead.name, email: lead.email, whatsapp: lead.whatsapp, brokerage: lead.brokerage });
          close(true, lead);
        }).finally(function () { go.disabled = false; go.classList.remove("loading"); });
      };
    });
  }

  window.GyaanioLeadGate = { require: require, known: function () { var l = saved(); return !!(l && l.email); } };
})();
