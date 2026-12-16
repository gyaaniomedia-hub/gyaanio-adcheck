import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Stripe webhook for AdCheck Pro. Keeps pro_accounts in step with Stripe subscriptions.
// Stripe endpoint URL: https://fktqdtxlbgixvozllnbq.supabase.co/functions/v1/stripe-webhook
// Events: checkout.session.completed, customer.subscription.created, customer.subscription.updated,
// customer.subscription.deleted, invoice.payment_failed.
// Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET (whsec_...), the STRIPE_PRICE_* ids, STRIPE_FOUNDING_COUPON (optional).
// Deploy with JWT verification off: Stripe cannot send a Supabase JWT. Every request is checked
// against the Stripe signature instead, and each event is processed once (pro_billing_events).
import { type Account } from "../_shared/plans.ts";
import { enc, sb, sbJson } from "../_shared/pro.ts";
import { type StripeSubscription, planFromSubscription, priceMapFromEnv, stripe, verifyStripeSignature } from "../_shared/stripe.ts";

const ok = (body: Record<string, unknown> = { received: true }) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const bad = (msg: string, status = 400) => new Response(JSON.stringify({ error: msg }), { status, headers: { "Content-Type": "application/json" } });

async function findAccount(accountId: string | undefined, customer: string | undefined): Promise<Account | null> {
  if (accountId && /^[0-9a-f-]{36}$/i.test(accountId)) {
    const r = await sbJson<Account[]>(`pro_accounts?select=*&id=eq.${accountId}&limit=1`);
    if (r?.[0]) return r[0];
  }
  if (customer) {
    const r = await sbJson<Account[]>(`pro_accounts?select=*&stripe_customer_id=eq.${enc(customer)}&limit=1`);
    if (r?.[0]) return r[0];
  }
  return null;
}

async function applySubscription(sub: StripeSubscription, deleted: boolean): Promise<{ account_id: string | null; plan?: string }> {
  const acct = await findAccount(sub.metadata?.account_id, sub.customer);
  if (!acct) return { account_id: null };
  // An older subscription ending must not wipe out a newer one on the same account.
  const current = (acct as Account & { stripe_subscription_id?: string }).stripe_subscription_id;
  if (current && current !== sub.id && deleted) return { account_id: acct.id, plan: acct.plan };
  const u = planFromSubscription(sub, priceMapFromEnv((k) => Deno.env.get(k)), deleted);
  const founding = acct.founding || (u.discounted && sub.metadata?.founding === "1");
  await sb(`pro_accounts?id=eq.${acct.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      plan: u.plan, plan_status: u.plan_status, plan_interval: u.plan_interval, plan_period_start: u.plan_period_start,
      plan_expires_at: u.plan_expires_at, seats: u.seats, provider: "stripe", stripe_subscription_id: u.stripe_subscription_id,
      stripe_customer_id: acct.stripe_customer_id || sub.customer, cancel_at_period_end: u.cancel_at_period_end,
      founding, team_id: null, updated_at: new Date().toISOString(),
    }),
  });
  return { account_id: acct.id, plan: u.plan };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return bad("POST only", 405);
  const secret = Deno.env.get("STRIPE_WEBHOOK_SECRET") || "";
  const key = Deno.env.get("STRIPE_SECRET_KEY") || "";
  if (!secret || !key) return bad("not configured", 503);

  const payload = await req.text();
  if (!(await verifyStripeSignature(payload, req.headers.get("stripe-signature"), secret))) return bad("bad signature");

  let event: { id: string; type: string; data: { object: Record<string, unknown> } };
  try { event = JSON.parse(payload); } catch { return bad("bad json"); }
  if (!event?.id || !event.type) return bad("bad event");

  // Claim the event first: a duplicate delivery hits the primary key and is skipped.
  const claim = await sb("pro_billing_events", {
    method: "POST", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ id: event.id, provider: "stripe", type: event.type }),
  });
  if (claim.status === 409) return ok({ received: true, duplicate: true });
  if (!claim.ok) return bad("could not record event", 500);

  const obj = event.data?.object || {};
  let result: { account_id: string | null; plan?: string } = { account_id: null };
  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const subId = String(obj.subscription || "");
        if (subId) {
          const sub = await stripe(`subscriptions/${enc(subId)}`, key) as unknown as StripeSubscription;
          sub.metadata = { ...(sub.metadata || {}), account_id: sub.metadata?.account_id || String(obj.client_reference_id || "") };
          result = await applySubscription(sub, false);
        }
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
        result = await applySubscription(obj as unknown as StripeSubscription, false);
        break;
      case "customer.subscription.deleted":
        result = await applySubscription(obj as unknown as StripeSubscription, true);
        break;
      case "invoice.payment_failed": {
        const acct = await findAccount(undefined, String(obj.customer || ""));
        result = { account_id: acct?.id || null };
        break;
      }
      default:
        break;
    }
  } catch (e) {
    // Release the claim so Stripe's retry can process the event again.
    await sb(`pro_billing_events?id=eq.${enc(event.id)}`, { method: "DELETE" });
    console.error("stripe-webhook", event.type, e);
    return bad("processing failed", 500);
  }

  await sb(`pro_billing_events?id=eq.${enc(event.id)}`, {
    method: "PATCH",
    body: JSON.stringify({ account_id: result.account_id, summary: { plan: result.plan || null, object: String(obj.id || "") } }),
  });
  return ok();
});
