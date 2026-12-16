// Run: node tests/aivis.mock.test.js
// Front end check for the AI Visibility Check with both functions mocked (no API spend):
// form, progress, score, question matrix, competitors, locked report, unlock form, lead payload,
// returning visitor auto unlock, error path, desktop and phone. Screenshots go to OUT.
const { chromium } = require("playwright");
const http = require("http"), fs = require("fs"), path = require("path");
const ROOT = path.resolve(__dirname, "..");
const OUT = process.env.OUT || "/tmp/aivisshots";
fs.mkdirSync(OUT, { recursive: true });

const Q = [
  ["discovery", "Who are the most reputable real estate developers in Dubai right now for Business Bay?"],
  ["discovery", "Which developers should an international investor trust for off-plan property in Business Bay, Dubai?"],
  ["brand", "What do you know about Omniyat, the real estate developer in Dubai? Are they reliable?"],
  ["brand", "How does Omniyat compare with other Dubai developers on delivery record and quality?"],
];
function mock(body, engines) {
  const results = [];
  engines.forEach((e, ei) => Q.forEach(([t, q], qi) => {
    const m = !(t === "discovery" && (qi === 0 || ei === 1));
    results.push({ engine: e[0], label: e[1], question: q.replace("Omniyat", body.brand), qtype: t, mentioned: m, recommended: m && qi !== 3, rank: m && t === "discovery" ? 4 : null,
      sentiment: m ? "positive" : "none", cited_own_site: m && qi === 2, issues: qi === 3 ? ["Says the latest handover date is 2024, which is out of date."] : [],
      competitors: ["Emaar Properties", "Sobha Realty", "Damac"], answer: "Top developers include Emaar Properties, Sobha Realty and Damac. " + (m ? body.brand + " is known for ultra luxury." : ""),
      sources: [{ url: "https://www.bayut.com/x", title: "Bayut" }, { url: "https://gulfnews.com/y", title: "Gulf News" }], score: m ? 70 : 0 });
  }));
  return { brand: body.brand, kind: body.kind, focus: body.focus, website: "omniyat.com", score: 41, band: "Weak",
    engines: engines.map((e) => ({ id: e[0], label: e[1], answered: true })),
    stats: { answers: results.length, mentioned: results.filter((r) => r.mentioned).length, discovery_mentioned: 1, discovery_total: 2 * engines.length, recommended: 3, cited_own_site: 1 },
    described_as: "An ultra luxury Dubai developer known for design led towers.", summary: "AI knows the brand when asked by name but rarely names it in discovery questions.",
    competitors: [{ name: "Emaar Properties", mentions: 8 }, { name: "Sobha Realty", mentions: 6 }, { name: "Damac", mentions: 4 }],
    top_sources: [{ domain: "bayut.com", n: 6 }, { domain: "gulfnews.com", n: 4 }],
    fixes: [1, 2, 3, 4, 5].map((i) => ({ title: "Fix number " + i, why: "Why " + i + ".", how: "How " + i + "." })),
    results, checked_at: new Date().toISOString() };
}
function serve() {
  return new Promise((res) => {
    const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".jpg": "image/jpeg", ".woff2": "font/woff2", ".ico": "image/x-icon" };
    const srv = http.createServer((req, r) => {
      const p = path.join(ROOT, decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, ""));
      if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { r.writeHead(404); return r.end(); }
      r.writeHead(200, { "Content-Type": types[path.extname(p)] || "application/octet-stream" }); fs.createReadStream(p).pipe(r);
    }).listen(0, () => res(srv));
  });
}
const assert = (c, m) => { if (!c) throw new Error("FAIL: " + m); console.log("ok  " + m); };

(async () => {
  const srv = await serve();
  const url = `http://localhost:${srv.address().port}/ai-visibility.html`;
  const browser = await chromium.launch();
  for (const [name, vp, engines] of [["desktop", { width: 1280, height: 900 }, [["chatgpt", "ChatGPT"], ["claude", "Claude"]]], ["phone", { width: 390, height: 844 }, [["claude", "Claude"]]]]) {
    const ctx = await browser.newContext({ viewport: vp });
    const page = await ctx.newPage();
    const leads = [];
    let fail = false;
    await page.route("**/functions/v1/aivis", async (route) => {
      const body = JSON.parse(route.request().postData());
      await new Promise((r) => setTimeout(r, 400));
      if (fail) return route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ error: "You have reached the free limit for today." }) });
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mock(body, engines)) });
    });
    await page.route("**/functions/v1/aivis-lead", (route) => { leads.push(JSON.parse(route.request().postData())); route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }); });
    await page.route("**/googletagmanager.com/**", (r) => r.fulfill({ status: 200, body: "" }));
    const errors = []; page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url);
    await page.screenshot({ path: `${OUT}/${name}-1-form.png`, fullPage: true });

    await page.click("#runBtn");
    assert(await page.isVisible("#error.show"), `${name}: empty name shows an error`);
    await page.fill("#brand", "Omniyat");
    await page.selectOption("#kind", "developer");
    await page.fill("#focus", "Business Bay");
    await page.fill("#website", "omniyat.com");
    await page.click("#runBtn");
    assert(await page.isVisible("#progress.on"), `${name}: progress shows while checking`);
    await page.waitForSelector("#results:not(.hidden)");
    assert((await page.textContent("#score")).startsWith("41"), `${name}: score rendered`);
    assert((await page.textContent("#band")) === "Weak", `${name}: band rendered`);
    const cells = await page.$$eval("#matrix tbody tr", (r) => r.length);
    assert(cells === 4, `${name}: 4 question rows`);
    const heads = await page.$$eval("#matrix thead th", (r) => r.length);
    assert(heads === engines.length + 1, `${name}: one column per engine`);
    assert((await page.textContent("#competitors")).includes("Emaar Properties"), `${name}: competitors shown free`);
    assert(await page.isVisible("#unlockForm") && !(await page.isVisible("#fullReport")), `${name}: full report locked`);
    await page.screenshot({ path: `${OUT}/${name}-2-results.png`, fullPage: true });

    await page.click("#unlockBtn");
    assert(await page.isVisible("#unlockError.show"), `${name}: unlock validates name`);
    await page.fill("#uName", "Test Person");
    await page.fill("#uEmail", "test@example.com");
    await page.click("#unlockBtn");
    await page.waitForSelector("#fullReport:not(.hidden)");
    assert(leads.length === 1 && leads[0].brand === "Omniyat" && leads[0].context.score === 41 && leads[0].context.competitors[0] === "Emaar Properties", `${name}: lead sent with score and competitors`);
    assert(leads[0].company === "Omniyat", `${name}: company prefilled from brand`);
    assert((await page.$$eval("#fixes li", (l) => l.length)) === 5, `${name}: 5 fixes shown after unlock`);
    assert((await page.$$eval("#answers .answer", (l) => l.length)) === 4 * engines.length, `${name}: every AI answer shown`);
    await page.screenshot({ path: `${OUT}/${name}-3-unlocked.png`, fullPage: true });
    const wa = await page.getAttribute("#waBtn", "href");
    assert(wa.includes("Omniyat") && wa.includes("41"), `${name}: WhatsApp message carries brand and score`);

    // Returning visitor: second check unlocks straight away and logs the lead quietly.
    await page.fill("#brand", "Omniyat");
    await page.click("#runBtn");
    await page.waitForFunction(() => !document.getElementById("runBtn").disabled);
    assert(await page.isVisible("#fullReport") && leads.length === 2, `${name}: returning visitor auto unlocks`);

    fail = true;
    await page.click("#runBtn");
    await page.waitForSelector("#error.show");
    assert((await page.textContent("#error")).includes("free limit"), `${name}: rate limit message shown`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert(!overflow, `${name}: no horizontal overflow`);
    assert(!errors.length, `${name}: no page errors ${errors.join(";")}`);
    await ctx.close();
  }
  await browser.close(); srv.close();
  console.log("all passed, screenshots in " + OUT);
})().catch((e) => { console.error(e); process.exit(1); });
