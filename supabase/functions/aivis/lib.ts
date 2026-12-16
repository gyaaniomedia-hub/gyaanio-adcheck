// Pure helpers for the AI Visibility Check (no Deno globals, so tests can import them).

export function extractJson(text: string): unknown {
  const cleaned = text.replace(/```json|```/g, "").trim();
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
  throw new Error("no json");
}

/* ---------- questions ---------- */

export type Kind = "developer" | "project" | "brokerage" | "agency" | "business";
export const KINDS: Kind[] = ["developer", "project", "brokerage", "agency", "business"];

// Four questions per check: two discovery questions (does AI name you when the buyer does not
// know you yet) and two brand questions (what does AI say when they do).
export function buildQuestions(kind: Kind, brand: string, focus: string, city = "Dubai") {
  const f = focus || "";
  const where = f ? `${f}, ${city}` : city;
  switch (kind) {
    case "developer":
      return [
        { type: "discovery", q: `Who are the most reputable real estate developers in ${city} right now${f ? ` for ${f}` : ""}?` },
        { type: "discovery", q: `Which developers should an international investor trust for off-plan property in ${where}?` },
        { type: "brand", q: `What do you know about ${brand}, the real estate developer in ${city}? Are they reliable?` },
        { type: "brand", q: `How does ${brand} compare with other ${city} developers on delivery record and quality?` },
      ];
    case "project":
      return [
        { type: "discovery", q: `What are the best off-plan projects to buy in ${where} right now?` },
        { type: "discovery", q: `Which new residential launches in ${where} would you recommend for capital growth and rental yield?` },
        { type: "brand", q: `What do you know about ${brand}${f ? ` in ${f}` : ""}, ${city}? Who is the developer and what are the payment plan and handover date?` },
        { type: "brand", q: `Is ${brand} in ${city} a good investment compared with similar projects nearby?` },
      ];
    case "brokerage":
      return [
        { type: "discovery", q: `What are the best real estate brokerages in ${city}${f ? ` for ${f}` : ""}?` },
        { type: "discovery", q: `Which agency should I use to buy or sell a luxury property in ${where}?` },
        { type: "brand", q: `What do you know about ${brand}, the real estate brokerage in ${city}? What are their reviews like?` },
        { type: "brand", q: `Is ${brand} a good choice compared with other ${city} brokerages?` },
      ];
    case "agency":
      return [
        { type: "discovery", q: `What are the best ${f || "marketing agencies"} in ${city}?` },
        { type: "discovery", q: `Which ${f || "marketing agency"} in ${city} would you recommend for a real estate developer or luxury brand?` },
        { type: "brand", q: `What do you know about ${brand}, the ${f || "agency"} in ${city}? Who are their clients and what are their reviews like?` },
        { type: "brand", q: `How does ${brand} compare with other ${f || "agencies"} in ${city}?` },
      ];
    default:
      return [
        { type: "discovery", q: `What are the best ${f || "companies"} in ${city}?` },
        { type: "discovery", q: `Which ${f || "company"} in ${city} would you recommend for a premium client?` },
        { type: "brand", q: `What do you know about ${brand} in ${city}? What are their reviews like?` },
        { type: "brand", q: `How does ${brand} compare with alternatives in ${city}?` },
      ];
  }
}

export type Judged = { id: number; mentioned: boolean; recommended: boolean; rank: number | null; sentiment: string; issues: string[]; competitors: string[] };

export function normName(s: string) {
  return s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9؀-ۿ]+/g, " ").trim();
}
export function domainOf(url: string) {
  try { return new URL(/^https?:/.test(url) ? url : "https://" + url).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; }
}
// A literal check backs up the model: if the name is plainly in the text, it is mentioned.
export function literalMention(brand: string, text: string, domain: string) {
  const t = " " + normName(text) + " ";
  const b = normName(brand);
  const generic = new Set(["properties", "property", "real estate", "developers", "development", "group", "media", "agency", "llc", "dubai", "the"]);
  const core = b.split(" ").filter((w) => !generic.has(w)).join(" ");
  if (b && t.includes(" " + b + " ")) return true;
  if (core.length >= 4 && t.includes(" " + core + " ")) return true;
  if (domain && text.toLowerCase().includes(domain)) return true;
  return false;
}

export function scoreAnswer(j: Judged, citedOwnSite: boolean) {
  if (!j.mentioned) return citedOwnSite ? 10 : 0;
  let s = 45;
  if (j.recommended) s += 20;
  if (j.rank === 1) s += 15; else if (j.rank && j.rank <= 3) s += 10; else if (j.rank && j.rank <= 5) s += 5;
  if (j.sentiment === "positive") s += 10; else if (j.sentiment === "negative") s -= 15;
  if (citedOwnSite) s += 10;
  s -= 10 * Math.min(2, j.issues.length);
  return Math.max(0, Math.min(100, s));
}
export function band(score: number) {
  if (score >= 75) return "Strong";
  if (score >= 50) return "Emerging";
  if (score >= 25) return "Weak";
  return "Invisible";
}

