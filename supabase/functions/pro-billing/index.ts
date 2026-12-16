import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// AdCheck Pro billing. POST { action, ... }.
//   prices   public price list for pricing.html (with the founding offer while it is open)
//   checkout signed in: starts Stripe Checkout for { plan: "pro" | "brokerage", interval: "month" | "year", extra_seats }
//   portal   signed in owner: opens the Stripe customer portal (cancel, change card, invoices)
//   grant    admin only (x-admin-token = PRO_ADMIN_TOKEN): turns a plan on by hand, for payments taken
//            outside Stripe (Ziina link, bank transfer) or a comp account. { email, plan, days, seats, note }
//   revoke   admin only: back to free. { email }
// Secrets: STRIPE_SECRET_KEY, STRIPE_PRICE_PRO_MONTH, STRIPE_PRICE_PRO_YEAR, STRIPE_PRICE_BROKERAGE_MONTH,
// STRIPE_PRICE_BROKERAGE_YEAR (optional), STRIPE_PRICE_SEAT_MONTH, STRIPE_PRICE_SEAT_YEAR (optional),
// STRIPE_FOUNDING_COUPON (optional, 50% forever), STRIPE_AUTOMATIC_TAX=1 (optional, once VAT is set up in Stripe),
// PRO_ADMIN_TOKEN, PRO_SITE_URL (optional). Deploy with JWT verification off.
import { CORS, FOUNDING, PLANS, type Account, type Interval, type PlanId, isPaidActive, normEmail, priceList } from "../_shared/plans.ts";
import { enc, proContext, sb, sbCount, sbJson } from "../_shared/pro.ts";
import { priceFor, priceMapFromEnv, stripe } from "../_shared/stripe.ts";

const SITE = Deno.env.get("PRO_SITE_URL") || "https://adcheck.gyaaniomedia.com";

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const str = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001f<>]+/g, " ").trim().slice(0, max);

async function foundingLeft(): Promise<number> {
  return Math.max(0, FOUNDING.seats - await sbCount("pro_accounts", "founding=is.true"));
}

function isAdmin(req: Request): boolean {
  const want = Deno.env.get("PRO_ADMIN_TOKEN") || "";
  const got = req.headers.get("x-admin-token") || "";
  if (want.length < 24 || got.length !== want.length) return false;
  let d = 0;
  for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return d === 0;
}

async function logBilling(type: string, accountId: string | null, summary: Record<string, unknown>) {
  await sb("pro_billing_events", {
    method: "POST", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ id: `manual-${crypto.randomUUID()}`, provider: "manual", type, account_id: accountId, summary }),
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { ...CORS, "Access-Control-Allow-Headers": CORS["Access-Control-Allow-Headers"] + ", x-admin-token" } });
  if (req.method !== "POST") return new Response("POST only", { status: 405, headers: CORS });

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: "Bad JSON" }, 400); }
  const action = str(b.action, 30);

  try {
    if (action === "prices") {
      const left = await foundingLeft();
      const key = Deno.env.get("STRIPE_SECRET_KEY") || "";
      return json({ ...priceList(Deno.env.get("STRIPE_FOUNDING_COUPON") ? left : 0), checkout_live: key.startsWith("sk_live_"), checkout_on: !!key });
    }

    /* ---------- admin: manual grants ---------- */
    if (action === "grant" || action === "revoke") {
      if (!isAdmin(req)) return json({ error: "Not allowed" }, 403);
      const email = normEmail(b.email);
      if (!email) return json({ error: "email required" }, 400);
      const found = await sbJson<Account[]>(`pro_accounts?select=*&email=eq.${enc(email)}&limit=1`);
      let acct = found?.[0];
      if (action === "revoke") {
        if (!acct) return json({ error: "no such account" }, 404);
        await sb(`pro_accounts?id=eq.${acct.id}`, { method: "PATCH", body: JSON.stringify({ plan: "free", plan_status: "canceled", plan_expires_at: new Date().toISOString(), updated_at: new Date().toISOString() }) });
        await logBilling("revoke", acct.id, { email, by: "admin" });
        return json({ ok: true, email, plan: "free" });
      }
      const plan = str(b.plan, 20) as PlanId;
      if (!(plan in PLANS)) return json({ error: "plan must be pro, brokerage or developer" }, 400);
      const days = Math.min(800, Math.max(1, Math.round(Number(b.days) || 30)));
      const seats = Math.max(PLANS[plan as Exclude<PlanId, "free">].seats, Math.round(Number(b.seats) || 0));
      if (!acct) {
        acct = (await sbJson<Account[]>("pro_accounts", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ email, name: str(b.name, 120) || null, company: str(b.company, 160) || null }) }))[0];
      }
      if (acct.stripe_customer_id && isPaidActive(acct) && (acct as Account & { provider?: string }).provider === "stripe") {
        return json({ error: "This account already pays through Stripe. Change it in the Stripe dashboard instead." }, 409);
      }
      const now = Date.now();
      // Extend from the current end date when a manual plan is still running, so renewals stack.
      const currentEnd = acct.plan_expires_at && isPaidActive(acct) ? Date.parse(acct.plan_expires_at) : now;
      const start = isPaidActive(acct) && acct.plan_period_start ? acct.plan_period_start : new Date(now).toISOString();
      const fields = {
        plan, plan_status: "active", plan_interval: null, provider: "manual", plan_period_start: start,
        plan_expires_at: new Date(Math.max(currentEnd, now) + days * 86_400_000).toISOString(), seats, team_id: null,
        founding: b.founding === true ? true : acct.founding, note: str(b.note, 300) || null, updated_at: new Date().toISOString(),
      };
      await sb(`pro_accounts?id=eq.${acct.id}`, { method: "PATCH", body: JSON.stringify(fields) });
      await logBilling("grant", acct.id, { email, plan, days, seats, note: fields.note });
      return json({ ok: true, email, ...fields });
    }

    /* ---------- signed in ---------- */
    const ctx = await proContext(req);
    if (!ctx) return json({ error: "Please sign in first.", signed_out: true }, 401);
    const key = Deno.env.get("STRIPE_SECRET_KEY");
    if (!key) return json({ error: "Online payment is being set up. Message us on WhatsApp and we will switch Pro on for you today." }, 503);

    if (action === "checkout") {
      if (ctx.account.team_id) return json({ error: `You are on ${ctx.billing.email}'s team plan. Ask them to manage billing.` }, 400);
      if (ctx.plan !== "free" && (ctx.billing as Account & { provider?: string }).provider === "stripe") {
        return json({ error: "You already have a plan. Use Manage billing to change it.", portal: true }, 409);
      }
      const plan = str(b.plan, 20) as PlanId;
      const interval = (str(b.interval, 10) === "year" ? "year" : "month") as Interval;
      if (plan !== "pro" && plan !== "brokerage") return json({ error: "Choose Agent Pro or Brokerage. Developer plans are set up on a call." }, 400);
      const prices = priceMapFromEnv((k) => Deno.env.get(k));
      const price = priceFor(prices, plan, interval);
      if (!price) return json({ error: interval === "year" ? "Yearly billing is not available for this plan yet. Choose monthly." : "This plan is not available yet." }, 400);
      const extraSeats = plan === "brokerage" ? Math.min(45, Math.max(0, Math.round(Number(b.extra_seats) || 0))) : 0;
      const seatPrice = extraSeats ? priceFor(prices, "seat", interval) : null;
      if (extraSeats && !seatPrice) return json({ error: "Extra seats are not available on this billing period yet." }, 400);

      let customer = ctx.account.stripe_customer_id || "";
      if (!customer) {
        const c = await stripe("customers", key, {
          email: ctx.account.email,
          name: ctx.account.company || ctx.account.name || undefined,
          metadata: { account_id: ctx.account.id, source: "adcheck" },
        });
        customer = String(c.id);
        await sb(`pro_accounts?id=eq.${ctx.account.id}`, { method: "PATCH", body: JSON.stringify({ stripe_customer_id: customer }) });
      }
      const coupon = Deno.env.get("STRIPE_FOUNDING_COUPON");
      const founding = !!coupon && (await foundingLeft()) > 0;
      const line_items: Array<Record<string, unknown>> = [{ price, quantity: 1 }];
      if (seatPrice) line_items.push({ price: seatPrice, quantity: extraSeats });
      const session = await stripe("checkout/sessions", key, {
        mode: "subscription",
        customer,
        client_reference_id: ctx.account.id,
        line_items,
        ...(founding ? { discounts: [{ coupon }] } : { allow_promotion_codes: "true" }),
        subscription_data: { metadata: { account_id: ctx.account.id, plan, founding: founding ? "1" : "0" } },
        metadata: { account_id: ctx.account.id, plan },
        billing_address_collection: "required",
        customer_update: { address: "auto", name: "auto" },
        tax_id_collection: { enabled: "true" },
        ...(Deno.env.get("STRIPE_AUTOMATIC_TAX") === "1" ? { automatic_tax: { enabled: "true" } } : {}),
        success_url: `${SITE}/account.html?checkout=success&plan=${plan}`,
        cancel_url: `${SITE}/pricing.html?checkout=cancelled`,
      });
      return json({ url: session.url, founding });
    }

    if (action === "portal") {
      if (ctx.account.team_id) return json({ error: "Only the account owner can manage billing." }, 403);
      if (!ctx.account.stripe_customer_id) return json({ error: "There is no card billing on this account yet." }, 400);
      const p = await stripe("billing_portal/sessions", key, { customer: ctx.account.stripe_customer_id, return_url: `${SITE}/account.html` });
      return json({ url: p.url });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error("pro-billing", action, e);
    return json({ error: "We could not open the payment page. Please try again in a moment." }, 502);
  }
});
