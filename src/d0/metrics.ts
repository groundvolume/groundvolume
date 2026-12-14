// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { normaliseKeyword } from "../keywords";

const STOP = new Set(["a", "an", "the", "of", "for", "to", "in", "on", "and", "or", "is", "are", "be", "my", "your", "with", "at", "by"]);

/**
 * Crude canonical key for the pilot: lowercase, drop punctuation and stop words, naive
 * singularisation, sorted tokens. The real pipeline uses proper lemmatisation (design 5.3);
 * this is only good enough to estimate duplicate rates.
 */
export function canonicalKey(phrase: string): string {
  const tokens = normaliseKeyword(phrase)
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((t) => t && !STOP.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t));
  return tokens.sort().join(" ");
}

const QUESTION_START = /^(who|what|when|where|why|how|can|is|are|does|do|should|will|which|was|were|did)\b/;
export const isQuestion = (phrase: string) => QUESTION_START.test(normaliseKeyword(phrase));

export type Outcome = "ok" | "empty" | "malformed" | "http_error" | "blocked" | "network_error" | "robots_disallowed";

export interface RequestRecord {
  engine: string;
  seed: string;
  category: string;
  technique: string;
  query: string;
  outcome: Outcome;
  httpStatus: number | null;
  latencyMs: number | null;
  suggestions: string[];
  parseFailure?: string;
}

const pct = (arr: number[], p: number) => {
  if (arr.length === 0) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};

export interface EngineStats {
  engine: string;
  requests: number;
  outcomes: Record<string, number>;
  latencyMs: { p50: number | null; p95: number | null };
  suggestionsTotal: number;
  uniqueRaw: number;
  uniqueCanonical: number;
  /** share of suggestions removed by canonicalisation */
  duplicateRate: number | null;
  questionShare: number | null;
  avgSuggestionsPerOkRequest: number | null;
  /** new canonical keys per request, per technique */
  byTechnique: Record<string, { requests: number; avgSuggestions: number; newCanonicalPerRequest: number }>;
  /** new canonical keys in each consecutive block of 50 requests: shows saturation */
  saturation: number[];
  perSeedUnique: { mean: number | null; median: number | null; p10: number | null; p90: number | null };
  emptyBySeedCategory: Record<string, { requests: number; empty: number }>;
}

export function summariseEngine(engine: string, records: RequestRecord[]): EngineStats {
  const recs = records.filter((r) => r.engine === engine);
  const outcomes: Record<string, number> = {};
  for (const r of recs) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;

  const seen = new Set<string>();
  const rawSeen = new Set<string>();
  const perTech: Record<string, { requests: number; sug: number; fresh: number }> = {};
  const perSeed = new Map<string, Set<string>>();
  const saturation: number[] = [];
  let blockNew = 0;
  let suggestionsTotal = 0;
  let questions = 0;
  let okRequests = 0;
  const empties: Record<string, { requests: number; empty: number }> = {};

  recs.forEach((r, i) => {
    const t = (perTech[r.technique] ??= { requests: 0, sug: 0, fresh: 0 });
    t.requests++;
    const cat = (empties[r.category] ??= { requests: 0, empty: 0 });
    cat.requests++;
    if (r.outcome === "empty") cat.empty++;
    if (r.outcome === "ok") okRequests++;
    for (const s of r.suggestions) {
      suggestionsTotal++;
      t.sug++;
      rawSeen.add(normaliseKeyword(s));
      if (isQuestion(s)) questions++;
      const k = canonicalKey(s);
      if (!k) continue;
      (perSeed.get(r.seed) ?? perSeed.set(r.seed, new Set()).get(r.seed)!).add(k);
      if (!seen.has(k)) {
        seen.add(k);
        t.fresh++;
        blockNew++;
      }
    }
    if ((i + 1) % 50 === 0) {
      saturation.push(blockNew);
      blockNew = 0;
    }
  });
  if (recs.length % 50 !== 0) saturation.push(blockNew);

  const seedCounts = [...perSeed.values()].map((s) => s.size);
  const mean = seedCounts.length ? seedCounts.reduce((a, b) => a + b, 0) / seedCounts.length : null;
  const lat = recs.map((r) => r.latencyMs).filter((x): x is number => typeof x === "number");

  return {
    engine,
    requests: recs.length,
    outcomes,
    latencyMs: { p50: pct(lat, 50), p95: pct(lat, 95) },
    suggestionsTotal,
    uniqueRaw: rawSeen.size,
    uniqueCanonical: seen.size,
    duplicateRate: suggestionsTotal ? 1 - seen.size / suggestionsTotal : null,
    questionShare: suggestionsTotal ? questions / suggestionsTotal : null,
    avgSuggestionsPerOkRequest: okRequests ? suggestionsTotal / okRequests : null,
    byTechnique: Object.fromEntries(
      Object.entries(perTech).map(([k, v]) => [
        k,
        { requests: v.requests, avgSuggestions: v.requests ? v.sug / v.requests : 0, newCanonicalPerRequest: v.requests ? v.fresh / v.requests : 0 },
      ]),
    ),
    saturation,
    perSeedUnique: { mean, median: pct(seedCounts, 50), p10: pct(seedCounts, 10), p90: pct(seedCounts, 90) },
    emptyBySeedCategory: empties,
  };
}

/** Average per-seed Jaccard overlap of canonical sets between two engines. */
export function engineOverlap(records: RequestRecord[], a: string, b: string): number | null {
  const bySeed = (engine: string) => {
    const m = new Map<string, Set<string>>();
    for (const r of records) {
      if (r.engine !== engine) continue;
      const set = m.get(r.seed) ?? m.set(r.seed, new Set()).get(r.seed)!;
      for (const s of r.suggestions) {
        const k = canonicalKey(s);
        if (k) set.add(k);
      }
    }
    return m;
  };
  const A = bySeed(a);
  const B = bySeed(b);
  const scores: number[] = [];
  for (const [seed, sa] of A) {
    const sb = B.get(seed);
    if (!sb || sa.size === 0 || sb.size === 0) continue;
    let inter = 0;
    for (const k of sa) if (sb.has(k)) inter++;
    scores.push(inter / (sa.size + sb.size - inter));
  }
  return scores.length ? scores.reduce((x, y) => x + y, 0) / scores.length : null;
}
