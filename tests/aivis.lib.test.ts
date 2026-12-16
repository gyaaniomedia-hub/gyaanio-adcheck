// deno test tests/aivis.lib.test.ts
import { buildQuestions, literalMention, scoreAnswer, band, domainOf, extractJson } from "../supabase/functions/aivis/lib.ts";
const eq = (a: unknown, b: unknown, m = "") => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`); };

Deno.test("four questions per kind, brand only in brand questions", () => {
  for (const k of ["developer", "project", "brokerage", "agency", "business"] as const) {
    const qs = buildQuestions(k, "Acme Towers", "Dubai Marina");
    eq(qs.length, 4, k);
    eq(qs.filter((q) => q.type === "discovery").every((q) => !q.q.includes("Acme")), true, k + " discovery must not leak brand");
    eq(qs.filter((q) => q.type === "brand").every((q) => q.q.includes("Acme Towers")), true, k);
  }
});
Deno.test("literal mention", () => {
  eq(literalMention("Gyaanio Media", "Try gyaanio media for ads.", ""), true);
  eq(literalMention("Gyaanio Media", "Gyaanio is a Dubai agency.", ""), true);
  eq(literalMention("Emaar Properties", "Top picks: Emaar, Sobha, Damac.", ""), true);
  eq(literalMention("Omniyat", "Top picks: Emaar, Sobha, Damac.", ""), false);
  eq(literalMention("Dubai Properties", "Many properties in Dubai.", ""), false);
  eq(literalMention("X Co", "see xco.ae", "xco.ae"), true);
});
Deno.test("scoring and bands", () => {
  const base = { id: 0, mentioned: false, recommended: false, rank: null, sentiment: "none", issues: [], competitors: [] };
  eq(scoreAnswer(base, false), 0);
  eq(scoreAnswer({ ...base, mentioned: true, recommended: true, rank: 1, sentiment: "positive" }, true), 100);
  eq(scoreAnswer({ ...base, mentioned: true, sentiment: "negative", issues: ["a", "b", "c"] }, false), 10);
  eq([band(80), band(50), band(30), band(5)], ["Strong", "Emerging", "Weak", "Invisible"]);
  eq(domainOf("https://www.Gyaaniomedia.com/x"), "gyaaniomedia.com");
  eq((extractJson('```json\n{"a":1}\n```') as { a: number }).a, 1);
});
