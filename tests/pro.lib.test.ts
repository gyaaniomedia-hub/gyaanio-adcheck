// Run: deno test tests/pro.lib.test.ts
// Unit tests for the AdCheck Pro pure helpers: plans, allowance cycles, Stripe signatures and subscription mapping.
import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import { FREE, PLANS, cycleStart, freeLimitMessage, isPaidActive, normEmail, planLimitMessage, priceList } from "../supabase/functions/_shared/plans.ts";
import { formEncode, hmacHex, planFromSubscription, priceFor, priceMapFromEnv, verifyStripeSignature } from "../supabase/functions/_shared/stripe.ts";

const DAY = 86_400_000;

Deno.test("plans: prices match the approved plan", () => {
  assertEquals(PLANS.pro.price, { month: 149, year: 1490 });
  assertEquals(PLANS.brokerage.price.month, 899);
  assertEquals(PLANS.brokerage.seats, 5);
  assertEquals(PLANS.brokerage.extraSeat, 99);
  assertEquals(PLANS.developer.selfServe, false);
  assertEquals(FREE.check.limit, 20);
});

Deno.test("founding prices are half price while seats are left", () => {
  const open = priceList(20);
  const pro = open.plans.find((p) => p.id === "pro")!;
  assertEquals(pro.founding_price, { month: 75, year: 745 });
  assertEquals(open.plans.find((p) => p.id === "developer")!.founding_price, null);
  const closed = priceList(0);
  assertEquals(closed.plans.find((p) => p.id === "pro")!.founding_price, null);
});

Deno.test("isPaidActive: free, active, expired, grace", () => {
  const now = Date.parse("2027-01-10T00:00:00Z");
  assertFalse(isPaidActive({ plan: "free", plan_status: "active", plan_expires_at: null }, now));
  assert(isPaidActive({ plan: "pro", plan_status: "active", plan_expires_at: "2027-02-01T00:00:00Z" }, now));
  assert(isPaidActive({ plan: "pro", plan_status: "past_due", plan_expires_at: "2027-01-08T00:00:00Z" }, now), "inside 3 day grace");
  assertFalse(isPaidActive({ plan: "pro", plan_status: "active", plan_expires_at: "2027-01-01T00:00:00Z" }, now));
  assertFalse(isPaidActive(null, now));
});

Deno.test("cycleStart: monthly cycles from the period start, also for yearly plans", () => {
  const start = "2027-01-01T00:00:00Z";
  const s = Date.parse(start);
  assertEquals(cycleStart(start, s + 5 * DAY), s);
  assertEquals(cycleStart(start, s + 31 * DAY), s + 30 * DAY);
  assertEquals(cycleStart(start, s + 200 * DAY), s + 180 * DAY);
  const now = Date.now();
  assertEquals(cycleStart(null, now), now - 30 * DAY);
});

Deno.test("messages name the limit and the upgrade", () => {
  const m = freeLimitMessage("check");
  assert(m.includes("20 free ad checks") && m.includes("AED 149") && m.includes("300 ad checks"));
  const p = planLimitMessage("pro", "listing", Date.parse("2027-02-01T00:00:00Z"));
  assert(p.includes("60 AI listings") && p.includes("1 February") && p.includes("Brokerage"));
  assertFalse(/[‒-―]/.test(m + p), "no long dashes in copy");
});

Deno.test("normEmail", () => {
  assertEquals(normEmail("  Shaz@Example.COM "), "shaz@example.com");
  assertEquals(normEmail("not an email"), "");
});

Deno.test("formEncode builds Stripe style nested keys", () => {
  const s = formEncode({ mode: "subscription", line_items: [{ price: "price_1", quantity: 1 }], metadata: { a: "x y" }, skip: undefined });
  assertEquals(decodeURIComponent(s), "mode=subscription&line_items[0][price]=price_1&line_items[0][quantity]=1&metadata[a]=x y");
});

Deno.test("verifyStripeSignature accepts a valid header and rejects tampering and old events", async () => {
  const secret = "whsec_test", body = '{"id":"evt_1"}', t = 1_800_000_000;
  const sig = await hmacHex(secret, `${t}.${body}`);
  assert(await verifyStripeSignature(body, `t=${t},v1=${sig}`, secret, t + 10));
  assert(await verifyStripeSignature(body, `t=${t},v0=abc,v1=${"0".repeat(64)},v1=${sig}`, secret, t));
  assertFalse(await verifyStripeSignature(body + " ", `t=${t},v1=${sig}`, secret, t));
  assertFalse(await verifyStripeSignature(body, `t=${t},v1=${sig}`, "whsec_other", t));
  assertFalse(await verifyStripeSignature(body, `t=${t},v1=${sig}`, secret, t + 3600), "replay window");
  assertFalse(await verifyStripeSignature(body, null, secret, t));
});

const env: Record<string, string> = {
  STRIPE_PRICE_PRO_MONTH: "price_pro_m", STRIPE_PRICE_PRO_YEAR: "price_pro_y",
  STRIPE_PRICE_BROKERAGE_MONTH: "price_br_m", STRIPE_PRICE_SEAT_MONTH: "price_seat_m",
};
const prices = priceMapFromEnv((k) => env[k]);

Deno.test("priceFor finds prices by plan and interval", () => {
  assertEquals(priceFor(prices, "pro", "year"), "price_pro_y");
  assertEquals(priceFor(prices, "brokerage", "year"), null);
});

Deno.test("planFromSubscription: brokerage with extra seats, period on items (new API)", () => {
  const u = planFromSubscription({
    id: "sub_1", status: "active", customer: "cus_1",
    items: { data: [
      { price: { id: "price_br_m" }, quantity: 1, current_period_start: 1_800_000_000, current_period_end: 1_802_592_000 },
      { price: { id: "price_seat_m" }, quantity: 3 },
    ] },
    discounts: ["di_1"],
  }, prices);
  assertEquals(u.plan, "brokerage");
  assertEquals(u.seats, 8);
  assertEquals(u.plan_interval, "month");
  assertEquals(u.plan_expires_at, new Date(1_802_592_000_000).toISOString());
  assert(u.discounted);
});

Deno.test("planFromSubscription: past_due keeps the plan, canceled and deleted drop to free", () => {
  const base = { id: "sub_2", customer: "cus_2", current_period_start: 1_800_000_000, current_period_end: 1_802_592_000, items: { data: [{ price: { id: "price_pro_y" } }] } };
  assertEquals(planFromSubscription({ ...base, status: "past_due" }, prices).plan, "pro");
  assertEquals(planFromSubscription({ ...base, status: "incomplete" }, prices).plan, "free");
  const c = planFromSubscription({ ...base, status: "canceled" }, prices);
  assertEquals([c.plan, c.plan_status, c.seats], ["free", "canceled", 1]);
  assertEquals(planFromSubscription({ ...base, status: "active" }, prices, true).plan, "free");
  assertEquals(planFromSubscription({ ...base, status: "active", items: { data: [{ price: { id: "price_unknown" } }] } }, prices).plan, "free");
});
