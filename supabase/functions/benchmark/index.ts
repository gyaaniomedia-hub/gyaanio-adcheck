import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { compare, peerGroup, validate, type Entry, type Platform, type Segment } from "./lib.ts";
import { CORS } from "../_shared/plans.ts";
import { enc, proContext, sb, sbJson } from "../_shared/pro.ts";

// Gyaanio Lead Cost Benchmark.
// A visitor enters spend and leads for one Google or Meta campaign (or one month). We return their
// cost per lead against Dubai peers (or a labelled global reference until a Dubai group has enough
// advertisers), a plain "AED 1,000 buys X leads" comparison and up to 5 rule based fixes. No AI call.
//
// Actions (POST JSON):
//   { action: "compare", platform, segment, objective, area, spend, leads, qualified?, month, share? }
//   { action: "history" }  signed in only (x-pro-token): the account's own past entries, for the progress chart
//
// Table public.benchmark_entries (service role only), see supabase/migrations/20261218_benchmark.sql.
// Dubai seed data (Gyaanio managed campaigns, anonymised) goes in the same table with source = 'gyaanio'.

const SB_URL = Deno.env.get("SUPABASE_URL") || "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const LIMITS = { perIpDay: 30, siteDay: 2000 };
const LOOKBACK_MONTHS = 12;

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

async function ipHash(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || "unknown";
  const salt = Deno.env.get("ADCHECK_IP_SALT") || SB_URL;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + "|bench|" + ip));
  return Array.from(new Uint8Array(buf)).slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function count(filter: string): Promise<number> {
  const r = await sb(`benchmark_entries?select=id&${filter}`, { method: "HEAD", headers: { Prefer: "count=exact", Range: "0-0" } }).catch(() => null);
  const n = Number((r?.headers.get("content-range") || "").split("/")[1]);
  return Number.isFinite(n) ? n : 0;
}

type Row = { platform: Platform; segment: Segment; area: string; cpl: number | null; who: string };

async function peers(platform: Platform): Promise<Entry[]> {
  const since = new Date();
  since.setUTCMonth(since.getUTCMonth() - LOOKBACK_MONTHS);
  const rows = await sbJson<Row[]>(
    `benchmark_entries?select=platform,segment,area,cpl,who&platform=eq.${platform}&share=eq.true&excluded=eq.false&cpl=not.is.null` +
    `&month=gte.${since.toISOString().slice(0, 7)}-01&order=created_at.desc&limit=5000`,
  );
  return (rows || []).map((r) => ({ platform: r.platform, segment: r.segment, area: r.area, cpl: Number(r.cpl), who: r.who }));
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return new Response("POST only", { status: 405, headers: CORS });

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: "Bad JSON" }, 400); }
  const action = String(b.action || "compare");
  const pro = await proContext(req);

  if (action === "history") {
    if (!pro) return json({ error: "Sign in to see your saved results.", signed_in: false }, 401);
    const rows = await sbJson<unknown[]>(
      `benchmark_entries?select=created_at,platform,segment,objective,area,month,spend,leads,qualified,cpl,verdict,bench_cpl,bench_kind` +
      `&account_id=eq.${enc(pro.account.id)}&order=month.asc,created_at.asc&limit=200`,
    ).catch(() => []);
    return json({ entries: rows || [] });
  }
  if (action !== "compare") return json({ error: "Unknown action" }, 400);

  const inp = validate(b);
  if (typeof inp === "string") return json({ error: inp }, 400);
  const share = b.share !== false;
  const ip = await ipHash(req);
  const who = pro ? "acct:" + (pro.billing.id || pro.account.id) : "ip:" + ip;

  if (SB_URL && SB_KEY) {
    const day = enc(new Date(Date.now() - 86400e3).toISOString());
    const [mine, site] = await Promise.all([count(`ip_hash=eq.${ip}&created_at=gte.${day}`), count(`created_at=gte.${day}`)]);
    if (mine >= LIMITS.perIpDay) return json({ error: "You have run a lot of comparisons today. Please come back tomorrow." }, 429);
    if (site >= LIMITS.siteDay) return json({ error: "The benchmark is very busy right now. Please try again later." }, 429);
  }

  let peer = null;
  try { peer = SB_URL && SB_KEY ? peerGroup(await peers(inp.platform), { ...inp, who }, inp.leads > 0 ? inp.spend / inp.leads : null) : null; }
  catch { peer = null; } // a database hiccup falls back to the global reference, never an error

  const result = compare(inp, peer);

  if (SB_URL && SB_KEY) {
    await sb("benchmark_entries", {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        ip_hash: ip, who, account_id: pro ? pro.account.id : null, source: "user", share,
        platform: inp.platform, segment: inp.segment, objective: inp.objective, area: inp.area, month: inp.month + "-01",
        spend: inp.spend, leads: inp.leads, qualified: inp.qualified, cpl: result.cpl,
        verdict: result.verdict, bench_cpl: result.benchmark.cpl, bench_kind: result.benchmark.kind,
      }),
    }).catch(() => null);
  }
  return json({ ...result, signed_in: !!pro, checked_at: new Date().toISOString() });
});
