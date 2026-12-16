import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Gyaanio AI Visibility Check lead capture. The page calls this to unlock the full report.
// Stores the lead in public.aivis_leads (service role only) and, when the
// AIVIS_CRM_INTAKE_URL secret is set, forwards it to the Gyaanio CRM intake
// with source "AI Visibility", the same pattern as AdCheck and the SEO scanner.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const SB_URL = Deno.env.get("SUPABASE_URL") || "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const PER_IP_DAY = 10;

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const str = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, max);

async function ipHash(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  const salt = Deno.env.get("ADCHECK_IP_SALT") || SB_URL;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + "|aivis|" + ip));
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
  const company = str(b.company, 160);
  const brand = str(b.brand, 80);
  if (name.length < 2) return json({ error: "Please enter your name." }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: "Please enter a valid email address." }, 400);
  if (whatsapp && !/^[+\d][\d\s()]{6,}$/.test(whatsapp)) return json({ error: "Please enter a valid WhatsApp number, or leave it empty." }, 400);

  const ctxIn = (b.context && typeof b.context === "object") ? b.context as Record<string, unknown> : {};
  const list = (v: unknown, n: number, max: number) => Array.isArray(v) ? (v as unknown[]).slice(0, n).map((x) => str(x, max)).filter(Boolean) : [];
  const context = {
    kind: str(ctxIn.kind, 20), focus: str(ctxIn.focus, 60), website: str(ctxIn.website, 120),
    score: Number.isFinite(Number(ctxIn.score)) ? Number(ctxIn.score) : null, band: str(ctxIn.band, 20),
    mentioned: Number(ctxIn.mentioned) || 0, answers: Number(ctxIn.answers) || 0,
    engines: list(ctxIn.engines, 4, 20), competitors: list(ctxIn.competitors, 4, 80),
    // Consent to be contacted (unticked by default on the page). Absent means an older page that did not ask.
    contact_ok: b.contact_ok === undefined ? null : b.contact_ok === true,
  };
  const utmIn = (b.utm && typeof b.utm === "object") ? b.utm as Record<string, unknown> : {};
  const utm = { source: str(utmIn.source, 120), medium: str(utmIn.medium, 120), campaign: str(utmIn.campaign, 120), referrer: str(utmIn.referrer, 300) };

  const ip = await ipHash(req);
  if (SB_URL && SB_KEY) {
    const since = new Date(Date.now() - 86400e3).toISOString();
    const r = await sb(`aivis_leads?select=id&ip_hash=eq.${ip}&created_at=gte.${since}`, { method: "HEAD", headers: { Prefer: "count=exact", Range: "0-0" } }).catch(() => null);
    const n = Number((r?.headers.get("content-range") || "").split("/")[1]);
    if (Number.isFinite(n) && n >= PER_IP_DAY) return json({ ok: true, throttled: true }); // still let them download
  }

  let crm_status = "not_configured";
  const intake = Deno.env.get("AIVIS_CRM_INTAKE_URL") || "";
  if (intake) {
    const notes = [
      `Enquiry: AI Visibility Check for ${brand || company || "their brand"}`,
      context.score != null ? `AI visibility score: ${context.score} out of 100 (${context.band})` : "",
      context.answers ? `Named in ${context.mentioned} of ${context.answers} AI answers (${context.engines.join(", ")})` : "",
      context.competitors.length ? `AI recommends instead: ${context.competitors.join(", ")}` : "",
      context.kind ? `Type: ${context.kind}${context.focus ? ", " + context.focus : ""}` : "",
      context.website ? `Website: ${context.website}` : "",
      context.contact_ok === false ? "Did NOT tick consent to be contacted: do not use for outreach" : context.contact_ok ? "Consented to be contacted" : "",
      "Source: AI Visibility Check",
    ].filter(Boolean);
    try {
      const r = await fetch(intake, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          name, company: company || brand, phone: whatsapp, email,
          message: notes.join(" · "),
          campaign: "AI Visibility", source: "AI Visibility",
          landing_url: "https://adcheck.gyaaniomedia.com/ai-visibility.html",
          page: "/ai-visibility",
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
    await sb("aivis_leads", {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ ip_hash: ip, name, email, whatsapp, company, brand, context, utm, crm_status }),
    }).catch(() => null);
  }
  return json({ ok: true });
});
