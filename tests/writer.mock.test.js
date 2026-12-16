// Run: node tests/writer.mock.test.js
// Front end check for the AI listing writer (write.html) with the backend mocked (no API spend):
// validation, sale and rent forms, English and Arabic output with counters, compliance checks,
// history, the lead gate after the free listings, the lead payload, and GA4 events.
// Set LIVE_FN=http://localhost:8000/ to send requests to a locally running listing-writer function instead.
// Screenshots go to OUT (default /tmp/writershots).
const { chromium } = require("playwright");
const http = require("http"), fs = require("fs"), path = require("path");
const ROOT = path.resolve(__dirname, "..");
const OUT = process.env.OUT || "/tmp/writershots";
fs.mkdirSync(OUT, { recursive: true });

function mockResult(b) {
  return {
    title_en: "Full Sea View 2 Bed at Marina Vista, Emaar",
    title_ar: "شقة بغرفتين بإطلالة بحرية كاملة في مارينا فيستا",
    description_en: "Wake up to the Gulf from this 2 bedroom residence at Marina Vista.\n\n• Full sea view\n• Private balcony\n\n".padEnd(980, "Refined living. ") + "\n\nPermit and compliance\nDLD Permit Number: " + b.permit,
    description_ar: "شقة بغرفتين بإطلالة بحرية.\n\nتفاصيل التصريح\nرقم تصريح الإعلان من دائرة الأراضي والأملاك: " + b.permit,
    instagram: "2 bed at Marina Vista\n\nDLD Permit " + b.permit,
    whatsapp_en: "*2 bed Marina Vista*\nReply YES\n\n_DLD Permit " + b.permit + "_",
    whatsapp_ar: "*شقة بغرفتين*\n\n_رقم التصريح " + b.permit + "_",
    keywords: ["2 bed Emaar Beachfront", "sea view apartment Dubai"],
    confirm: ["Check the view, it only appeared in your notes."],
    checks: [
      { id: "title_len", label: "Title length", status: "pass", detail: "42 characters (portal range 30 to 50)" },
      { id: "qr", label: "DLD QR code", status: "warn", detail: "Add the Madmoun QR code." },
      { id: "claims", label: "Prohibited claims", status: "pass", detail: "None." },
    ],
    rules_version: "December 2026",
  };
}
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

(async () => {
  const srv = await serve(); const base = `http://127.0.0.1:${srv.address().port}/`;
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome" });
  let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

  for (const vp of [{ name: "desktop", width: 1440, height: 1000 }, { name: "phone", width: 390, height: 844 }]) {
    const seen = { write: [], lead: [] };
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await ctx.route(/googletagmanager/, (r) => r.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await ctx.route(/functions\/v1\/listing-writer/, async (route) => {
      const b = JSON.parse(route.request().postData() || "{}"); seen.write.push(b);
      if (process.env.LIVE_FN) {
        const r = await fetch(process.env.LIVE_FN, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
        return route.fulfill({ status: r.status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: await r.text() });
      }
      await new Promise((r) => setTimeout(r, 300));
      await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(mockResult(b)) });
    });
    await ctx.route(/functions\/v1\/adcheck-lead/, async (route) => { seen.lead.push(JSON.parse(route.request().postData() || "{}")); await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: '{"ok":true}' }); });
    const page = await ctx.newPage(); const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
    const events = async () => page.evaluate(() => (window.dataLayer || []).filter((a) => a[0] === "event").map((a) => a[1]));

    await page.goto(base + "write.html");
    await page.screenshot({ path: path.join(OUT, `writer-${vp.name}-form.png`), fullPage: true });
    ok(await page.isHidden("#escrow"), `${vp.name}: off plan fields hidden for a ready sale`);

    await page.click("#goBtn");
    ok((await page.textContent("#error")).includes("DLD permit number"), `${vp.name}: empty form asks for the permit number`);
    ok(seen.write.length === 0, `${vp.name}: nothing sent while invalid`);

    await page.click("label[for=pRent]");
    ok(await page.isVisible("#cheques") && await page.isHidden("#marketRow"), `${vp.name}: rent shows cheques and hides market`);
    ok((await page.textContent("#priceLabel")).startsWith("Yearly rent"), `${vp.name}: rent relabels the price`);
    await page.click("label[for=pSale]");

    await page.click("#sampleBtn");
    ok(await page.isVisible("#escrow"), `${vp.name}: sample switches to off plan and shows escrow`);
    await page.click("#goBtn");
    await page.waitForSelector("#results:not(.hidden)");
    const b0 = seen.write[0] || {};
    ok(b0.permit === "7123456789" && b0.market === "offplan" && b0.purpose === "sale" && b0.tone === "luxury" && b0.portal === "both", `${vp.name}: request carries the form`);
    ok((await page.inputValue("#title_en")).length > 20, `${vp.name}: English title shown`);
    ok((await page.inputValue("#description_en")).includes("DLD Permit Number: 7123456789"), `${vp.name}: permit in English description`);
    ok(/characters/.test(await page.textContent('[data-count="title_en"]')), `${vp.name}: title counter shown`);
    ok((await page.$$("#checklist li")).length === 3 && (await page.$$("#checklist li.warn")).length === 1, `${vp.name}: compliance checks rendered`);
    ok(await page.isVisible("#confirmWrap"), `${vp.name}: confirm list shown`);
    await page.screenshot({ path: path.join(OUT, `writer-${vp.name}-result-en.png`), fullPage: true });

    await page.click('.tab[data-tab="ar"]');
    ok(await page.getAttribute("#description_ar", "dir") === "rtl" && (await page.inputValue("#description_ar")).includes("7123456789"), `${vp.name}: Arabic panel is right to left with the permit`);
    await page.screenshot({ path: path.join(OUT, `writer-${vp.name}-result-ar.png`), fullPage: false });
    await page.click('.tab[data-tab="en"]');

    ok(await page.isVisible("#historyWrap") && (await page.$$("#history li")).length === 1, `${vp.name}: history saved`);
    ok(JSON.parse(await page.evaluate(() => localStorage.getItem("lw_profile_v1"))).orn === "12345", `${vp.name}: brokerage profile remembered`);

    // Second listing: still free.
    await page.click("#againBtn");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("lw_count_v1")) === 2);
    ok(!(await page.isVisible(".gate.on")), `${vp.name}: no gate on the second listing`);

    // Third: the gate asks once, with listing copy.
    await page.click("#againBtn");
    await page.waitForSelector(".gate.on");
    ok((await page.textContent("#gateTitle")).includes("Keep writing listings"), `${vp.name}: gate uses listing writer copy`);
    await page.screenshot({ path: path.join(OUT, `writer-${vp.name}-gate.png`) });
    await page.click(".gate-x");
    ok((await page.textContent("#error")).includes("name and email"), `${vp.name}: closing the gate explains why`);
    ok(seen.write.length === 2, `${vp.name}: closing the gate does not write`);
    await page.click("#againBtn");
    await page.waitForSelector(".gate.on");
    await page.fill("#gName", "Test Agent"); await page.fill("#gEmail", "agent@example.com"); await page.fill("#gWa", "+971 50 000 0000");
    await page.click(".gate-go");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("lw_count_v1")) === 3);
    const lead = seen.lead[0] || {};
    ok(lead.page === "writer" && lead.context && lead.context.kind === "listing" && lead.context.listings === 2 && lead.email === "agent@example.com", `${vp.name}: lead sent with listing context`);
    ok(seen.write.length === 3, `${vp.name}: listing written after the gate`);
    await page.click("#againBtn");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("lw_count_v1")) === 4);
    ok(seen.lead.length === 1, `${vp.name}: known lead is not asked or sent again`);

    // Copy and events.
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.click('[data-copy="title_en"]');
    await page.waitForTimeout(100);
    const ev = await events();
    for (const e of ["listing_generate_start", "listing_written", "listing_regenerated", "listing_gate_shown", "listing_gate_closed", "generate_lead", "listing_copied"]) ok(ev.includes(e), `${vp.name}: GA4 event ${e}`);

    // Server error is shown, not swallowed.
    await ctx.unroute(/functions\/v1\/listing-writer/);
    await ctx.route(/functions\/v1\/listing-writer/, (r) => r.fulfill({ status: 429, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: '{"error":"You have reached the free limit for now."}' }));
    await page.click("#againBtn");
    await page.waitForSelector("#error.show");
    ok((await page.textContent("#error")).includes("free limit"), `${vp.name}: server error shown`);
    ok((await events()).includes("listing_error"), `${vp.name}: GA4 event listing_error`);

    ok(errs.length === 0, `${vp.name}: no page errors ${errs.join(" | ")}`);
    await ctx.close();
  }
  await browser.close(); srv.close();
  console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
  process.exit(fails ? 1 : 0);
})();
