import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { buildQuestions, KINDS, type Kind, type Judged, normName, domainOf, literalMention, scoreAnswer, band, extractJson } from "./lib.ts";

// Gyaanio AI Visibility Check.
// Asks AI assistants the questions a Dubai buyer, investor or developer would ask, with live web
// search, then scores whether the brand is named, recommended, ranked and described correctly.
//
// Engines switch on by secret, no code change needed:
//   ANTHROPIC_API_KEY   -> Claude with web search (always on, the AdCheck key)
//   OPENAI_API_KEY      -> ChatGPT (Responses API + web search)      model: OPENAI_MODEL
//   PERPLEXITY_API_KEY  -> Perplexity (Sonar)                        model: PERPLEXITY_MODEL
//   GEMINI_API_KEY      -> Google Gemini (Google Search grounding)   model: GEMINI_MODEL
// Usage log and rate limits: public.aivis_events (service role only).

// AdCheck Pro: free visitors get FREE.aivis check per 30 days; paid accounts use their monthly allowance.
import { CORS, FREE, freeLimitMessage } from "../_shared/plans.ts";
import { freeLimitBody, paywallOn, proAllowanceError, proContext, recordUsage } from "../_shared/pro.ts";
const CLAUDE_MODEL = "claude-haiku-5-5";
const LIMITS = { perIpHour: 4, perIpDay: 8, siteDay: 300 };
const ENGINE_TIMEOUT = 75_000;
const SB_URL = Deno.env.get("SUPABASE_URL") || "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const str = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001f<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/* ---------- engines ---------- */

type Source = { url: string; title: string };
type EngineAnswer = { engine: string; label: string; text: string; sources: Source[]; error?: string; search_errors?: string[] };

const ASSISTANT_SYSTEM =
  "You are a helpful AI assistant answering a member of the public, the way ChatGPT, Claude or Perplexity would. " +
  "Search the web when it helps. Answer naturally and directly in under 180 words. Name specific companies, projects or people when the question asks for recommendations. " +
  "Do not mention that you are being tested.";

function addSource(list: Source[], url: unknown, title: unknown) {
  const u = String(url || "");
  if (!/^https?:\/\//.test(u) || list.some((s) => s.url === u)) return;
  list.push({ url: u.slice(0, 400), title: String(title || "").slice(0, 160) });
}

async function withTimeout<T>(p: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ENGINE_TIMEOUT);
  try { return await p(ctrl.signal); } finally { clearTimeout(t); }
}

async function askClaude(q: string, key: string): Promise<EngineAnswer> {
  return await withTimeout(async (signal) => {
    const messages: Array<Record<string, unknown>> = [{ role: "user", content: q }];
    const body = () => JSON.stringify({
      model: CLAUDE_MODEL, max_tokens: 4000, system: ASSISTANT_SYSTEM, messages,
      output_config: { effort: "low" },
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
      // Basic web search (no dynamic filtering): one quick lookup per answer is all a buyer style question needs.
      // No user_location: Claude web search does not accept country AE; the questions already name Dubai.
    });
    let data: Record<string, unknown> = {};
    for (let turn = 0; turn < 3; turn++) {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST", signal,
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: body(),
      });
      if (!r.ok) throw new Error(`claude_${r.status}: ${(await r.text()).slice(0, 160)}`);
      data = await r.json();
      if (data.stop_reason !== "pause_turn") break;
      messages.push({ role: "assistant", content: data.content });
    }
    if (data.stop_reason === "refusal") throw new Error("claude_refusal");
    const sources: Source[] = [];
    const searchErrors: string[] = [];
    let text = "";
    for (const b of (data.content as Array<Record<string, unknown>>) || []) {
      if (b.type === "web_search_tool_result" && b.content && !Array.isArray(b.content)) searchErrors.push(String((b.content as Record<string, unknown>).error_code || "error"));
      if (b.type === "text") {
        text += String(b.text || "");
        for (const c of (b.citations as Array<Record<string, unknown>>) || []) addSource(sources, c.url, c.title);
      }
    }
    // Fall back to the search results when the answer carries no inline citations.
    if (!sources.length) {
      for (const b of (data.content as Array<Record<string, unknown>>) || []) {
        if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
          for (const s of (b.content as Array<Record<string, unknown>>).slice(0, 5)) addSource(sources, s.url, s.title);
        }
      }
    }
    if (searchErrors.length) console.log("claude web_search errors", searchErrors.join(","));
    return { engine: "claude", label: "Claude", text: text.trim(), sources: sources.slice(0, 8), search_errors: searchErrors };
  });
}

async function askOpenAI(q: string, key: string): Promise<EngineAnswer> {
  return await withTimeout(async (signal) => {
    const r = await fetch("https://api.openai.com/v1/responses", {
      method: "POST", signal,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("OPENAI_MODEL") || "gpt-5-mini",
        instructions: ASSISTANT_SYSTEM,
        input: q,
        tools: [{ type: "web_search", user_location: { type: "approximate", city: "Dubai", timezone: "Asia/Dubai" } }],
      }),
    });
    if (!r.ok) throw new Error(`openai_${r.status}: ${(await r.text()).slice(0, 160)}`);
    const data = await r.json();
    const sources: Source[] = [];
    let text = typeof data.output_text === "string" ? data.output_text : "";
    const parts: string[] = [];
    for (const item of data.output || []) {
      if (item.type !== "message") continue;
      for (const c of item.content || []) {
        if (c.type === "output_text") {
          parts.push(c.text || "");
          for (const a of c.annotations || []) if (a.type === "url_citation") addSource(sources, a.url, a.title);
        }
      }
    }
    if (!text) text = parts.join("\n");
    return { engine: "chatgpt", label: "ChatGPT", text: text.trim(), sources: sources.slice(0, 8) };
  });
}

async function askPerplexity(q: string, key: string): Promise<EngineAnswer> {
  return await withTimeout(async (signal) => {
    const r = await fetch("https://api.perplexity.ai/chat/completions", {
      method: "POST", signal,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("PERPLEXITY_MODEL") || "sonar",
        messages: [{ role: "system", content: ASSISTANT_SYSTEM }, { role: "user", content: q }],
      }),
    });
    if (!r.ok) throw new Error(`perplexity_${r.status}: ${(await r.text()).slice(0, 160)}`);
    const data = await r.json();
    const sources: Source[] = [];
    for (const s of data.search_results || []) addSource(sources, s.url, s.title);
    for (const u of data.citations || []) addSource(sources, u, "");
    const text = String(data.choices?.[0]?.message?.content || "").replace(/\[\d+\]/g, "");
    return { engine: "perplexity", label: "Perplexity", text: text.trim(), sources: sources.slice(0, 8) };
  });
}

async function askGemini(q: string, key: string): Promise<EngineAnswer> {
  return await withTimeout(async (signal) => {
    const model = Deno.env.get("GEMINI_MODEL") || "gemini-2.5-flash";
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST", signal,
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: ASSISTANT_SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: q }] }],
        tools: [{ google_search: {} }],
      }),
    });
    if (!r.ok) throw new Error(`gemini_${r.status}: ${(await r.text()).slice(0, 160)}`);
    const data = await r.json();
    const cand = data.candidates?.[0] || {};
    const text = (cand.content?.parts || []).map((p: { text?: string }) => p.text || "").join("");
    const sources: Source[] = [];
    for (const c of cand.groundingMetadata?.groundingChunks || []) addSource(sources, c.web?.uri, c.web?.title);
    return { engine: "gemini", label: "Gemini", text: text.trim(), sources: sources.slice(0, 8) };
  });
}

type Asker = (q: string, key: string) => Promise<EngineAnswer>;
function enginesFromEnv(get: (k: string) => string | undefined): Array<{ id: string; label: string; key: string; ask: Asker }> {
  const list: Array<{ id: string; label: string; key: string; ask: Asker }> = [];
  const add = (id: string, label: string, env: string, ask: Asker) => { const k = get(env); if (k) list.push({ id, label, key: k, ask }); };
  add("chatgpt", "ChatGPT", "OPENAI_API_KEY", askOpenAI);
  add("perplexity", "Perplexity", "PERPLEXITY_API_KEY", askPerplexity);
  add("gemini", "Gemini", "GEMINI_API_KEY", askGemini);
  add("claude", "Claude", "ANTHROPIC_API_KEY", askClaude);
  return list;
}

/* ---------- analysis and scoring ---------- */

const ANALYST_SYSTEM = `You audit how AI assistants talk about a brand in the Dubai and UAE real estate and luxury market.
You receive the brand, its type, its website and a set of answers that AI assistants gave to buyer questions.
For EACH answer decide, strictly from the answer text and its sources:
- mentioned: the brand (or an obvious variant of its name) is named in the answer AND the answer shows real knowledge of it. If the question asked about the brand and the answer says it has no information, cannot verify it, or only repeats the name, mentioned is false.
- recommended: the answer presents the brand as a good choice or lists it among recommendations.
- rank: if the answer is a list of recommendations, the brand's 1 based position, else null.
- sentiment: positive, neutral, negative, or none if not mentioned.
- issues: only real accuracy problems about the brand: factual errors, confusion with another company, outdated or contradictory facts, or the assistant saying it has no reliable information. Max 2, short. Not brevity, not a low rank, and not negative opinions (those belong in sentiment). Empty if none.
- competitors: other companies, projects or brands the answer names or recommends, max 6, names only.
Then write:
- described_as: one sentence on how AI currently describes the brand, quoting its framing; or "AI assistants could not say who this is." if they do not know it.
- summary: two plain sentences on the brand's AI visibility, direct and specific, no hype.
- fixes: exactly 5 prioritised, specific actions that would make AI assistants name and describe this brand correctly. Base them on what you saw: which sources the AI relied on (portals like Bayut and Property Finder, news sites, directories, Google reviews, Wikipedia, the brand's own site), gaps in entity clarity, missing third party mentions, schema and llms.txt, consistent one line description across profiles, comparison and FAQ content, reviews. Each fix has a title (max 8 words), why (one sentence tied to this audit) and how (one or two concrete sentences).
Never promise rankings or guaranteed results. Write in plain English with no dashes as punctuation.
Return ONLY JSON:
{"answers":[{"id":0,"mentioned":true,"recommended":false,"rank":null,"sentiment":"neutral","issues":[],"competitors":[]}],"described_as":"","summary":"","fixes":[{"title":"","why":"","how":""}]}`;

/* ---------- usage log and rate limits ---------- */

async function ipHash(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || "unknown";
  const salt = Deno.env.get("ADCHECK_IP_SALT") || SB_URL;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + "|aivis|" + ip));
  return Array.from(new Uint8Array(buf)).slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function countEvents(filter: string): Promise<number> {
  if (!SB_URL || !SB_KEY) return 0;
  try {
    const r = await fetch(`${SB_URL}/rest/v1/aivis_events?select=id&error=is.null&${filter}`, {
      method: "HEAD", headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, Prefer: "count=exact", Range: "0-0" },
    });
    const n = Number((r.headers.get("content-range") || "").split("/")[1]);
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}
async function logEvent(row: Record<string, unknown>) {
  if (!SB_URL || !SB_KEY) return;
  try {
    await fetch(`${SB_URL}/rest/v1/aivis_events`, {
      method: "POST",
      headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(row),
    });
  } catch { /* never break a check */ }
}
async function overLimit(ip: string): Promise<string> {
  const iso = (ms: number) => new Date(Date.now() - ms).toISOString();
  const [h, d, site] = await Promise.all([
    countEvents(`ip_hash=eq.${ip}&created_at=gte.${iso(3600e3)}`),
    countEvents(`ip_hash=eq.${ip}&created_at=gte.${iso(86400e3)}`),
    countEvents(`created_at=gte.${iso(86400e3)}`),
  ]);
  if (site >= LIMITS.siteDay) return "The checker has reached today's limit. Please try again tomorrow, or message us on WhatsApp for a manual audit.";
  if (h >= LIMITS.perIpHour || d >= LIMITS.perIpDay) return "You have reached the free limit for today. Message us on WhatsApp for a full multi brand AI visibility audit.";
  return "";
}

/* ---------- handler ---------- */

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return new Response("POST only", { status: 405, headers: CORS });
  const started = Date.now();

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: "Bad JSON" }, 400); }
  const brand = str(b.brand, 80);
  const kind = (KINDS.includes(b.kind as Kind) ? b.kind : "business") as Kind;
  const focus = str(b.focus, 60);
  const website = str(b.website, 200);
  const domain = website ? domainOf(website) : "";
  if (brand.length < 2) return json({ error: "Enter the name of your company or project." }, 400);

  const engines = enginesFromEnv((k) => Deno.env.get(k));
  const claudeKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!engines.length || !claudeKey) return json({ error: "The checker is not configured yet." }, 500);

  const ip = await ipHash(req);
  const pro = await proContext(req);
  if (pro && pro.plan !== "free") {
    const over = await proAllowanceError(pro, "aivis");
    if (over) {
      logEvent({ ip_hash: ip, brand, kind, focus, error: "plan_limit" });
      return json(over, 429);
    }
  } else {
    const limitMsg = await overLimit(ip);
    if (limitMsg) {
      logEvent({ ip_hash: ip, brand, kind, focus, error: "rate_limit" });
      return json({ error: limitMsg }, 429);
    }
    const used = !paywallOn() ? 0 : await countEvents(`ip_hash=eq.${ip}&score=not.is.null&created_at=gte.${new Date(Date.now() - FREE.aivis.windowMs).toISOString()}`);
    if (used >= FREE.aivis.limit) {
      logEvent({ ip_hash: ip, brand, kind, focus, error: "free_limit" });
      return json(freeLimitBody(freeLimitMessage("aivis"), "aivis", !!pro), 429);
    }
  }

  const questions = buildQuestions(kind, brand, focus);
  const jobs = engines.flatMap((e) => questions.map((q, qi) => ({ e, q, qi })));
  const settled = await Promise.allSettled(jobs.map((j) => j.e.ask(j.q.q, j.e.key)));
  const answers = jobs.map((j, i) => {
    const s = settled[i];
    const a: EngineAnswer = s.status === "fulfilled" ? s.value : { engine: j.e.id, label: j.e.label, text: "", sources: [], error: String((s as PromiseRejectedResult).reason?.message || s.reason).slice(0, 200) };
    return { id: i, qi: j.qi, question: j.q.q, qtype: j.q.type, ...a };
  });
  const ok = answers.filter((a) => a.text && !a.error);
  if (!ok.length) {
    logEvent({ ip_hash: ip, brand, kind, focus, engines: engines.map((e) => e.id), error: "engines_failed: " + answers.map((a) => a.error).join(" | ").slice(0, 300), ms: Date.now() - started });
    return json({ error: "The AI engines did not answer in time. Please try again in a minute." }, 502);
  }

  // Analyse every answer in one call.
  const payload = {
    brand, type: kind, focus, website: domain || "not given",
    answers: ok.map((a) => ({ id: a.id, engine: a.label, question: a.question, answer: a.text.slice(0, 2500), sources: a.sources.map((s) => s.url).slice(0, 6) })),
  };
  let judged: { answers?: Judged[]; described_as?: string; summary?: string; fixes?: Array<Record<string, string>> } = {};
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": claudeKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 6000, system: ANALYST_SYSTEM, output_config: { effort: "low" },
        messages: [{ role: "user", content: JSON.stringify(payload) }] }),
      signal: AbortSignal.timeout(60_000),
    });
    if (r.ok) {
      const d = await r.json();
      judged = extractJson((d.content || []).map((c: { text?: string }) => c.text || "").join("")) as typeof judged;
    }
  } catch { /* fall back to the literal check below */ }

  const rows = ok.map((a) => {
    const j = (judged.answers || []).find((x) => Number(x?.id) === a.id) || {} as Partial<Judged>;
    // In discovery answers a literal hit means AI named the brand unprompted. In brand questions the
    // name is in the question, so only the judge decides whether AI actually knew the brand.
    const lit = a.qtype === "discovery" && literalMention(brand, a.text, domain);
    const mentioned = !!j.mentioned || lit;
    const rank = Number.isFinite(Number(j.rank)) && Number(j.rank) > 0 ? Math.round(Number(j.rank)) : null;
    const sentiment = ["positive", "neutral", "negative"].includes(String(j.sentiment)) ? String(j.sentiment) : (mentioned ? "neutral" : "none");
    const issues = Array.isArray(j.issues) ? j.issues.slice(0, 2).map((x) => str(x, 200)) : [];
    const competitors = Array.isArray(j.competitors) ? j.competitors.slice(0, 6).map((x) => str(x, 80)).filter((c) => c && !literalMention(brand, c, "")) : [];
    const cited = !!domain && a.sources.some((s) => domainOf(s.url) === domain || domainOf(s.url).endsWith("." + domain));
    const full: Judged = { id: a.id, mentioned, recommended: mentioned && !!j.recommended, rank: mentioned ? rank : null, sentiment: mentioned ? sentiment : "none", issues, competitors };
    return {
      engine: a.engine, label: a.label, question: a.question, qtype: a.qtype,
      mentioned, recommended: full.recommended, rank: full.rank, sentiment: full.sentiment, cited_own_site: cited,
      issues, competitors, answer: a.text.slice(0, 1800), sources: a.sources.slice(0, 6),
      score: scoreAnswer(full, cited),
    };
  });

  const score = Math.round(rows.reduce((s, r) => s + r.score, 0) / rows.length);
  const tally = new Map<string, { name: string; n: number }>();
  for (const r of rows) for (const c of r.competitors) {
    const k = normName(c); if (!k) continue;
    const t = tally.get(k) || { name: c, n: 0 }; t.n++; tally.set(k, t);
  }
  const competitors = [...tally.values()].sort((a, b) => b.n - a.n).slice(0, 6).map((t) => ({ name: t.name, mentions: t.n }));
  const sourceTally = new Map<string, number>();
  for (const r of rows) for (const s of r.sources) { const d = domainOf(s.url); if (d) sourceTally.set(d, (sourceTally.get(d) || 0) + 1); }
  const top_sources = [...sourceTally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([domain, n]) => ({ domain, n }));
  const mentionedCount = rows.filter((r) => r.mentioned).length;
  const discovery = rows.filter((r) => r.qtype === "discovery");

  const out = {
    brand, kind, focus, website: domain,
    score, band: band(score),
    engines: engines.map((e) => ({ id: e.id, label: e.label, answered: rows.some((r) => r.engine === e.id) })),
    stats: {
      answers: rows.length, mentioned: mentionedCount,
      discovery_mentioned: discovery.filter((r) => r.mentioned).length, discovery_total: discovery.length,
      recommended: rows.filter((r) => r.recommended).length,
      cited_own_site: rows.filter((r) => r.cited_own_site).length,
    },
    described_as: str(judged.described_as, 300) || (mentionedCount ? "" : "AI assistants could not say who this is."),
    summary: str(judged.summary, 500),
    competitors, top_sources,
    fixes: (Array.isArray(judged.fixes) ? judged.fixes : []).slice(0, 5).map((f) => ({ title: str(f?.title, 90), why: str(f?.why, 300), how: str(f?.how, 400) })).filter((f) => f.title),
    results: rows,
    checked_at: new Date().toISOString(),
  };

  logEvent({
    ip_hash: ip, brand, kind, focus, website: domain, engines: engines.map((e) => e.id),
    score, mentioned: mentionedCount, answers: rows.length, ms: Date.now() - started,
    engine_errors: [
      ...answers.filter((a) => a.error).map((a) => `${a.engine}: ${a.error}`),
      ...answers.filter((a) => a.search_errors?.length).map((a) => `${a.engine} search: ${a.search_errors!.join(",")}`),
    ].slice(0, 6),
  });
  await recordUsage(pro, "aivis");
  return json(out);
});
