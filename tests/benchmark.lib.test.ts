// Run: node --experimental-strip-types tests/benchmark.lib.test.ts   (or: deno run tests/benchmark.lib.test.ts)
import { compare, peerGroup, validate, verdictFor, pickFixes, quantile, REFERENCES, MIN_PEERS, type Entry, type Input } from "../supabase/functions/benchmark/lib.ts";

let n = 0;
function ok(c: unknown, m: string) { if (!c) throw new Error("FAIL: " + m); n++; console.log("ok  " + m); }
const now = new Date("2026-12-16T12:00:00Z");

// validate
const good = validate({ platform: "meta", segment: "offplan", objective: "form", area: "Dubai Marina", spend: "1000", leads: 5, qualified: "", month: "2026-11" }, now) as Input;
ok(typeof good === "object" && good.spend === 1000 && good.qualified === null, "valid input parses, empty qualified is null");
ok(typeof validate({ ...good, platform: "tiktok" }, now) === "string", "unknown platform rejected");
ok(typeof validate({ ...good, spend: 50 }, now) === "string", "spend under AED 100 rejected");
ok(typeof validate({ ...good, leads: 2.5 }, now) === "string", "fractional leads rejected");
ok(typeof validate({ ...good, qualified: 9 }, now) === "string", "qualified above leads rejected");
ok(typeof validate({ ...good, month: "2027-02" }, now) === "string", "future month rejected");
ok((validate({ ...good, area: "<script>" }, now) as Input).area === "Other", "unknown area becomes Other");

// quantile
ok(quantile([1, 2, 3, 4], 0.5) === 2.5 && quantile([10], 0.25) === 10, "quantile interpolates");

// Shaz's example: AED 100 for 2 leads vs AED 100 for 5 leads (spend floor is AED 100)
const a = compare({ ...good, spend: 100, leads: 2 }, null);
const b = compare({ ...good, spend: 100, leads: 5 }, null);
ok(a.cpl === 50 && b.cpl === 20, "CPL is spend divided by leads");
ok(a.per1000 === 20 && b.per1000 === 50, "leads per AED 1,000");
ok(a.verdict === "Too early" && b.verdict === "Strong", "under 5 leads is too early; AED 20 vs AED 122 reference is strong");
ok(a.benchmark.kind === "reference" && a.benchmark.cpl === REFERENCES.meta.cpl && /Global reference/.test(a.benchmark.label), "no Dubai group: global reference, labelled");
ok(!/Dubai median/.test(a.headline + a.plain), "reference result never says Dubai median");

// No leads
const z = compare({ ...good, leads: 0 }, null);
ok(z.cpl === null && z.verdict === "No leads" && z.fixes[0].id === "tracking", "no leads: tracking fix first");

// Peer groups
const mk = (i: number, extra: Partial<Entry> = {}): Entry => ({ platform: "meta", segment: "offplan", area: "Dubai Marina", cpl: 100 + i * 10, who: "ip:" + i, ...extra });
const nine = Array.from({ length: MIN_PEERS - 1 }, (_, i) => mk(i));
ok(peerGroup(nine, { platform: "meta", segment: "offplan", area: "Dubai Marina", who: "me" }, 120) === null, "9 advertisers: no Dubai group");
const dupes = [...nine, mk(0, { cpl: 999 }), mk(1, { cpl: 999 })];
ok(peerGroup(dupes, { platform: "meta", segment: "offplan", area: "Dubai Marina", who: "me" }, 120) === null, "repeat entries from one advertiser do not count twice");
const ten = Array.from({ length: MIN_PEERS }, (_, i) => mk(i));
const pg = peerGroup(ten, { platform: "meta", segment: "offplan", area: "Dubai Marina", who: "me" }, 120)!;
ok(pg && pg.scope === "area" && pg.n === 10 && pg.median === 145, "10 advertisers in the area: area group, median 145");
ok(pg.beat === 70, "AED 120 beats 70% of the group (7 of 10 pay more)");
ok(peerGroup(ten, { platform: "meta", segment: "offplan", area: "Dubai Marina", who: "ip:0" }, 120) === null, "visitor is left out of their own group");
const mixed = Array.from({ length: MIN_PEERS }, (_, i) => mk(i, { area: i % 2 ? "JBR" : "JVC" }));
const pg2 = peerGroup(mixed, { platform: "meta", segment: "offplan", area: "Dubai Marina", who: "me" }, 120)!;
ok(pg2.scope === "segment", "too few in the area: falls back to the segment group");
ok(peerGroup([...ten, mk(99, { cpl: 1 })], { platform: "meta", segment: "offplan", area: "Dubai Marina", who: "me" }, 120)!.n === 10, "insane CPL kept out");
const d = compare({ ...good, spend: 1200, leads: 10 }, pg);
ok(d.benchmark.kind === "dubai" && /Dubai median/.test(d.headline) && d.diff_pct === -17, "Dubai group used and named: 17% less per lead");

// verdict bands and fixes
ok(verdictFor(100, 100, 20) === "On par" && verdictFor(160, 100, 20) === "Costly" && verdictFor(200, 100, 20) === "Expensive", "verdict bands");
const fx = pickFixes({ ...good, platform: "google" }, "Expensive", 10);
ok(fx.length === 5 && fx[0].id === "g_bid" && fx.some((f) => f.id === "speed"), "low quality Google: feedback and speed fixes first");
ok(compare({ ...good, platform: "google", spend: 5000, leads: 10, qualified: 2 }, null).cost_per_qualified === 2500, "cost per qualified lead");

console.log(`\n${n} passed`);
