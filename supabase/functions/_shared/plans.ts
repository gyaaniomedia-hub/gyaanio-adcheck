// AdCheck Pro: plans, allowances and pure helpers shared by every edge function.
// No network or database access in this file, so it can be unit tested with `deno test`.
// Change prices and allowances here; the pricing page reads them through pro-billing { action: "prices" }.

export type Tool = "check" | "listing" | "aivis";
export type PlanId = "free" | "pro" | "brokerage" | "developer";
export type Interval = "month" | "year";

export const TOOLS: Tool[] = ["check", "listing", "aivis"];

export const TOOL_LABEL: Record<Tool, string> = {
  check: "ad checks",
  listing: "AI listings",
  aivis: "AI visibility checks",
};

// Anonymous and free accounts, counted per visitor (hashed IP).
// check: per day, single and bulk audit ads together. listing: per day (the email gate shows after 2).
// aivis: per 30 days.
// Launch period (Dec 2026 outreach): kept generous so prospects can try everything freely.
// Planned tighter values once outreach ends: check 3, listing 5, aivis 1.
export const FREE = {
  check: { limit: 20, windowMs: 86_400_000, window: "today" },
  listing: { limit: 10, windowMs: 86_400_000, window: "today" },
  aivis: { limit: 2, windowMs: 30 * 86_400_000, window: "this month" },
} as const;

export type Plan = {
  id: PlanId;
  name: string;
  seats: number;                    // seats included
  allowance: Record<Tool, number>;  // per monthly cycle, shared by the whole team
  price: { month: number; year: number | null }; // AED, before VAT
  extraSeat?: number;               // AED a month per extra seat
  selfServe: boolean;
};

export const PLANS: Record<Exclude<PlanId, "free">, Plan> = {
  pro: {
    id: "pro", name: "Agent Pro", seats: 1,
    allowance: { check: 300, listing: 60, aivis: 4 },
    price: { month: 149, year: 1490 }, selfServe: true,
  },
  brokerage: {
    id: "brokerage", name: "Brokerage", seats: 5,
    allowance: { check: 2000, listing: 400, aivis: 20 },
    price: { month: 899, year: 8990 }, extraSeat: 99, selfServe: true,
  },
  developer: {
    id: "developer", name: "Developer", seats: 10,
    allowance: { check: 5000, listing: 1000, aivis: 60 },
    price: { month: 2500, year: null }, selfServe: false,
  },
};

export const FOUNDING = { seats: 20, discountPercent: 50 };

// A paid plan still works for a few days after a failed renewal while Stripe retries the card.
export const GRACE_MS = 3 * 86_400_000;

export type Account = {
  id: string;
  email: string;
  name?: string | null;
  company?: string | null;
  plan: PlanId;
  plan_status?: string | null;      // active | trialing | past_due | canceled | none
  plan_period_start?: string | null;
  plan_expires_at?: string | null;
  seats?: number | null;
  team_id?: string | null;
  founding?: boolean | null;
  stripe_customer_id?: string | null;
};

/** True when the account's own paid plan is usable right now. */
export function isPaidActive(a: Pick<Account, "plan" | "plan_status" | "plan_expires_at"> | null | undefined, now = Date.now()): boolean {
  if (!a || a.plan === "free" || !(a.plan in PLANS)) return false;
  if (a.plan_status === "canceled" && !a.plan_expires_at) return false;
  if (!a.plan_expires_at) return a.plan_status === "active";
  const exp = Date.parse(a.plan_expires_at);
  if (!Number.isFinite(exp)) return false;
  return now < exp + GRACE_MS;
}

/**
 * Start of the current monthly allowance cycle. Monthly and yearly plans both reset every month,
 * counted from the day the plan started (30 day steps), so a yearly plan still gets a monthly allowance.
 */
export function cycleStart(periodStart: string | null | undefined, now = Date.now()): number {
  const month = 30 * 86_400_000;
  const start = periodStart ? Date.parse(periodStart) : NaN;
  if (!Number.isFinite(start) || start > now) return now - month;
  const steps = Math.floor((now - start) / month);
  return start + steps * month;
}

export function cycleEnd(periodStart: string | null | undefined, now = Date.now()): number {
  return cycleStart(periodStart, now) + 30 * 86_400_000;
}

export function allowanceFor(plan: PlanId, tool: Tool): number {
  if (plan === "free") return FREE[tool].limit;
  return PLANS[plan].allowance[tool];
}

/** Message shown when a free visitor reaches a free limit. */
export function freeLimitMessage(tool: Tool): string {
  const f = FREE[tool];
  const what = tool === "check" ? `${f.limit} free ad checks` : tool === "listing" ? `${f.limit} free listings` : (f.limit as number) === 1 ? "your free AI visibility check" : `${f.limit} free AI visibility checks`;
  const extra = tool === "check" ? " Bulk audits of more ads are part of AdCheck Pro." : "";
  return `You have used ${what} ${f.window}.${extra} Upgrade to AdCheck Pro from AED ${PLANS.pro.price.month} a month for ${PLANS.pro.allowance[tool]} ${TOOL_LABEL[tool]} a month.`;
}

/** Message shown when a paid team uses up its monthly allowance. */
export function planLimitMessage(plan: PlanId, tool: Tool, resetsAt: number): string {
  const p = plan === "free" ? null : PLANS[plan];
  const when = new Date(resetsAt).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
  const next = plan === "pro" ? " Move to the Brokerage plan for a bigger shared allowance." : " Message us on WhatsApp to raise it.";
  return `Your ${p ? p.name : "plan"} allowance of ${allowanceFor(plan, tool)} ${TOOL_LABEL[tool]} is used up for this month. It resets on ${when}.${next}`;
}

export const PRO_TOKEN_HEADER = "x-pro-token";

/** CORS headers for every AdCheck function. The Pro token travels in its own header. */
export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": `authorization, x-client-info, apikey, content-type, ${PRO_TOKEN_HEADER}`,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken(bytes = 32): string {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomCode(): string {
  const a = crypto.getRandomValues(new Uint32Array(1));
  return String(a[0] % 1_000_000).padStart(6, "0");
}

export function normEmail(v: unknown): string {
  const e = String(v ?? "").trim().toLowerCase().slice(0, 160);
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) ? e : "";
}

/** Public price list for the pricing page. */
export function priceList(foundingLeft: number) {
  const plans = Object.values(PLANS).map((p) => ({
    id: p.id, name: p.name, seats: p.seats, allowance: p.allowance, price: p.price,
    extra_seat: p.extraSeat ?? null, self_serve: p.selfServe,
    founding_price: foundingLeft > 0 && p.selfServe
      ? { month: Math.round(p.price.month * (100 - FOUNDING.discountPercent) / 100), year: p.price.year ? Math.round(p.price.year * (100 - FOUNDING.discountPercent) / 100) : null }
      : null,
  }));
  return { currency: "AED", vat_note: "Prices exclude 5% VAT where it applies.", free: FREE, plans, founding: { left: Math.max(0, foundingLeft), total: FOUNDING.seats, discount_percent: FOUNDING.discountPercent } };
}
