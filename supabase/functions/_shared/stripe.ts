// Stripe helpers for AdCheck Pro. Plain fetch, no SDK. Pure functions are unit tested in tests/pro.lib.test.ts.
import { PLANS, type PlanId, type Interval } from "./plans.ts";

export const STRIPE_API = "https://api.stripe.com/v1";

/** Map of Stripe price id -> what it buys, read from secrets so test and live prices can differ. */
export type PriceMap = Record<string, { plan: PlanId | "seat"; interval: Interval }>;

export function priceMapFromEnv(get: (k: string) => string | undefined): PriceMap {
  const m: PriceMap = {};
  const add = (key: string, plan: PlanId | "seat", interval: Interval) => { const v = get(key); if (v) m[v] = { plan, interval }; };
  add("STRIPE_PRICE_PRO_MONTH", "pro", "month");
  add("STRIPE_PRICE_PRO_YEAR", "pro", "year");
  add("STRIPE_PRICE_BROKERAGE_MONTH", "brokerage", "month");
  add("STRIPE_PRICE_BROKERAGE_YEAR", "brokerage", "year");
  add("STRIPE_PRICE_SEAT_MONTH", "seat", "month");
  add("STRIPE_PRICE_SEAT_YEAR", "seat", "year");
  return m;
}

export function priceFor(map: PriceMap, plan: PlanId | "seat", interval: Interval): string | null {
  for (const [id, v] of Object.entries(map)) if (v.plan === plan && v.interval === interval) return id;
  return null;
}

/** Stripe wants application/x-www-form-urlencoded with bracket keys for nested values. */
export function formEncode(obj: Record<string, unknown>, prefix = ""): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item !== null && typeof item === "object") parts.push(formEncode(item as Record<string, unknown>, `${key}[${i}]`));
        else parts.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`);
      });
    } else if (typeof v === "object") {
      parts.push(formEncode(v as Record<string, unknown>, key));
    } else {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return parts.filter(Boolean).join("&");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Verifies the Stripe-Signature header (t=...,v1=...) against the raw body.
 * Rejects events older than toleranceSec to stop replays.
 */
export async function verifyStripeSignature(payload: string, header: string | null, secret: string, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300): Promise<boolean> {
  if (!header || !secret) return false;
  let t = "";
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2).map((s) => s.trim());
    if (k === "t") t = v;
    if (k === "v1" && v) v1.push(v);
  }
  const ts = Number(t);
  if (!t || !Number.isFinite(ts) || !v1.length) return false;
  if (Math.abs(nowSec - ts) > toleranceSec) return false;
  const expected = hexToBytes(await hmacHex(secret, `${t}.${payload}`));
  return v1.some((s) => /^[0-9a-f]{64}$/i.test(s) && timingSafeEqual(hexToBytes(s.toLowerCase()), expected));
}

type StripeItem = { price?: { id?: string }; quantity?: number; current_period_start?: number; current_period_end?: number };
export type StripeSubscription = {
  id: string;
  status: string;
  customer: string;
  metadata?: Record<string, string>;
  items?: { data?: StripeItem[] };
  current_period_start?: number;
  current_period_end?: number;
  cancel_at_period_end?: boolean;
  discount?: unknown;
  discounts?: unknown[];
};

export type PlanUpdate = {
  plan: PlanId;
  plan_status: string;
  plan_interval: Interval | null;
  plan_period_start: string | null;
  plan_expires_at: string | null;
  seats: number;
  stripe_subscription_id: string;
  cancel_at_period_end: boolean;
  discounted: boolean;
};

const iso = (sec?: number) => (typeof sec === "number" && sec > 0 ? new Date(sec * 1000).toISOString() : null);

/**
 * Turns a Stripe subscription into the plan fields stored on pro_accounts.
 * Newer Stripe API versions keep the period on each item, older ones on the subscription: both are read.
 */
export function planFromSubscription(sub: StripeSubscription, prices: PriceMap, deleted = false): PlanUpdate {
  const items = sub.items?.data || [];
  let plan: PlanId = "free";
  let interval: Interval | null = null;
  let extraSeats = 0;
  let start = sub.current_period_start, end = sub.current_period_end;
  for (const it of items) {
    const p = prices[it.price?.id || ""];
    if (!p) continue;
    if (p.plan === "seat") { extraSeats += Math.max(0, it.quantity || 0); continue; }
    plan = p.plan; interval = p.interval;
    start = start ?? it.current_period_start;
    end = end ?? it.current_period_end;
  }
  const dead = deleted || ["canceled", "incomplete_expired", "unpaid"].includes(sub.status);
  const live = !dead && ["active", "trialing", "past_due"].includes(sub.status);
  const effective: PlanId = live ? plan : "free";
  const seats = effective === "free" ? 1 : PLANS[effective as Exclude<PlanId, "free">].seats + (effective === "brokerage" ? extraSeats : 0);
  return {
    plan: effective,
    plan_status: dead ? "canceled" : sub.status,
    plan_interval: interval,
    plan_period_start: iso(start),
    plan_expires_at: dead ? new Date().toISOString() : iso(end),
    seats,
    stripe_subscription_id: sub.id,
    cancel_at_period_end: !!sub.cancel_at_period_end,
    discounted: !!sub.discount || (Array.isArray(sub.discounts) && sub.discounts.length > 0),
  };
}

export async function stripe(path: string, key: string, body?: Record<string, unknown>, method?: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${Deno.env.get("STRIPE_API_URL") || STRIPE_API}/${path}`, {
    method: method || (body ? "POST" : "GET"),
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded", "Stripe-Version": "2025-03-31.basil" },
    body: body ? formEncode(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (j as { error?: { message?: string } }).error?.message || `stripe_${r.status}`;
    throw new Error(msg);
  }
  return j as Record<string, unknown>;
}
