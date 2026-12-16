// Run: node tests/consent.mock.test.mjs
// Cookie consent on every page: the banner shows on a first visit, Google Analytics (gtag.js) is NOT
// requested before Accept, is requested after Accept, the choice persists, Decline keeps it off and
// removes _ga cookies, and every page links the privacy notice and cookie settings.
import { createRequire } from "node:module";
import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assert = (c, m) => { if (!c) throw new Error("FAIL: " + m); console.log("ok  " + m); };
const srv = await new Promise((res) => { const s = http.createServer((req, r) => {
  const p = path.join(ROOT, decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html");
  if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { "Content-Type": { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" }[path.extname(p)] || "application/octet-stream" }); fs.createReadStream(p).pipe(r);
}).listen(0, () => res(s)); });
const base = `http://localhost:${srv.address().port}/`;
const browser = await chromium.launch();
const PAGES = ["index.html", "write.html", "audit.html", "ai-visibility.html", "benchmark.html", "pricing.html", "account.html", "privacy.html", "404.html"];
for (const pg of PAGES) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const ga = [];
  await page.route("**/*googletagmanager.com/**", (r) => { ga.push(r.request().url()); r.fulfill({ status: 200, contentType: "text/javascript", body: "" }); });
  await page.route("**/functions/v1/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(base + pg);
  await page.waitForTimeout(300);
  assert(await page.isVisible(".consent-bar.on"), `${pg}: banner on first visit`);
  assert(ga.length === 0, `${pg}: no Google Analytics request before consent`);
  if (pg !== "404.html") {
    assert(await page.locator('a[href="privacy.html"], a[href="/privacy.html"]').count() > 0 || pg === "privacy.html", `${pg}: links the privacy notice`);
    assert(await page.locator("[data-cookie-settings]").count() > 0, `${pg}: cookie settings link`);
  }
  if (pg === "index.html") {
    await page.click('[data-c="denied"]');
    await page.reload(); await page.waitForTimeout(300);
    assert(!(await page.isVisible(".consent-bar.on")) && ga.length === 0, `${pg}: decline remembered, analytics stays off`);
    await page.click("[data-cookie-settings]");
    assert(await page.isVisible(".consent-bar.on"), `${pg}: cookie settings reopens the choice`);
    await page.click('[data-c="granted"]');
    await page.waitForTimeout(500);
    assert(ga.length === 1, `${pg}: accept loads Google Analytics`);
    await page.reload(); await page.waitForTimeout(300);
    assert(ga.length === 2 && !(await page.isVisible(".consent-bar.on")), `${pg}: accept remembered on the next page view`);
    await page.evaluate(() => { document.cookie = "_ga=GA1.1.1; path=/"; });
    await page.click("[data-cookie-settings]"); await page.click('[data-c="denied"]');
    assert(!(await page.evaluate(() => document.cookie)).includes("_ga"), `${pg}: decline removes _ga cookies`);
  }
  assert(!errors.length, `${pg}: no page errors ${errors.join(";")}`);
  await ctx.close();
}
await browser.close(); srv.close();
console.log("all passed");
