// Run: deno test --allow-env --allow-net --allow-read tests/pro.flow.test.ts
// End to end test of AdCheck Pro with every outside service mocked in memory (no network, no spend):
// a small PostgREST stand in for the Supabase tables, Stripe, Resend and Anthropic.
// It runs the real edge function handlers: pro-auth, pro-billing, stripe-webhook and adcheck-v2.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { hmacHex } from "../supabase/functions/_shared/stripe.ts";

/* ---------- in memory PostgREST ---------- */
type Row = Record<string, unknown>;
const db: Record<string, Row[]> = { pro_accounts: [], pro_login_codes: [], pro_sessions: [], pro_usage: [], pro_billing_events: [], adcheck_events: [] };
const UNIQUE: Record<string, string[]> = { pro_accounts: ["email", "stripe_customer_id"], pro_billing_events: ["id"], pro_sessions: ["token_hash"] };
let seq = 1;

function matches(row: Row, key: string, expr: string): boolean {
  const v = row[key];
  const [op, ...rest] = expr.split(".");
  const val = rest.join(".");
  if (op === "eq") return String(v) === val;
  if (op === "gt") return v != null && String(v) > val;
  if (op === "gte") return v != null && String(v) >= val;
  if (op === "is") return val === "null" ? v == null : String(v) === val;
  if (op === "in") return val.replace(/^\(|\)$/g, "").split(",").includes(String(v));
  if (op === "not" && rest[0] === "is" && rest[1] === "null") return v != null;
  throw new Error("mock: unsupported filter " + key + "=" + expr);
}

function pgrest(url: URL, init: RequestInit): Response {
  const table = url.pathname.replace("/rest/v1/", "");
  const rows = db[table];
  if (!rows) return new Response("no table " + table, { status: 404 });
  const filters: Array<[string, string]> = [];
  let order = "", limit = Infinity;
  for (const [k, v] of url.searchParams) {
    if (k === "select") continue;
    if (k === "order") order = v; else if (k === "limit") limit = Number(v); else filters.push([k, v]);
  }
  const hit = () => rows.filter((r) => filters.every(([k, v]) => matches(r, k, v)));
  const method = init.method || "GET";
  const prefer = String((init.headers as Record<string, string>)?.Prefer || "");
  if (method === "HEAD") return new Response(null, { status: 200, headers: { "content-range": `0-0/${hit().length}` } });
  if (method === "GET") {
    let out = hit();
    if (order) { const [col, dir] = order.split("."); out = [...out].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (dir === "desc" ? -1 : 1)); }
    return Response.json(out.slice(0, limit));
  }
  const body = init.body ? JSON.parse(String(init.body)) : {};
  if (method === "POST") {
    const list: Row[] = Array.isArray(body) ? body : [body];
    const added: Row[] = [];
    for (const b of list) {
      const row: Row = { created_at: new Date().toISOString(), ...b };
      if (table === "pro_accounts") Object.assign(row, { id: crypto.randomUUID(), plan: "free", plan_status: "none", seats: 1, founding: false, team_id: null, cancel_at_period_end: false, stripe_customer_id: null, ...b });
      else if (!("id" in row) && table !== "pro_sessions") row.id = seq++;
      for (const u of UNIQUE[table] || []) if (row[u] != null && rows.some((r) => r[u] === row[u])) return new Response("duplicate", { status: 409 });
      rows.push(row); added.push(row);
    }
    return prefer.includes("return=representation") ? Response.json(added, { status: 201 }) : new Response(null, { status: 201 });
  }
  if (method === "PATCH") { for (const r of hit()) Object.assign(r, body); return new Response(null, { status: 204 }); }
  if (method === "DELETE") { const h = new Set(hit()); db[table] = rows.filter((r) => !h.has(r)); return new Response(null, { status: 204 }); }
  return new Response("bad method", { status: 405 });
}

/* ---------- Stripe, Resend and Anthropic mocks ---------- */
const emails: Array<{ to: string[]; subject: string; text: string }> = [];
const stripeCalls: Array<{ path: string; body: string }> = [];
const subscriptions: Record<string, Row> = {};

function stripeMock(url: URL, init: RequestInit): Response {
  const path = url.pathname.replace("/v1/", "");
  stripeCalls.push({ path, body: decodeURIComponent(String(init.body || "")) });
  if (path === "customers") return Response.json({ id: "cus_" + (seq++) });
  if (path === "checkout/sessions") return Response.json({ id: "cs_1", url: "https://checkout.stripe.test/cs_1" });
  if (path === "billing_portal/sessions") return Response.json({ url: "https://billing.stripe.test/p_1" });
  if (path.startsWith("subscriptions/")) return Response.json(subscriptions[path.split("/")[1]] || {});
  return Response.json({ error: { message: "unknown " + path } }, { status: 400 });
}

const AD_RESULT = { verdict: "FIX NEEDED", score: 70, language: "English", summary: "ok", image_findings: "", checks: Array.from({ length: 10 }, (_, i) => ({ id: i + 1, status: "pass", finding: "fine", fix: "" })), rewritten_ad: "x", creative_fixes: [] };

const realFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.host === "sb.test") return Promise.resolve(pgrest(url, init));
  if (url.host === "stripe.test") return Promise.resolve(stripeMock(url, init));
  if (url.host === "resend.test") { emails.push(JSON.parse(String(init.body))); return Promise.resolve(Response.json({ id: "em_1" })); }
  if (url.host === "api.anthropic.com") return Promise.resolve(Response.json({ content: [{ type: "text", text: JSON.stringify(AD_RESULT) }], stop_reason: "end_turn" }));
  return realFetch(input, init);
};

/* ---------- load the real handlers ---------- */
const ENV: Record<string, string> = {
  SUPABASE_URL: "http://sb.test", SUPABASE_SERVICE_ROLE_KEY: "service", ADCHECK_IP_SALT: "salt",
  RESEND_API_KEY: "re_test", RESEND_API_URL: "http://resend.test/emails",
  STRIPE_SECRET_KEY: "sk_test_1", STRIPE_API_URL: "http://stripe.test/v1", STRIPE_WEBHOOK_SECRET: "whsec_test",
  STRIPE_PRICE_PRO_MONTH: "price_pro_m", STRIPE_PRICE_PRO_YEAR: "price_pro_y", STRIPE_PRICE_BROKERAGE_MONTH: "price_br_m", STRIPE_PRICE_SEAT_MONTH: "price_seat_m",
  STRIPE_FOUNDING_COUPON: "FOUNDING50", PRO_PAYWALL: "1", PRO_ADMIN_TOKEN: "admin-token-0123456789abcdef", ANTHROPIC_API_KEY: "sk-ant-test",
};
for (const [k, v] of Object.entries(ENV)) Deno.env.set(k, v);

type Handler = (req: Request) => Promise<Response>;
async function load(path: string): Promise<Handler> {
  let h: Handler | null = null;
  Object.defineProperty(Deno, "serve", { value: (fn: Handler) => { h = fn; return {}; }, configurable: true, writable: true });
  await import(path);
  if (!h) throw new Error("no handler in " + path);
  return h;
}
const auth = await load("../supabase/functions/pro-auth/index.ts");
const billing = await load("../supabase/functions/pro-billing/index.ts");
const webhook = await load("../supabase/functions/stripe-webhook/index.ts");
const adcheck = await load("../supabase/functions/adcheck/index.ts");

async function call(h: Handler, body: unknown, headers: Record<string, string> = {}) {
  const r = await h(new Request("http://fn.test/", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": headers.ip || "1.1.1.1", ...headers }, body: JSON.stringify(body) }));
  return { status: r.status, body: await r.json().catch(() => ({})) as Row };
}
async function signIn(email: string, ip = "1.1.1.1"): Promise<string> {
  assertEquals((await call(auth, { action: "request_code", email }, { ip })).status, 200);
  const code = emails.filter((e) => e.to[0] === email).at(-1)!.subject.slice(0, 6);
  const r = await call(auth, { action: "verify_code", email, code, name: "Shaz" }, { ip });
  assertEquals(r.status, 200);
  return String(r.body.token);
}
async function stripeEvent(event: Row, secret = "whsec_test") {
  const body = JSON.stringify(event), t = Math.floor(Date.now() / 1000);
  const sig = await hmacHex(secret, `${t}.${body}`);
  const r = await webhook(new Request("http://fn.test/", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${sig}` }, body }));
  return { status: r.status, body: await r.json() as Row };
}
const AD = { ad: "Luxury 2BR in Dubai Marina with full sea view, AED 2,450,000, DLD permit 7112345678", kind: "single" };
const acct = (email: string) => db.pro_accounts.find((a) => a.email === email)!;

/* ---------- the flow ---------- */
let token = "";

Deno.test("sign in with an emailed code, wrong code refused", async () => {
  assertEquals((await call(auth, { action: "request_code", email: "bad" })).status, 400);
  assertEquals((await call(auth, { action: "request_code", email: "Agent@Test.ae" })).status, 200);
  const mail = emails.at(-1)!;
  assertEquals(mail.to, ["agent@test.ae"]);
  const code = mail.subject.slice(0, 6);
  assert(/^\d{6}$/.test(code) && mail.text.includes(code));
  assert(!JSON.stringify(db.pro_login_codes).includes(code), "code stored hashed");
  const wrong = code === "000000" ? "111111" : "000000";
  assertEquals((await call(auth, { action: "verify_code", email: "agent@test.ae", code: wrong })).status, 400);
  const ok = await call(auth, { action: "verify_code", email: "agent@test.ae", code, name: "Agent One" });
  assertEquals(ok.status, 200);
  token = String(ok.body.token);
  assert(token.length > 30);
  assertEquals((ok.body.me as Row).plan, "free");
  assertEquals((await call(auth, { action: "verify_code", email: "agent@test.ae", code })).status, 400, "code works once");
});

Deno.test("paywall off (default): no free cap, tools stay free", async () => {
  Deno.env.set("PRO_PAYWALL", "0");
  for (let i = 0; i < 25; i++) assertEquals((await call(adcheck, AD, { ip: "9.9.9.9" })).status, 200);
  Deno.env.set("PRO_PAYWALL", "1");
});

Deno.test("free visitors get 20 checks a day, then an upgrade prompt", async () => {
  for (let i = 0; i < 20; i++) assertEquals((await call(adcheck, AD, { ip: "2.2.2.2" })).status, 200);
  const blocked = await call(adcheck, AD, { ip: "2.2.2.2" });
  assertEquals(blocked.status, 429);
  assertEquals([blocked.body.upgrade, blocked.body.code], [true, "free_limit"]);
  assert(String(blocked.body.error).includes("AED 149"));
  assertEquals((await call(adcheck, AD, { ip: "3.3.3.3" })).status, 200, "other visitors unaffected");
});

Deno.test("prices show the founding offer", async () => {
  const p = await call(billing, { action: "prices" });
  assertEquals((p.body.founding as Row).left, 20);
  const pro = (p.body.plans as Row[]).find((x) => x.id === "pro")!;
  assertEquals((pro.founding_price as Row).month, 75);
  assertEquals(p.body.checkout_live, false);
});

Deno.test("checkout needs sign in and sends the founding coupon", async () => {
  assertEquals((await call(billing, { action: "checkout", plan: "pro", interval: "month" })).status, 401);
  assertEquals((await call(billing, { action: "checkout", plan: "developer" }, { "x-pro-token": token })).status, 400);
  const r = await call(billing, { action: "checkout", plan: "pro", interval: "month" }, { "x-pro-token": token });
  assertEquals(r.status, 200);
  assertEquals(r.body.url, "https://checkout.stripe.test/cs_1");
  const cs = stripeCalls.find((c) => c.path === "checkout/sessions")!.body;
  assert(cs.includes("mode=subscription") && cs.includes("line_items[0][price]=price_pro_m") && cs.includes("discounts[0][coupon]=FOUNDING50"));
  assert(cs.includes(`client_reference_id=${acct("agent@test.ae").id}`));
  assert(acct("agent@test.ae").stripe_customer_id, "customer saved");
});

Deno.test("webhook: bad signature refused, paid subscription turns Pro on once", async () => {
  const a = acct("agent@test.ae");
  subscriptions.sub_1 = {
    id: "sub_1", status: "active", customer: a.stripe_customer_id, metadata: { account_id: a.id, founding: "1" }, discounts: ["di_1"],
    items: { data: [{ price: { id: "price_pro_m" }, quantity: 1, current_period_start: Math.floor(Date.now() / 1000) - 60, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 }] },
  };
  const ev = { id: "evt_1", type: "checkout.session.completed", data: { object: { id: "cs_1", subscription: "sub_1", client_reference_id: a.id } } };
  assertEquals((await stripeEvent(ev, "whsec_wrong")).status, 400);
  assertEquals((await stripeEvent(ev)).status, 200);
  assertEquals([acct("agent@test.ae").plan, acct("agent@test.ae").founding, acct("agent@test.ae").provider], ["pro", true, "stripe"]);
  assertEquals((await stripeEvent(ev)).body.duplicate, true);
  const left = await call(billing, { action: "prices" });
  assertEquals((left.body.founding as Row).left, 19);
});

Deno.test("Pro account skips the free limit and is metered", async () => {
  const me = await call(auth, { action: "me" }, { "x-pro-token": token });
  assertEquals([me.body.plan, me.body.plan_name], ["pro", "Agent Pro"]);
  assertEquals((me.body.usage as Record<string, Row>).check, { used: 0, limit: 300 });
  assertEquals((await call(adcheck, AD, { ip: "2.2.2.2", "x-pro-token": token })).status, 200, "same IP that hit the free limit");
  assertEquals(db.pro_usage.filter((u) => u.account_id === acct("agent@test.ae").id).length, 1);
  for (let i = 0; i < 299; i++) db.pro_usage.push({ id: seq++, created_at: new Date().toISOString(), account_id: acct("agent@test.ae").id, tool: "check" });
  const over = await call(adcheck, AD, { "x-pro-token": token });
  assertEquals([over.status, over.body.code], [429, "plan_limit"]);
  assert(String(over.body.error).includes("300 ad checks"));
  assertEquals((await call(billing, { action: "portal" }, { "x-pro-token": token })).body.url, "https://billing.stripe.test/p_1");
  assertEquals((await call(billing, { action: "checkout", plan: "pro" }, { "x-pro-token": token })).status, 409, "no double subscription");
});

Deno.test("cancelled subscription drops back to free", async () => {
  const r = await stripeEvent({ id: "evt_2", type: "customer.subscription.deleted", data: { object: { ...subscriptions.sub_1, status: "canceled" } } });
  assertEquals(r.status, 200);
  assertEquals(acct("agent@test.ae").plan, "free");
  assertEquals((await call(auth, { action: "me" }, { "x-pro-token": token })).body.plan, "free");
});

Deno.test("manual grant (admin only), brokerage team seats and shared allowance", async () => {
  assertEquals((await call(billing, { action: "grant", email: "owner@test.ae", plan: "brokerage", days: 30 })).status, 403);
  const g = await call(billing, { action: "grant", email: "owner@test.ae", plan: "brokerage", days: 30, note: "Ziina payment" }, { "x-admin-token": ENV.PRO_ADMIN_TOKEN });
  assertEquals([g.status, g.body.plan, g.body.seats], [200, "brokerage", 5]);
  const owner = await signIn("owner@test.ae", "4.4.4.4");
  for (const m of ["m1@test.ae", "m2@test.ae", "m3@test.ae", "m4@test.ae"]) assertEquals((await call(auth, { action: "invite", email: m }, { "x-pro-token": owner })).status, 200);
  const full = await call(auth, { action: "invite", email: "m5@test.ae" }, { "x-pro-token": owner });
  assertEquals(full.status, 400);
  assert(String(full.body.error).includes("seats"));
  assert(emails.some((e) => e.to[0] === "m1@test.ae" && e.subject.includes("added you")));

  const member = await signIn("m1@test.ae", "5.5.5.5");
  const me = await call(auth, { action: "me" }, { "x-pro-token": member });
  assertEquals([me.body.plan, me.body.team_member, me.body.team_owner_email], ["brokerage", true, "owner@test.ae"]);
  assertEquals((await call(adcheck, AD, { ip: "5.5.5.5", "x-pro-token": member })).status, 200);
  const ownerId = acct("owner@test.ae").id;
  assertEquals(db.pro_usage.filter((u) => u.account_id === ownerId).length, 1, "member usage counts on the owner's allowance");
  assertEquals((await call(billing, { action: "checkout", plan: "pro" }, { "x-pro-token": member })).status, 400, "members cannot buy");

  const ownerMe = await call(auth, { action: "me" }, { "x-pro-token": owner });
  assertEquals((ownerMe.body.team as Row[]).length, 4);
  assertEquals((await call(auth, { action: "remove_member", email: "m1@test.ae" }, { "x-pro-token": owner })).status, 200);
  assertEquals((await call(auth, { action: "me" }, { "x-pro-token": member })).body.plan, "free");
});

Deno.test("sign out ends the session", async () => {
  assertEquals((await call(auth, { action: "logout" }, { "x-pro-token": token })).status, 200);
  assertEquals((await call(auth, { action: "me" }, { "x-pro-token": token })).status, 401);
});
