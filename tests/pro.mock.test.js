// Run: node tests/pro.mock.test.js
// Front end check for AdCheck Pro with the backend mocked (no API spend, no payments):
// pricing page and founding offer, sign in by email code, straight to checkout after sign in,
// account page usage and team, the token sent with tool calls, and the upgrade box on a 429.
// Screenshots go to OUT (default /tmp/proshots).
const { chromium } = require("playwright");
const http = require("http"), fs = require("fs"), path = require("path");
const ROOT = path.resolve(__dirname, "..");
const OUT = process.env.OUT || "/tmp/proshots";
fs.mkdirSync(OUT, { recursive: true });

function serve() {
  return new Promise((res) => {
    const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".jpg": "image/jpeg", ".ttf": "font/ttf", ".woff2": "font/woff2", ".ico": "image/x-icon" };
    const srv = http.createServer((req, r) => {
      const p = path.join(ROOT, decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html");
      if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { r.writeHead(404); return r.end(); }
      r.writeHead(200, { "Content-Type": types[path.extname(p)] || "application/octet-stream" }); fs.createReadStream(p).pipe(r);
    }).listen(0, () => res(srv));
  });
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, x-client-info, apikey, content-type, x-pro-token", "access-control-allow-methods": "POST, OPTIONS" };
const PRICES = {
  currency: "AED", founding: { left: 17, total: 20, discount_percent: 50 }, checkout_on: true, checkout_live: false,
  plans: [
    { id: "pro", name: "Agent Pro", seats: 1, price: { month: 149, year: 1490 }, founding_price: { month: 75, year: 745 }, self_serve: true },
    { id: "brokerage", name: "Brokerage", seats: 5, price: { month: 899, year: 8990 }, founding_price: { month: 450, year: 4495 }, self_serve: true },
    { id: "developer", name: "Developer", seats: 10, price: { month: 2500, year: null }, founding_price: null, self_serve: false },
  ],
};
function meFor(plan) {
  const paid = plan !== "free";
  return {
    account: { email: "owner@palmcrest.ae", name: "Sara", company: "Palm Crest Realty", whatsapp: "" },
    plan, plan_name: { free: "Free", pro: "Agent Pro", brokerage: "Brokerage" }[plan], plan_status: paid ? "active" : "none",
    plan_expires_at: paid ? "2027-01-16T10:00:00Z" : null, cancel_at_period_end: false, provider: paid ? "stripe" : null, founding: paid,
    team_member: false, team_owner_email: null, seats: plan === "brokerage" ? 5 : 1,
    team: plan === "brokerage" ? [{ email: "omar@palmcrest.ae", name: "Omar", joined: true }, { email: "lina@palmcrest.ae", name: null, joined: false }] : [],
    can_manage_billing: paid, cycle_resets_at: paid ? "2027-01-16T10:00:00Z" : null,
    usage: paid ? { check: { used: 1840, limit: 2000 }, listing: { used: 96, limit: 400 }, aivis: { used: 3, limit: 20 } } : {},
  };
}

(async () => {
  const srv = await serve(); const base = `http://127.0.0.1:${srv.address().port}/`;
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome" });
  let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

  for (const vp of [{ name: "desktop", width: 1440, height: 1000 }, { name: "phone", width: 390, height: 844 }]) {
    const seen = { auth: [], billing: [], adcheck: [] };
    let plan = "free";
    let adcheckMode = "limit";
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await ctx.route(/googletagmanager/, (r) => r.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await ctx.route(/checkout\.stripe\.test/, (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<h1>Stripe checkout (mock)</h1>" }));
    const reply = (route, status, body) => route.fulfill({ status, contentType: "application/json", headers: CORS, body: JSON.stringify(body) });
    await ctx.route(/functions\/v1\/pro-auth/, async (route) => {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 200, headers: CORS, body: "ok" });
      const b = JSON.parse(route.request().postData() || "{}"); seen.auth.push({ b, token: route.request().headers()["x-pro-token"] || "" });
      if (b.action === "request_code") return reply(route, 200, { ok: true });
      if (b.action === "verify_code") return b.code === "123456" ? reply(route, 200, { ok: true, token: "tok_".padEnd(40, "x"), me: meFor(plan) }) : reply(route, 400, { error: "That code is not right. Check the email and try again." });
      if (b.action === "me") return reply(route, 200, meFor(plan));
      if (b.action === "invite") return reply(route, 200, meFor(plan));
      if (b.action === "logout") return reply(route, 200, { ok: true });
      return reply(route, 400, { error: "Unknown action" });
    });
    await ctx.route(/functions\/v1\/pro-billing/, async (route) => {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 200, headers: CORS, body: "ok" });
      const b = JSON.parse(route.request().postData() || "{}"); seen.billing.push({ b, token: route.request().headers()["x-pro-token"] || "" });
      if (b.action === "prices") return reply(route, 200, PRICES);
      if (b.action === "checkout") return reply(route, 200, { url: "https://checkout.stripe.test/cs_1", founding: true });
      if (b.action === "portal") return reply(route, 200, { url: "https://checkout.stripe.test/portal" });
      return reply(route, 400, { error: "Unknown action" });
    });
    await ctx.route(/functions\/v1\/adcheck-v2/, async (route) => {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 200, headers: CORS, body: "ok" });
      seen.adcheck.push({ token: route.request().headers()["x-pro-token"] || "" });
      if (adcheckMode === "limit") return reply(route, 429, { error: "You have used 3 free ad checks today. Upgrade to AdCheck Pro from AED 149 a month for 300 ad checks a month.", upgrade: true, code: "free_limit", tool: "check" });
      return reply(route, 200, { verdict: "PASS", score: 95, language: "English", summary: "Looks good.", checks: [], rewritten_ad: "ok", creative_fixes: [] });
    });
    const page = await ctx.newPage(); const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
    const events = async () => page.evaluate(() => (window.dataLayer || []).filter((a) => a[0] === "event").map((a) => a[1]));

    // Pricing page, signed out.
    await page.goto(base + "pricing.html");
    await page.waitForSelector("#founding:not(.hidden)");
    ok((await page.textContent("#foundingLeft")).includes("17 of 20"), `${vp.name}: founding seats left shown`);
    ok((await page.textContent('[data-price="pro"]')).includes("AED 75"), `${vp.name}: founding monthly price shown`);
    ok((await page.textContent('[data-was="pro"]')).includes("AED 149"), `${vp.name}: normal price shown next to founding price`);
    await page.click("label[for=intYear]");
    ok((await page.textContent('[data-price="pro"]')).includes("AED 745") && (await page.textContent('[data-price="pro"]')).includes("year"), `${vp.name}: yearly toggle`);
    ok((await page.textContent("[data-pro-nav]")) === "Sign in", `${vp.name}: nav says Sign in`);
    await page.screenshot({ path: path.join(OUT, `pricing-${vp.name}.png`), fullPage: true });

    // Buy while signed out: sign in first, then straight to Stripe.
    await page.click('[data-buy="pro"]');
    await page.waitForURL(/account\.html\?next=checkout&plan=pro&interval=year/);
    ok(await page.isVisible("#emailForm"), `${vp.name}: buy sends a signed out visitor to sign in`);
    await page.screenshot({ path: path.join(OUT, `signin-${vp.name}.png`), fullPage: true });
    await page.fill("#email", "not-an-email"); await page.click("#sendBtn");
    ok((await page.textContent("#emailError")).includes("valid email"), `${vp.name}: bad email refused in the page`);
    await page.fill("#email", "Owner@PalmCrest.ae"); await page.click("#sendBtn");
    await page.waitForSelector("#codeForm:not(.hidden)");
    ok(seen.auth.at(-1).b.email === "owner@palmcrest.ae", `${vp.name}: code requested for the lowercased email`);
    await page.fill("#code", "000000"); await page.click("#verifyBtn");
    await page.waitForSelector("#codeError.show");
    ok((await page.textContent("#codeError")).includes("not right"), `${vp.name}: wrong code message`);
    await page.fill("#code", "123456"); await page.click("#verifyBtn");
    await page.waitForURL(/checkout\.stripe\.test/);
    const co = seen.billing.find((x) => x.b.action === "checkout");
    ok(co && co.b.plan === "pro" && co.b.interval === "year" && co.token.startsWith("tok_"), `${vp.name}: checkout called with plan, interval and token`);

    // Back from Stripe as a brokerage owner.
    plan = "brokerage";
    await page.goto(base + "account.html?checkout=success&plan=brokerage");
    await page.waitForSelector("#dash:not(.hidden)");
    await page.waitForFunction(() => document.getElementById("notice").textContent.includes("Welcome"));
    ok((await page.textContent("#planName")).includes("Brokerage") && (await page.textContent("#planName")).includes("Founding"), `${vp.name}: plan and founding badge`);
    ok((await page.$$(".meter")).length === 3 && (await page.$$(".meter-bar i.hot")).length === 1, `${vp.name}: three usage meters, near limit one highlighted`);
    ok(await page.isVisible("#teamBlock") && (await page.textContent("#seatCount")).includes("3 of 5"), `${vp.name}: team seats shown`);
    ok(await page.isVisible("#portalBtn") && await page.isHidden("#upgradeBtn"), `${vp.name}: manage billing shown, upgrade hidden`);
    ok((await page.textContent("[data-pro-nav]")) === "Brokerage", `${vp.name}: nav shows the plan`);
    ok((await events()).includes("subscription_started"), `${vp.name}: GA4 subscription_started`);
    await page.fill("#inviteEmail", "new@palmcrest.ae"); await page.click("#inviteBtn");
    await page.waitForFunction(() => document.getElementById("inviteEmail").value === "");
    ok(seen.auth.some((x) => x.b.action === "invite" && x.b.email === "new@palmcrest.ae"), `${vp.name}: invite sent`);
    await page.screenshot({ path: path.join(OUT, `account-${vp.name}.png`), fullPage: true });
    await page.click("#portalBtn");
    await page.waitForURL(/checkout\.stripe\.test\/portal/);
    ok(true, `${vp.name}: manage billing opens the Stripe portal`);

    // Tool pages send the token; a lead form is skipped for signed in accounts.
    adcheckMode = "ok";
    await page.goto(base + "index.html");
    ok(await page.evaluate(() => !!localStorage.getItem("adcheck_lead_v1")), `${vp.name}: signed in account skips the PDF lead form`);
    await page.fill("#ad", "Stunning 2 bedroom apartment in Dubai Marina with full sea view, AED 2,450,000. DLD permit 7112345678.");
    await page.click("#runBtn");
    await page.waitForSelector("#results:not(.hidden)");
    ok(seen.adcheck.at(-1).token.startsWith("tok_"), `${vp.name}: ad check sends x-pro-token`);

    // Signed out visitor at the free limit: upgrade box.
    await page.evaluate(() => { localStorage.clear(); });
    plan = "free"; adcheckMode = "limit";
    await page.goto(base + "index.html");
    await page.fill("#ad", "Stunning 2 bedroom apartment in Dubai Marina with full sea view, AED 2,450,000.");
    await page.click("#runBtn");
    await page.waitForSelector(".gate.on .up-card");
    ok((await page.textContent(".up-card .gate-sub")).includes("3 free ad checks"), `${vp.name}: upgrade box shows the server message`);
    ok((await page.getAttribute(".up-card [data-up-go]", "href")) === "pricing.html", `${vp.name}: upgrade box links to pricing`);
    ok(seen.adcheck.at(-1).token === "", `${vp.name}: no token sent when signed out`);
    ok((await page.textContent("#error")).includes("3 free ad checks"), `${vp.name}: page error box still explains`);
    ok((await events()).includes("upgrade_prompt_shown"), `${vp.name}: GA4 upgrade_prompt_shown`);
    await page.screenshot({ path: path.join(OUT, `upgrade-${vp.name}.png`) });
    await page.keyboard.press("Escape");
    ok(!(await page.isVisible(".gate.on")), `${vp.name}: Escape closes the upgrade box`);

    // AdCheck Pro is hidden until the licence: no Pricing, Sign in or Pro offers on the public pages.
    for (const p of ["index.html", "write.html", "audit.html", "ai-visibility.html", "benchmark.html", "privacy.html"]) {
      await page.goto(base + p);
      ok((await page.$$('a[href="pricing.html"], a[href^="account.html"], [data-pro-nav]')).length === 0, `${vp.name}: ${p} has no Pricing or Sign in link`);
      ok(!/AED 149|See plans/.test(await page.textContent("body")), `${vp.name}: ${p} shows no Pro prices`);
    }
    for (const p of ["pricing.html", "account.html"]) {
      await page.goto(base + p);
      ok((await page.getAttribute('meta[name="robots"]', "content")) === "noindex, nofollow", `${vp.name}: ${p} is noindex`);
    }
    ok(errs.length === 0, `${vp.name}: no page errors ${errs.join(" | ")}`);
    await ctx.close();
  }
  await browser.close(); srv.close();
  console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
  process.exit(fails ? 1 : 0);
})();
