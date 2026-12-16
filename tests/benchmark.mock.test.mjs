// Run: node --experimental-strip-types tests/benchmark.mock.test.mjs
// Front end check for the Lead Cost Benchmark. The benchmark function is mocked with the REAL
// calculation code (supabase/functions/benchmark/lib.ts), so no database or network is touched.
// Covers: validation, global reference labelling, Dubai peer group, fixes, lead unlock with
// consent flag, progress chart over two months, remove row, desktop and phone. Screenshots go to OUT.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright"); // global install, like the other tests
import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { compare, peerGroup, validate, MIN_PEERS } from "../supabase/functions/benchmark/lib.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env.OUT || "/tmp/benchshots";
fs.mkdirSync(OUT, { recursive: true });
const assert = (c, m) => { if (!c) throw new Error("FAIL: " + m); console.log("ok  " + m); };

// 12 Dubai Google advertisers, off plan in Business Bay: enough for an area group. No Meta peers.
const PEERS = Array.from({ length: MIN_PEERS + 2 }, (_, i) => ({ platform: "google", segment: "offplan", area: "Business Bay", cpl: 250 + i * 25, who: "gyaanio:c" + i }));

function serve() {
  const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".jpg": "image/jpeg", ".woff2": "font/woff2", ".ico": "image/x-icon" };
  return new Promise((res) => {
    const srv = http.createServer((req, r) => {
      const p = path.join(ROOT, decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, ""));
      if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { r.writeHead(404); return r.end(); }
      r.writeHead(200, { "Content-Type": types[path.extname(p)] || "application/octet-stream" }); fs.createReadStream(p).pipe(r);
    }).listen(0, () => res(srv));
  });
}

const srv = await serve();
const url = `http://localhost:${srv.address().port}/benchmark.html`;
const browser = await chromium.launch();
for (const [name, vp] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
  const ctx = await browser.newContext({ viewport: vp });
  const page = await ctx.newPage();
  const leads = [], calls = [];
  await page.route("**/functions/v1/benchmark", (route) => {
    const body = JSON.parse(route.request().postData());
    calls.push(body);
    const inp = validate(body);
    if (typeof inp === "string") return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: inp }) });
    const peer = peerGroup(PEERS, { ...inp, who: "ip:test" }, inp.leads ? inp.spend / inp.leads : null);
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...compare(inp, peer), signed_in: false, checked_at: new Date().toISOString() }) });
  });
  await page.route("**/functions/v1/adcheck-lead", (route) => { leads.push(JSON.parse(route.request().postData())); route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }); });
  await page.route("**/googletagmanager.com/**", (r) => r.fulfill({ status: 200, body: "" }));
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(url);
  assert(!(await page.isChecked("#share")), `${name}: benchmark sharing is opt in (unticked)`);
  await page.screenshot({ path: `${OUT}/${name}-1-form.png`, fullPage: true });

  await page.click("#runBtn");
  assert(await page.isVisible("#error.show") && calls.length === 0, `${name}: empty spend stops before calling`);

  // Meta: no Dubai peers, global reference.
  const months = await page.$$eval("#month option", (o) => o.map((x) => x.value));
  await page.selectOption("#month", months[2]);
  await page.fill("#spend", "5000"); await page.fill("#leads", "20"); await page.fill("#qualified", "3");
  await page.click("#runBtn");
  await page.waitForSelector("#results:not(.hidden)");
  assert(calls[0].share === false && calls[0].platform === "meta" && calls[0].qualified === 3, `${name}: payload carries opt in flag and numbers`);
  assert((await page.textContent("#cpl")) === "AED 250", `${name}: cost per lead AED 250`);
  assert((await page.textContent("#band")) === "Expensive", `${name}: AED 250 vs AED 122 reference is Expensive`);
  const src = await page.textContent("#source");
  assert(/global reference/i.test(src) && /not yet have 10 Dubai advertisers/.test(src) && !/Dubai median/.test(await page.textContent("#headline")), `${name}: global reference clearly labelled, no Dubai claim`);
  assert((await page.textContent("#tally")).includes("15% qualified"), `${name}: qualified rate shown`);
  assert((await page.$$eval("#fixesOpen li", (l) => l.length)) === 2 && await page.isVisible("#unlockForm"), `${name}: 2 fixes free, rest locked`);
  await page.screenshot({ path: `${OUT}/${name}-2-reference.png`, fullPage: true });

  await page.fill("#uName", "Test Person"); await page.fill("#uEmail", "test@example.com");
  await page.click("#unlockBtn");
  await page.waitForSelector("#fullReport:not(.hidden)");
  assert(leads.length === 1 && leads[0].page === "benchmark" && leads[0].contact_ok === false && leads[0].context.cpl === 250, `${name}: lead sent with page, context and contact_ok false`);
  assert((await page.$$eval("#fixesRest li", (l) => l.length)) === 3, `${name}: 3 more fixes after unlock`);

  // Google, Business Bay, off plan, next month: Dubai group, and a progress chart with 2 platforms.
  await page.selectOption("#platform", "google"); await page.selectOption("#area", "Business Bay");
  await page.selectOption("#month", months[1]);
  await page.fill("#spend", "6000"); await page.fill("#leads", "24"); await page.fill("#qualified", "");
  await page.check("#share");
  await page.click("#runBtn");
  await page.waitForFunction(() => document.getElementById("cpl").textContent === "AED 250" && document.getElementById("benchKind").textContent === "Dubai peers");
  assert(calls[1].share === true && calls[1].qualified === null, `${name}: ticked share and empty qualified sent`);
  const head = await page.textContent("#headline");
  assert(/Dubai median/.test(head) && /less per lead/.test(head), `${name}: Dubai comparison headline (${head})`);
  assert((await page.textContent("#tally")).includes("of peers pay more"), `${name}: percentile shown for Dubai group`);
  assert(await page.isVisible("#fullReport") && leads.length === 2 && leads[1].contact_ok === false, `${name}: known lead auto unlocks, logged without contact consent`);
  assert(await page.isVisible(".range"), `${name}: middle half range drawn`);
  await page.screenshot({ path: `${OUT}/${name}-3-dubai.png`, fullPage: true });

  // Progress
  assert(await page.isVisible("#progress"), `${name}: progress section shown`);
  assert((await page.$$eval("#hist tbody tr", (r) => r.length)) === 2, `${name}: two months in history`);
  assert((await page.$$eval("#chartWrap circle[r='5']", (c) => c.length)) === 2, `${name}: one point per entry`);
  assert((await page.textContent("#legend")).includes("Google Ads") && (await page.textContent("#legend")).includes("Meta"), `${name}: legend names both platforms`);
  await page.hover("#chartWrap circle[data-i='0']", { force: true });
  assert(await page.isVisible("#tip"), `${name}: tooltip on hover`);
  await page.locator("#progress").screenshot({ path: `${OUT}/${name}-4-progress.png` });
  // Same platform and month again replaces, not duplicates.
  await page.fill("#leads", "30"); await page.click("#runBtn");
  await page.waitForFunction(() => document.getElementById("cpl").textContent === "AED 200");
  assert((await page.$$eval("#hist tbody tr", (r) => r.length)) === 2, `${name}: rerun of a month replaces it`);
  await page.click("#hist button >> nth=0");
  assert((await page.$$eval("#hist tbody tr", (r) => r.length)) === 1, `${name}: remove a row`);
  await page.reload();
  assert(await page.isVisible("#progress") && (await page.$$eval("#hist tbody tr", (r) => r.length)) === 1, `${name}: history survives reload`);

  // Zero leads
  await page.selectOption("#platform", "meta"); await page.fill("#spend", "2000"); await page.fill("#leads", "0");
  await page.click("#runBtn");
  await page.waitForFunction(() => document.getElementById("band").textContent === "No leads");
  assert((await page.textContent("#fixesOpen")).includes("tracking"), `${name}: zero leads puts tracking first`);

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  const wide = overflow ? await page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map((e) => e.tagName + "#" + e.id + "." + e.className)) : [];
  assert(!overflow, `${name}: no horizontal overflow ${wide.join(" ")}`);
  assert(!errors.length, `${name}: no page errors ${errors.join(";")}`);
  await ctx.close();
}
await browser.close(); srv.close();
console.log("all passed, screenshots in " + OUT);
