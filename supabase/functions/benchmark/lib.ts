// Lead Cost Benchmark: pure logic, no network or database access, so it can be unit tested.
// Run the tests with: node --experimental-strip-types tests/benchmark.lib.test.ts
//
// Honesty rules (Dec 2026, agreed with Shaz):
//  - A figure is called a "Dubai benchmark" only when it comes from Dubai campaigns
//    (Gyaanio managed campaigns loaded as seed rows, plus anonymous AdCheck entries).
//  - A Dubai peer group is shown only once it holds MIN_PEERS different advertisers, so nobody's
//    single campaign can be read back out of it.
//  - Until then the page compares with clearly labelled global references, never presented as Dubai.

export type Platform = "google" | "meta";
export type Segment = "offplan" | "ready" | "luxury" | "rental";
export type Objective = "form" | "website" | "whatsapp";

export const PLATFORMS: Platform[] = ["google", "meta"];
export const SEGMENTS: Segment[] = ["offplan", "ready", "luxury", "rental"];
export const OBJECTIVES: Objective[] = ["form", "website", "whatsapp"];
export const AREAS = [
  "Dubai Marina", "JBR", "Downtown Dubai", "Business Bay", "Palm Jumeirah", "Dubai Hills Estate", "JVC",
  "Dubai Creek Harbour", "Arabian Ranches", "MBR City", "Dubai South", "Emaar Beachfront", "Bluewaters",
  "Multiple areas", "Other",
];

export const PLATFORM_LABEL: Record<Platform, string> = { google: "Google Ads", meta: "Meta (Facebook and Instagram)" };
export const SEGMENT_LABEL: Record<Segment, string> = {
  offplan: "Off plan", ready: "Ready to buy", luxury: "Luxury, AED 5M and above", rental: "Rentals",
};

export const MIN_PEERS = 10;          // different advertisers before a Dubai group is shown
export const CPL_SANE = [5, 25_000];   // AED; entries outside this are kept out of peer groups
export const AED_PER_USD = 3.6725;

// Global references. Not Dubai. Shown only when no Dubai group has enough peers.
export const REFERENCES: Record<Platform, { cpl: number; label: string; source: string; url: string }> = {
  google: {
    cpl: Math.round(102.51 * AED_PER_USD), // AED 376
    label: "Global reference: real estate search ads",
    source: "LocaliQ real estate search advertising benchmarks 2026: about 894 US campaigns, April 2025 to March 2026, average cost per lead USD 102.51",
    url: "https://localiq.com/blog/real-estate-advertising-benchmarks/",
  },
  meta: {
    cpl: Math.round(33.12 * AED_PER_USD), // AED 122
    label: "Global reference: real estate Facebook and Instagram leads",
    source: "Superads real estate cost per lead, all countries, median across campaigns, December 2025 to November 2026, USD 33.12",
    url: "https://www.superads.ai/facebook-ads-costs/cost-per-lead/real-estate",
  },
};

export type Entry = { platform: Platform; segment: Segment; area: string; cpl: number; who: string };

export type Peer = {
  scope: "area" | "segment" | "platform";
  label: string;
  n: number;          // advertisers in the group
  median: number;
  p25: number;
  p75: number;
  beat: number | null; // % of the group paying more per lead than this result
};

const round = (n: number, d = 0) => { const f = 10 ** d; return Math.round(n * f) / f; };

export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** One value per advertiser (their latest entry comes first in the list), sane values only. */
export function dedupe(entries: Entry[]): Entry[] {
  const seen = new Set<string>();
  const out: Entry[] = [];
  for (const e of entries) {
    if (!(e.cpl >= CPL_SANE[0] && e.cpl <= CPL_SANE[1])) continue;
    const k = e.who + "|" + e.platform + "|" + e.segment;
    if (seen.has(k)) continue;
    seen.add(k); out.push(e);
  }
  return out;
}

/**
 * Most specific Dubai peer group with at least MIN_PEERS advertisers:
 * same platform, segment and area, then same platform and segment, then same platform.
 * `entries` must be newest first. `self` is left out so a visitor is never compared with themselves.
 */
export function peerGroup(entries: Entry[], q: { platform: Platform; segment: Segment; area: string; who: string }, cpl: number | null): Peer | null {
  const pool = dedupe(entries.filter((e) => e.platform === q.platform && e.who !== q.who));
  const tries: Array<[Peer["scope"], (e: Entry) => boolean, string]> = [
    ["area", (e) => e.segment === q.segment && e.area === q.area && !/^(Other|Multiple areas)$/.test(q.area), `${SEGMENT_LABEL[q.segment]} in ${q.area}`],
    ["segment", (e) => e.segment === q.segment, `${SEGMENT_LABEL[q.segment]}, all Dubai`],
    ["platform", () => true, "All Dubai real estate"],
  ];
  for (const [scope, fn, label] of tries) {
    const group = pool.filter(fn);
    const advertisers = new Set(group.map((e) => e.who)).size;
    if (advertisers < MIN_PEERS) continue;
    const vals = group.map((e) => e.cpl).sort((a, b) => a - b);
    return {
      scope, label: `${PLATFORM_LABEL[q.platform]}, ${label}`, n: advertisers,
      median: round(quantile(vals, 0.5)), p25: round(quantile(vals, 0.25)), p75: round(quantile(vals, 0.75)),
      beat: cpl == null ? 0 : round((vals.filter((v) => v > cpl).length / vals.length) * 100),
    };
  }
  return null;
}

export type Input = {
  platform: Platform; segment: Segment; objective: Objective; area: string;
  spend: number; leads: number; qualified: number | null; month: string; // YYYY-MM
};

export function validate(b: Record<string, unknown>, now = new Date()): Input | string {
  const platform = String(b.platform || "") as Platform;
  const segment = String(b.segment || "") as Segment;
  const objective = (String(b.objective || "form") as Objective);
  const area = AREAS.includes(String(b.area)) ? String(b.area) : "Other";
  const spend = Number(b.spend), leads = Number(b.leads);
  const qRaw = b.qualified;
  const qualified = qRaw === "" || qRaw == null ? null : Number(qRaw);
  const month = String(b.month || "");
  if (!PLATFORMS.includes(platform)) return "Choose Google Ads or Meta.";
  if (!SEGMENTS.includes(segment)) return "Choose what you were advertising.";
  if (!OBJECTIVES.includes(objective)) return "Choose how leads reached you.";
  if (!Number.isFinite(spend) || spend < 100) return "Enter what you spent in AED, at least AED 100.";
  if (spend > 10_000_000) return "That spend looks too high. Enter one campaign's or one month's spend in AED.";
  if (!Number.isInteger(leads) || leads < 0) return "Enter the number of leads as a whole number.";
  if (leads > 100_000) return "That lead count looks too high.";
  if (qualified != null && (!Number.isInteger(qualified) || qualified < 0 || qualified > leads)) return "Qualified leads must be a whole number, no more than your total leads.";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return "Choose the month.";
  const m = new Date(month + "-01T00:00:00Z");
  const min = new Date(Date.UTC(now.getUTCFullYear() - 2, now.getUTCMonth(), 1));
  if (m > now || m < min) return "Choose a month within the last two years.";
  return { platform, segment, objective, area, spend: round(spend, 2), leads, qualified, month };
}

export type Verdict = "Strong" | "On par" | "Costly" | "Expensive" | "No leads" | "Too early";

export function verdictFor(cpl: number | null, bench: number, leads: number): Verdict {
  if (cpl == null) return "No leads";
  if (leads < 5) return "Too early";
  const r = cpl / bench;
  if (r <= 0.8) return "Strong";
  if (r <= 1.2) return "On par";
  if (r <= 1.75) return "Costly";
  return "Expensive";
}

export type Fix = { id: string; title: string; why: string; how: string };

const FIXES: Record<string, Fix> = {
  tracking: { id: "tracking", title: "Check your tracking before you change anything else", why: "Zero or very few recorded leads after real spend is most often a tracking problem, not an ads problem.", how: "Submit a test enquiry yourself and confirm it appears in Ads Manager or Google Ads as a conversion. Count WhatsApp clicks and calls as conversions too, not only form fills." },
  small: { id: "small", title: "Give it enough data before you judge it", why: "Below about 10 leads, cost per lead swings a lot from week to week, so one good or bad week can mislead you.", how: "Hold the setup steady until you have at least 10 to 15 leads, then compare again here. Change one thing at a time." },
  g_match: { id: "g_match", title: "Cut broad match and add negative keywords", why: "Broad match in Dubai property pulls in renters, job seekers and people searching for cheap studios. You pay for every one of those clicks.", how: "Move budget to phrase and exact match on project, developer and area names. Add negatives such as rent, rental, jobs, salary, course, cheap, free and the names of areas you do not sell." },
  g_lp: { id: "g_lp", title: "Make the landing page match the search", why: "A buyer who searches a project name and lands on a general home page leaves. Each lost visitor raises your cost per lead.", how: "One page per project or area, starting price and DLD permit above the fold, a form of four fields or fewer, and a WhatsApp button. Aim for a mobile load under 3 seconds." },
  g_bid: { id: "g_bid", title: "Teach Google which leads become buyers", why: "Smart Bidding chases whatever you count as a conversion. If every junk form counts, it finds more junk.", how: "Import qualified leads and viewings back into Google Ads (offline conversion import or enhanced conversions for leads), then bid on those." },
  g_geo: { id: "g_geo", title: "Choose your locations on purpose", why: "Location settings decide whether you reach buyers in Dubai, overseas investors, or both. The default reaches people who only show interest in Dubai, from anywhere.", how: "Run Dubai residents and overseas investors as separate campaigns, each with its own budget, language and message." },
  m_form: { id: "m_form", title: "Switch to a higher intent lead form", why: "Cheap Meta leads that never answer the phone are not cheap. The default form makes it too easy to tap submit by accident.", how: "Use the Higher intent form type and add 2 or 3 qualifying questions: budget range, when they plan to buy, cash or mortgage." },
  m_creative: { id: "m_creative", title: "Refresh creative every two to three weeks", why: "Dubai property audiences see a lot of ads. When the same creative runs for weeks, frequency rises and cost per lead climbs.", how: "Keep 3 to 5 ads live: a short walkthrough video, a payment plan graphic and a lifestyle shot. Put the hook in the first 3 seconds, and run English and Arabic versions." },
  m_audience: { id: "m_audience", title: "Go broader on audience and let the creative target", why: "Stacked narrow interests such as luxury, investment and real estate are small and expensive in the UAE.", how: "Test Advantage+ audience, or broad targeting with location and language, against your interest set. Exclude people who are already leads." },
  m_capi: { id: "m_capi", title: "Send lead quality back to Meta", why: "Meta optimises for whatever you count as a result. Without feedback it keeps bringing the cheapest form fillers.", how: "Connect your CRM through the Conversions API and mark leads as qualified or viewing booked, then optimise the campaign for those events." },
  speed: { id: "speed", title: "Call every lead within 5 minutes", why: "When few leads qualify, the cause is often slow follow up, not the ad. Interest drops fast after the first few minutes.", how: "Send an instant WhatsApp reply, assign leads automatically and track time to first call. Leads not reached in 5 minutes go to a second agent." },
  compliance: { id: "compliance", title: "Show the DLD permit and a real starting price", why: "Ads without a permit risk being taken down, and ads without a price attract people who cannot afford the unit.", how: "Run each ad through AdCheck before it goes live: it checks the permit, price, payment plan and banned claims." },
  scale: { id: "scale", title: "You are ahead: scale carefully", why: "A strong cost per lead can slip quickly if you double the budget overnight.", how: "Raise budget by 20 to 30 percent every 3 to 4 days, and keep watching the cost per qualified lead, not just cost per lead." },
};

/** Up to 5 fixes, most important first, chosen from the result. Rule based on purpose: same input, same advice. */
export function pickFixes(inp: Input, verdict: Verdict, qualifiedRate: number | null): Fix[] {
  const ids: string[] = [];
  const g = inp.platform === "google";
  if (verdict === "No leads") ids.push("tracking");
  if (verdict === "Too early") ids.push("small");
  const lowQuality = qualifiedRate != null && qualifiedRate < 25;
  if (lowQuality) ids.push(g ? "g_bid" : "m_form", "speed");
  if (verdict === "Expensive" || verdict === "Costly" || verdict === "No leads") {
    ids.push(...(g ? ["g_match", "g_lp", "g_bid", "g_geo"] : ["m_creative", "m_audience", "m_form", "m_capi"]));
  }
  if (verdict === "Strong" || verdict === "On par") {
    if (!lowQuality) ids.push(verdict === "Strong" ? "scale" : g ? "g_lp" : "m_creative");
    ids.push(g ? "g_bid" : "m_capi", g ? "g_geo" : "m_audience");
  }
  if (verdict === "Too early") ids.push(...(g ? ["g_match", "g_lp"] : ["m_form", "m_creative"]));
  ids.push("compliance");
  return [...new Set(ids)].slice(0, 5).map((id) => FIXES[id]);
}

export function fmtAed(n: number): string {
  return "AED " + (n >= 100 ? Math.round(n).toLocaleString("en-US") : round(n, 2).toLocaleString("en-US"));
}

/** Builds the full result shown on the page from the input and the Dubai peer group (or null). */
export function compare(inp: Input, peer: Peer | null) {
  const cpl = inp.leads > 0 ? round(inp.spend / inp.leads, 2) : null;
  const ref = REFERENCES[inp.platform];
  const benchCpl = peer ? peer.median : ref.cpl;
  const verdict = verdictFor(cpl, benchCpl, inp.leads);
  const per1000 = round((inp.leads / inp.spend) * 1000, 1);
  const benchPer1000 = round(1000 / benchCpl, 1);
  const qualifiedRate = inp.qualified != null && inp.leads > 0 ? round((inp.qualified / inp.leads) * 100) : null;
  const cpql = inp.qualified ? round(inp.spend / inp.qualified, 2) : null;
  const diffPct = cpl == null ? null : round((cpl / benchCpl - 1) * 100);
  const against = peer ? `the Dubai median (${peer.label})` : "the global reference";

  let headline: string;
  if (cpl == null) headline = `You spent ${fmtAed(inp.spend)} and recorded no leads.`;
  else if (diffPct != null && Math.abs(diffPct) < 5) headline = `You pay about the same per lead as ${against}.`;
  else headline = `You pay ${Math.abs(diffPct!)}% ${diffPct! > 0 ? "more" : "less"} per lead than ${against}.`;

  const plain = cpl == null
    ? `At ${against}, the same ${fmtAed(inp.spend)} would bring about ${round(inp.spend / benchCpl, 1)} leads.`
    : `For every AED 1,000 you get ${per1000} leads. At ${peer ? "the Dubai median" : "the global reference"}, AED 1,000 brings about ${benchPer1000}.`;

  return {
    input: inp,
    cpl, per1000, qualified_rate: qualifiedRate, cost_per_qualified: cpql,
    verdict, diff_pct: diffPct, headline, plain,
    benchmark: peer
      ? { kind: "dubai", cpl: peer.median, p25: peer.p25, p75: peer.p75, n: peer.n, beat: peer.beat, label: peer.label, per1000: benchPer1000 }
      : { kind: "reference", cpl: ref.cpl, label: ref.label, source: ref.source, url: ref.url, per1000: benchPer1000 },
    fixes: pickFixes(inp, verdict, qualifiedRate),
  };
}
