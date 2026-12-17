// AdCheck Pro: sign in sessions, plan lookup and usage metering for the tool functions
// (adcheck-v2, listing-writer, aivis). Tables live in supabase/migrations/20261217_adcheck_pro.sql
// and are only reachable with the service role key, never from the browser.
import {
  type Account, type PlanId, type Tool, PRO_TOKEN_HEADER, allowanceFor, cycleStart, cycleEnd, isPaidActive,
  planLimitMessage, sha256Hex,
} from "./plans.ts";

const SB_URL = Deno.env.get("SUPABASE_URL") || "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

export function sb(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
}

export async function sbJson<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await sb(path, init);
  if (!r.ok) throw new Error(`db_${r.status}: ${(await r.text()).slice(0, 200)}`);
  const t = await r.text();
  return (t ? JSON.parse(t) : null) as T;
}

export async function sbCount(table: string, filter: string): Promise<number> {
  const r = await sb(`${table}?select=id&${filter}`, { method: "HEAD", headers: { Prefer: "count=exact", Range: "0-0" } });
  const n = Number((r.headers.get("content-range") || "").split("/")[1]);
  return Number.isFinite(n) ? n : 0;
}

export const enc = encodeURIComponent;

/** Who is calling: the signed in account and the account whose plan and allowance they use. */
export type ProContext = {
  account: Account;    // the person signed in
  billing: Account;    // the plan owner (the brokerage owner for team members, else the same account)
  plan: PlanId;        // effective plan right now ("free" when nothing paid is active)
  cycleStart: number;
  cycleEnd: number;
};

/** Reads the x-pro-token header and returns the caller's account and plan, or null when not signed in. */
export async function proContext(req: Request): Promise<ProContext | null> {
  const token = (req.headers.get(PRO_TOKEN_HEADER) || "").trim();
  if (!token || token.length < 20 || token.length > 200 || !SB_URL || !SB_KEY) return null;
  try {
    const hash = await sha256Hex(token);
    const rows = await sbJson<Array<{ account_id: string; expires_at: string }>>(
      `pro_sessions?select=account_id,expires_at&token_hash=eq.${hash}&expires_at=gt.${enc(new Date().toISOString())}&limit=1`,
    );
    if (!rows?.length) return null;
    const accts = await sbJson<Account[]>(`pro_accounts?select=*&id=eq.${rows[0].account_id}&limit=1`);
    const account = accts?.[0];
    if (!account) return null;
    let billing = account;
    if (account.team_id) {
      const owners = await sbJson<Account[]>(`pro_accounts?select=*&id=eq.${account.team_id}&limit=1`);
      if (owners?.[0]) billing = owners[0];
    }
    const plan: PlanId = isPaidActive(billing) ? billing.plan : "free";
    return { account, billing, plan, cycleStart: cycleStart(billing.plan_period_start), cycleEnd: cycleEnd(billing.plan_period_start) };
  } catch {
    return null; // a sign in problem must never break the free tools
  }
}

export async function usedThisCycle(ctx: ProContext, tool: Tool): Promise<number> {
  return await sbCount("pro_usage", `account_id=eq.${ctx.billing.id}&tool=eq.${tool}&created_at=gte.${enc(new Date(ctx.cycleStart).toISOString())}`);
}

/**
 * For a paid caller: checks the team's monthly allowance for a tool.
 * Returns an error body for a 429 when it is used up, or null when the call may go ahead.
 */
export async function proAllowanceError(ctx: ProContext, tool: Tool, units = 1): Promise<Record<string, unknown> | null> {
  if (ctx.plan === "free") return null;
  const used = await usedThisCycle(ctx, tool);
  const limit = allowanceFor(ctx.plan, tool);
  if (used + units <= limit) return null;
  return { error: planLimitMessage(ctx.plan, tool, ctx.cycleEnd), upgrade: true, code: "plan_limit", plan: ctx.plan, tool, used, limit };
}

/** Records usage for a paid caller after a successful run. Never throws. */
export async function recordUsage(ctx: ProContext | null, tool: Tool, units = 1): Promise<void> {
  if (!ctx || ctx.plan === "free") return;
  try {
    const rows = Array.from({ length: Math.max(1, units) }, () => ({ account_id: ctx.billing.id, member_id: ctx.account.id, tool }));
    await sb("pro_usage", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(rows) });
  } catch { /* metering must never break a result the visitor already waited for */ }
}

/**
 * The free limits (FREE in plans.ts) only apply when the secret PRO_PAYWALL is "1".
 * Off by default: until the trade licence and Stripe are live, every tool stays free with only the
 * original per visitor abuse limits. Paid accounts are still metered when they exist.
 */
export function paywallOn(): boolean {
  return Deno.env.get("PRO_PAYWALL") === "1";
}

/** Body for a 429 when a free visitor reaches a free limit. The page shows the upgrade box when upgrade is true. */
export function freeLimitBody(message: string, tool: Tool, signedIn: boolean) {
  return { error: message, upgrade: true, code: "free_limit", plan: "free", tool, signed_in: signedIn };
}
