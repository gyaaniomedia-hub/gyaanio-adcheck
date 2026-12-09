// Run: node tests/v2.mock.test.js
// Front end check for AdCheck v2 with the backend mocked (no API spend):
// image upload, v2 result rendering (sources, creative fixes, badges), lead gate before the PDF,
// and the audit page gate. Screenshots go to OUT (default /tmp/v2shots).
const { chromium } = require("playwright");
const http = require("http"), fs = require("fs"), path = require("path"), zlib = require("zlib");
const ROOT = path.resolve(__dirname, "..");
const OUT = process.env.OUT || "/tmp/v2shots";
fs.mkdirSync(OUT, { recursive: true });

const RULES = ["Trakheesi permit number","DLD Madmoun QR code","Brokerage identity and RERA ORN","Off plan disclosure","Accuracy of price, size and details","Prohibited claims","One permit per listing","Sold and transaction claims","AI and staged visuals","UAE advertiser permit for promoters"];
function mockResult(body) {
  const st = ["fail","pass","warn","fail","pass","fail","pass","pass","warn","pass"];
  return {
    verdict: "FAIL", score: 31, language: /[؀-ۿ]/.test(body.ad || "") ? "Arabic" : "English",
    summary: "The ad promises a guaranteed return and has no permit number, so it cannot run.",
    image_checked: !!body.image, image_findings: body.image ? "The image shows a sea view render with no AI or render label, and a QR code in the lower right corner." : "",
    checks: RULES.map((r, i) => ({ id: i + 1, rule: r, status: st[i], finding: "Finding for " + r + ".", fix: st[i] === "pass" ? "" : "Fix for " + r + ".", source: "Source " + (i + 1), source_url: "https://dubailand.gov.ae/" })),
    rewritten_ad: "Luxury 2 bedroom apartment in Dubai Marina. [TRAKHEESI PERMIT NO]",
    creative_fixes: body.image ? ["Add a visible label reading Virtually staged in the top left corner.", "Print the Trakheesi permit number under the QR code."] : [],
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
// A tiny valid PNG (64x64 orange) for the upload test.
function png() {
  const w = 64, h = 64, raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = 229; raw[o + 1] = 81; raw[o + 2] = 33; } }
  const crc = (b) => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } let x = 0xffffffff; for (const v of b) x = t[(x ^ v) & 0xff] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

(async () => {
  const srv = await serve(); const base = `http://127.0.0.1:${srv.address().port}/`;
  const imgPath = path.join(OUT, "test-ad.png"); fs.writeFileSync(imgPath, png());
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome" });
  const seen = { check: [], lead: [] };
  let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

  for (const vp of [{ name: "desktop", width: 1440, height: 1000 }, { name: "phone", width: 390, height: 844 }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, acceptDownloads: true });
    await ctx.route(/functions\/v1\/adcheck-v2/, async (route) => { const b = JSON.parse(route.request().postData() || "{}"); seen.check.push(b); await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(mockResult(b)) }); });
    await ctx.route(/functions\/v1\/adcheck-lead/, async (route) => { seen.lead.push(JSON.parse(route.request().postData() || "{}")); await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: '{"ok":true}' }); });
    const page = await ctx.newPage(); const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
    await page.goto(base + "index.html");
    await page.screenshot({ path: path.join(OUT, `index-${vp.name}-form.png`), fullPage: false });
    await page.setInputFiles("#imageInput", imgPath);
    await page.waitForSelector("#drop.has");
    await page.fill("#ad", "Luxury 2BR in Dubai Marina, guaranteed 10% ROI! Best price in the market. Call now 0501234567");
    await page.click("#runBtn");
    await page.waitForSelector("#results:not(.hidden)");
    const last = seen.check[seen.check.length - 1];
    ok(last && /^data:image\/jpeg;base64,/.test(last.image || ""), `${vp.name}: image sent as JPEG data URL`);
    ok(await page.locator("#rules li").count() === 10, `${vp.name}: 10 rules rendered`);
    ok(await page.locator("#rules .src a").count() === 10, `${vp.name}: each rule links its source`);
    ok(await page.locator("#creative li").count() === 2, `${vp.name}: creative fixes shown`);
    ok(/From your image/.test(await page.textContent("#imageNote")), `${vp.name}: image findings shown`);
    ok(/December 2026/.test(await page.textContent("#rulesNote")), `${vp.name}: rules version shown`);
    await page.screenshot({ path: path.join(OUT, `index-${vp.name}-results.png`), fullPage: true });

    // PDF needs the lead form first.
    await page.click("#pdfBtn");
    await page.waitForSelector(".gate.on");
    await page.screenshot({ path: path.join(OUT, `gate-${vp.name}.png`) });
    await page.click(".gate .gate-go");
    ok(await page.locator(".gate .error.show").count() === 1, `${vp.name}: gate validates empty name`);
    await page.fill("#gName", "DELETE ME test"); await page.fill("#gEmail", "test@example.com"); await page.fill("#gWa", "+971 50 000 0000");
    const dl = page.waitForEvent("download", { timeout: 30000 });
    await page.click(".gate .gate-go");
    const d = await dl; const pdf = path.join(OUT, `report-${vp.name}.pdf`); await d.saveAs(pdf);
    ok(fs.statSync(pdf).size > 20000, `${vp.name}: PDF downloaded after lead form (${fs.statSync(pdf).size} bytes)`);
    const lead = seen.lead[seen.lead.length - 1];
    ok(lead && lead.email === "test@example.com" && lead.context && lead.context.verdict === "FAIL", `${vp.name}: lead sent with report context`);
    // Second download goes straight through, no form.
    const before = seen.lead.length;
    const dl2 = page.waitForEvent("download", { timeout: 30000 });
    await page.click("#pdfBtn"); await dl2;
    ok(!(await page.locator(".gate.on").count()) && seen.lead.length === before + 1, `${vp.name}: repeat download skips the form`);

    // Image only check.
    await page.goto(base + "index.html");
    await page.setInputFiles("#imageInput", imgPath); await page.waitForSelector("#drop.has");
    await page.click("#runBtn"); await page.waitForSelector("#results:not(.hidden)");
    ok(seen.check[seen.check.length - 1].ad === "", `${vp.name}: image only check allowed`);
    ok(errs.length === 0, `${vp.name}: no page errors ${errs.join(" | ")}`);
    await ctx.close();
  }

  // Audit page: gate before PDF.
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  await ctx.route(/functions\/v1\/adcheck-v2/, async (route) => { const b = JSON.parse(route.request().postData() || "{}"); seen.check.push(b); await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(mockResult(b)) }); });
  await ctx.route(/functions\/v1\/adcheck-lead/, async (route) => { seen.lead.push(JSON.parse(route.request().postData() || "{}")); await route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}', headers: { "access-control-allow-origin": "*" } }); });
  const page = await ctx.newPage(); const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "audit.html");
  await page.fill("#adsInput", "Ad one guaranteed ROI in JVC call now 0501234567\n===\nAd two 2 bed Marina AED 2,100,000 permit 7123456789 ORN 12345");
  await page.waitForFunction(() => !document.getElementById("runBtn").disabled);
  await page.click("#runBtn");
  await page.waitForSelector("#reportSection.on", { timeout: 30000 });
  ok(seen.check.slice(-2).every((b) => b.kind === "audit"), "audit: requests marked kind audit");
  await page.screenshot({ path: path.join(OUT, "audit-report.png"), fullPage: true });
  await page.click("#printBtn"); await page.waitForSelector(".gate.on");
  ok(true, "audit: gate shown before PDF");
  await page.keyboard.press("Escape");
  ok(!(await page.locator(".gate.on").count()), "audit: gate closes on Escape, no PDF");
  await page.click("#printBtn"); await page.waitForSelector(".gate.on");
  await page.fill("#gName", "DELETE ME test"); await page.fill("#gEmail", "test@example.com");
  const dl = page.waitForEvent("download", { timeout: 30000 }); await page.click(".gate .gate-go"); const d = await dl;
  await d.saveAs(path.join(OUT, "audit.pdf"));
  ok(seen.lead[seen.lead.length - 1].page === "audit", "audit: lead tagged audit");
  ok(errs.length === 0, "audit: no page errors " + errs.join(" | "));
  await ctx.close(); await browser.close(); srv.close();
  console.log(fails ? `${fails} FAILED` : "ALL PASSED");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
