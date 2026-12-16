import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// AdCheck Pro accounts: sign in with a 6 digit email code, account details, usage, and brokerage teams.
// POST { action, ... }. Signed in calls send the session token in the x-pro-token header.
// Secrets: RESEND_API_KEY (sends the code), PRO_EMAIL_FROM (optional, default "Gyaanio AdCheck <adcheck@gyaaniomedia.com>").
// Deploy with JWT verification off, like the other AdCheck functions.
import {
  CORS, FOUNDING, PLANS, TOOLS, type Account, allowanceFor, isPaidActive, normEmail, randomCode, randomToken, sha256Hex,
} from "../_shared/plans.ts";
import { enc, proContext, sb, sbCount, sbJson, usedThisCycle } from "../_shared/pro.ts";

const CODE_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 60 * 86_400_000;
const MAX_ATTEMPTS = 5;
const SB_URL = Deno.env.get("SUPABASE_URL") || "";

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const str = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001f<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

async function ipHash(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  const salt = Deno.env.get("ADCHECK_IP_SALT") || SB_URL;
  return (await sha256Hex(salt + "|" + ip)).slice(0, 32);
}
const codeHash = (email: string, code: string) => sha256Hex(`${Deno.env.get("ADCHECK_IP_SALT") || SB_URL}|code|${email}|${code}`);
const since = (ms: number) => enc(new Date(Date.now() - ms).toISOString());

async function sendEmail(to: string, subject: string, text: string, html: string): Promise<boolean> {
  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) return false;
  const r = await fetch(Deno.env.get("RESEND_API_URL") || "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: Deno.env.get("PRO_EMAIL_FROM") || "Gyaanio AdCheck <adcheck@gyaaniomedia.com>", to: [to], subject, text, html }),
    signal: AbortSignal.timeout(15_000),
  });
  return r.ok;
}

function codeEmail(code: string) {
  const text = `Your Gyaanio AdCheck sign in code is ${code}\n\nIt works for 10 minutes. If you did not ask for it, ignore this email.\n\nGyaanio Media, Dubai`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:24px;color:#111">
<p style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#9a7b3c;margin:0 0 8px">Gyaanio AdCheck</p>
<h1 style="font-size:22px;margin:0 0 16px">Your sign in code</h1>
<p style="font-size:34px;font-weight:bold;letter-spacing:.3em;margin:0 0 16px">${code}</p>
<p style="font-size:14px;color:#444">It works for 10 minutes. If you did not ask for it, you can ignore this email.</p>
<p style="font-size:12px;color:#888;margin-top:24px">Gyaanio Media, Dubai</p></div>`;
  return { text, html };
}

/** What the account page and the nav need to know. */
async function summary(ctx: NonNullable<Awaited<ReturnType<typeof proContext>>>) {
  const { account, billing, plan } = ctx;
  const usage: Record<string, { used: number; limit: number }> = {};
  if (plan !== "free") {
    const counts = await Promise.all(TOOLS.map((t) => usedThisCycle(ctx, t)));
    TOOLS.forEach((t, i) => { usage[t] = { used: counts[i], limit: allowanceFor(plan, t) }; });
  }
  const isOwner = !account.team_id;
  let team: Array<{ email: string; name: string | null; joined: boolean }> = [];
  if (isOwner && plan !== "free" && billing.seats && billing.seats > 1) {
    const rows = await sbJson<Account[]>(`pro_accounts?select=email,name,last_login_at&team_id=eq.${account.id}&order=created_at`);
    team = (rows || []).map((r) => ({ email: r.email, name: r.name || null, joined: !!(r as Account & { last_login_at?: string }).last_login_at }));
  }
  return {
    account: { email: account.email, name: account.name || "", company: account.company || "", whatsapp: (account as Account & { whatsapp?: string }).whatsapp || "" },
    plan,
    plan_name: plan === "free" ? "Free" : PLANS[plan].name,
    plan_status: billing.plan_status || "none",
    plan_expires_at: billing.plan_expires_at || null,
    cancel_at_period_end: !!(billing as Account & { cancel_at_period_end?: boolean }).cancel_at_period_end,
    provider: (billing as Account & { provider?: string }).provider || null,
    founding: !!billing.founding,
    team_member: !isOwner,
    team_owner_email: isOwner ? null : billing.email,
    seats: plan === "free" ? 1 : billing.seats || 1,
    team,
    can_manage_billing: isOwner && !!billing.stripe_customer_id,
    cycle_resets_at: plan === "free" ? null : new Date(ctx.cycleEnd).toISOString(),
    usage,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return new Response("POST only", { status: 405, headers: CORS });

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: "Bad JSON" }, 400); }
  const action = str(b.action, 30);

  try {
    /* ---------- send a sign in code ---------- */
    if (action === "request_code") {
      if (str(b.website, 200)) return json({ ok: true }); // honeypot
      const email = normEmail(b.email);
      if (!email) return json({ error: "Please enter a valid email address." }, 400);
      if (!Deno.env.get("RESEND_API_KEY")) return json({ error: "Sign in is not switched on yet. Please message us on WhatsApp." }, 503);
      const ip = await ipHash(req);
      const [perEmail, perIp] = await Promise.all([
        sbCount("pro_login_codes", `email=eq.${enc(email)}&created_at=gte.${since(3600e3)}`),
        sbCount("pro_login_codes", `ip_hash=eq.${ip}&created_at=gte.${since(3600e3)}`),
      ]);
      if (perEmail >= 5 || perIp >= 15) return json({ error: "Too many codes requested. Please wait a few minutes and try again." }, 429);
      const code = randomCode();
      await sbJson("pro_login_codes", {
        method: "POST", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ email, code_hash: await codeHash(email, code), ip_hash: ip, expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString() }),
      });
      const m = codeEmail(code);
      const sent = await sendEmail(email, `${code} is your Gyaanio AdCheck code`, m.text, m.html);
      if (!sent) return json({ error: "We could not send the code just now. Please try again in a minute." }, 502);
      return json({ ok: true });
    }

    /* ---------- check the code, create the account if new, start a session ---------- */
    if (action === "verify_code") {
      const email = normEmail(b.email);
      const code = str(b.code, 10).replace(/\D/g, "");
      if (!email || code.length !== 6) return json({ error: "Enter the 6 digit code from your email." }, 400);
      const rows = await sbJson<Array<{ id: number; code_hash: string; attempts: number }>>(
        `pro_login_codes?select=id,code_hash,attempts&email=eq.${enc(email)}&used_at=is.null&expires_at=gt.${enc(new Date().toISOString())}&order=created_at.desc&limit=1`,
      );
      const row = rows?.[0];
      if (!row || row.attempts >= MAX_ATTEMPTS) return json({ error: "That code has expired. Request a new one." }, 400);
      if (row.code_hash !== await codeHash(email, code)) {
        await sb(`pro_login_codes?id=eq.${row.id}`, { method: "PATCH", body: JSON.stringify({ attempts: row.attempts + 1 }) });
        return json({ error: row.attempts + 1 >= MAX_ATTEMPTS ? "Too many wrong tries. Request a new code." : "That code is not right. Check the email and try again." }, 400);
      }
      await sb(`pro_login_codes?id=eq.${row.id}`, { method: "PATCH", body: JSON.stringify({ used_at: new Date().toISOString() }) });

      const name = str(b.name, 120);
      const existing = await sbJson<Account[]>(`pro_accounts?select=id,name&email=eq.${enc(email)}&limit=1`);
      let accountId = existing?.[0]?.id;
      const now = new Date().toISOString();
      if (!accountId) {
        const created = await sbJson<Account[]>("pro_accounts", {
          method: "POST", headers: { Prefer: "return=representation,resolution=merge-duplicates" },
          body: JSON.stringify({ email, name: name || null, last_login_at: now }),
        });
        accountId = created[0].id;
      } else {
        await sb(`pro_accounts?id=eq.${accountId}`, { method: "PATCH", body: JSON.stringify({ last_login_at: now, ...(name && !existing[0].name ? { name } : {}) }) });
      }
      const token = randomToken();
      await sbJson("pro_sessions", {
        method: "POST", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ token_hash: await sha256Hex(token), account_id: accountId, expires_at: new Date(Date.now() + SESSION_TTL_MS).toISOString() }),
      });
      const fake = new Request(req.url, { headers: { "x-pro-token": token } });
      const ctx = await proContext(fake);
      return json({ ok: true, token, me: ctx ? await summary(ctx) : null });
    }

    /* ---------- public: is the founding offer still open ---------- */
    if (action === "founding") {
      const taken = await sbCount("pro_accounts", "founding=is.true");
      return json({ left: Math.max(0, FOUNDING.seats - taken), total: FOUNDING.seats });
    }

    /* ---------- everything below needs a signed in browser ---------- */
    const ctx = await proContext(req);
    if (!ctx) return json({ error: "Please sign in again.", signed_out: true }, 401);

    if (action === "me") return json(await summary(ctx));

    if (action === "logout") {
      const token = (req.headers.get("x-pro-token") || "").trim();
      await sb(`pro_sessions?token_hash=eq.${await sha256Hex(token)}`, { method: "DELETE" });
      return json({ ok: true });
    }

    if (action === "update_profile") {
      const whatsapp = str(b.whatsapp, 40);
      if (whatsapp && !/^[+\d][\d\s()]{6,}$/.test(whatsapp)) return json({ error: "Please enter a valid WhatsApp number, or leave it empty." }, 400);
      await sb(`pro_accounts?id=eq.${ctx.account.id}`, {
        method: "PATCH",
        body: JSON.stringify({ name: str(b.name, 120) || null, company: str(b.company, 160) || null, whatsapp: whatsapp || null, updated_at: new Date().toISOString() }),
      });
      return json(await summary((await proContext(req))!));
    }

    if (action === "invite" || action === "remove_member") {
      if (ctx.account.team_id) return json({ error: "Only the account owner can manage the team." }, 403);
      if (ctx.plan === "free" || !isPaidActive(ctx.billing) || (ctx.billing.seats || 1) < 2) return json({ error: "Team seats come with the Brokerage plan.", upgrade: true }, 403);
      const email = normEmail(b.email);
      if (!email) return json({ error: "Please enter a valid email address." }, 400);
      if (email === ctx.account.email) return json({ error: "That is your own email." }, 400);

      if (action === "remove_member") {
        await sb(`pro_accounts?email=eq.${enc(email)}&team_id=eq.${ctx.account.id}`, { method: "PATCH", body: JSON.stringify({ team_id: null }) });
        return json(await summary(ctx));
      }

      const members = await sbCount("pro_accounts", `team_id=eq.${ctx.account.id}`);
      if (members + 1 >= (ctx.billing.seats || 1)) return json({ error: `All ${ctx.billing.seats} seats are in use. Add seats from Manage billing, or remove someone first.` }, 400);
      const found = await sbJson<Account[]>(`pro_accounts?select=*&email=eq.${enc(email)}&limit=1`);
      const other = found?.[0];
      if (other) {
        if (other.team_id && other.team_id !== ctx.account.id) return json({ error: "That person is already on another team." }, 400);
        if (isPaidActive(other)) return json({ error: "That person has their own paid plan. Ask them to cancel it first." }, 400);
        await sb(`pro_accounts?id=eq.${other.id}`, { method: "PATCH", body: JSON.stringify({ team_id: ctx.account.id }) });
      } else {
        await sbJson("pro_accounts", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ email, team_id: ctx.account.id }) });
      }
      const who = ctx.account.name || ctx.account.email;
      const site = Deno.env.get("PRO_SITE_URL") || "https://adcheck.gyaaniomedia.com";
      await sendEmail(email, `${who} added you to AdCheck Pro`,
        `${who} added you to their Gyaanio AdCheck Pro team.\n\nSign in with this email at ${site}/account.html to use the team's checks, listings and AI visibility reports.`,
        `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:24px;color:#111"><h1 style="font-size:20px">You have been added to AdCheck Pro</h1><p>${str(who, 120)} added you to their Gyaanio AdCheck Pro team.</p><p><a href="${site}/account.html" style="color:#9a7b3c">Sign in with this email</a> to use the team's checks, listings and AI visibility reports.</p></div>`,
      ).catch(() => false);
      return json(await summary(ctx));
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error("pro-auth", action, e);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
});
