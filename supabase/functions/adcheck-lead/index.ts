import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Gyaanio AdCheck lead capture. The page calls this before it builds a PDF report.
// Stores the lead in public.adcheck_leads (service role only) and, when the
// ADCHECK_CRM_INTAKE_URL secret is set, forwards it to the Gyaanio CRM intake
// with source "AdCheck", the same way the SEO scanner sends "SEO scan" leads.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const SB_URL = Deno.env.get("SUPABASE_URL") || "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const PER_IP_DAY = 15;

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const str = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, max);

async function ipHash(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  const salt = Deno.env.get("ADCHECK_IP_SALT") || SB_URL;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + "|" + ip));
  return Array.from(new Uint8Array(buf)).slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sb(path: string, init: RequestInit = {}) {
  return fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return new Response("POST only", { status: 405, headers: CORS });

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: "Bad JSON" }, 400); }

  // Honeypot: real visitors never fill the hidden "website" field.
  if (str(b.website, 200)) return json({ ok: true });

  const name = str(b.name, 120);
  const email = str(b.email, 160).toLowerCase();
  const whatsapp = str(b.whatsapp, 40);
  const brokerage = str(b.brokerage, 160);
  const page = str(b.page, 40) || "check";
  if (name.length < 2) return json({ error: "Please enter your name." }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: "Please enter a valid email address." }, 400);
  if (whatsapp && !/^[+\d][\d\s()]{6,}$/.test(whatsapp)) return json({ error: "Please enter a valid WhatsApp number, or leave it empty." }, 400);

  const ctxIn = (b.context && typeof b.context === "object") ? b.context as Record<string, unknown> : {};
  const context = {
    kind: str(ctxIn.kind, 20), verdict: str(ctxIn.verdict, 20), score: Number(ctxIn.score) || null,
    ads: Number(ctxIn.ads) || null, fails: Number(ctxIn.fails) || 0, top_issues: Array.isArray(ctxIn.top_issues) ? (ctxIn.top_issues as unknown[]).slice(0, 3).map((x) => str(x, 160)) : [],
    language: str(ctxIn.language, 30), image: !!ctxIn.image,
    listings: Number(ctxIn.listings) || null, portal: str(ctxIn.portal, 20), area: str(ctxIn.area, 80),
  };
  const utmIn = (b.utm && typeof b.utm === "object") ? b.utm as Record<string, unknown> : {};
  const utm = { source: str(utmIn.source, 120), medium: str(utmIn.medium, 120), campaign: str(utmIn.campaign, 120), referrer: str(utmIn.referrer, 300) };

  const ip = await ipHash(req);
  if (SB_URL && SB_KEY) {
    const since = new Date(Date.now() - 86400e3).toISOString();
    const r = await sb(`adcheck_leads?select=id&ip_hash=eq.${ip}&created_at=gte.${since}`, { method: "HEAD", headers: { Prefer: "count=exact", Range: "0-0" } }).catch(() => null);
    const n = Number((r?.headers.get("content-range") || "").split("/")[1]);
    if (Number.isFinite(n) && n >= PER_IP_DAY) return json({ ok: true, throttled: true }); // still let them download
  }

  let crm_status = "not_configured";
  const intake = Deno.env.get("ADCHECK_CRM_INTAKE_URL") || "";
  if (intake) {
    const notes = [
      context.kind === "listing"
        ? "Enquiry: AI listing writer (Bayut and Property Finder, English and Arabic)"
        : `Enquiry: AdCheck ${context.kind === "audit" ? "brokerage audit" : "ad check"} report`,
      context.verdict ? `Verdict: ${context.verdict}${context.score != null ? ", score " + context.score + " out of 100" : ""}` : "",
      context.ads ? `Ads audited: ${context.ads}, failing: ${context.fails}` : "",
      context.listings ? `Listings written: ${context.listings}${context.portal ? ", portal " + context.portal : ""}${context.area ? ", area " + context.area : ""}` : "",
      ...context.top_issues.map((t, i) => `Issue ${i + 1}: ${t}`),
      brokerage ? `Brokerage: ${brokerage}` : "",
      "Source: AdCheck",
    ].filter(Boolean);
    try {
      const r = await fetch(intake, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          name, company: brokerage, phone: whatsapp, email,
          message: notes.join(" · "),
          campaign: context.kind === "listing" ? "AdCheck Listing Writer" : "AdCheck", source: "AdCheck",
          landing_url: "https://adcheck.gyaaniomedia.com/" + (page === "audit" ? "audit.html" : page === "writer" ? "write.html" : ""),
          page: "/adcheck/" + page,
          submission_id: crypto.randomUUID(),
          utm_source: utm.source, utm_medium: utm.medium, utm_campaign: utm.campaign, referrer: utm.referrer,
          submitted_at: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(10000),
      });
      crm_status = r.ok ? "sent" : `error_${r.status}`;
    } catch { crm_status = "error_network"; }
  }

  if (SB_URL && SB_KEY) {
    await sb("adcheck_leads", {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ ip_hash: ip, name, email, whatsapp, brokerage, page, context, utm, crm_status }),
    }).catch(() => null);
  }
  return json({ ok: true });
});
