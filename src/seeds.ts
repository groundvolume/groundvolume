// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "./db";
import type { DiscoveryStore } from "./discovery/store";
import { isSendableKeyword, normaliseKeyword } from "./keywords";
import type { KeywordService } from "./service";
import { volumeCacheKey } from "./service";

/** Google Ads location codes for the countries discovery seeds can use. Anything else has no measured volume yet. */
const LOCATION_CODES: Record<string, number> = { us: 2840, gb: 2826, ca: 2124, au: 2036 };

export interface SeedSummary {
  id: number;
  phrase: string;
  language: string;
  country: string;
  /** Phrases discovery found for this seed. */
  discovered: number;
  /** Of those, how many have a measured volume. */
  measured: number;
}

export interface SeedPhrase {
  phrase: string;
  isQuestion: boolean;
  /** How many times discovery saw it and from how many sources: a rough sign of how real it is. */
  sightings: number;
  sources: number;
  /** Share of the seed's own words that the phrase contains (0 to 1): a cheap check for off-topic phrases. */
  overlap: number;
  /** Measured monthly searches (Google Ads), or null when it has not been measured. */
  volume: number | null;
  difficulty: number | null;
  volumeSource: string | null;
  volumeAsOf: string | null;
}

export class PaidLookupsOffError extends Error {
  constructor() {
    super("paid volume lookups are switched off on this server, so nothing can be measured");
    this.name = "PaidLookupsOffError";
  }
}

const STOP = new Set(["a", "an", "the", "of", "for", "to", "in", "on", "and", "or", "with", "is", "are", "that", "do", "does", "how", "what"]);
const stem = (w: string) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w);
const words = (s: string) => normaliseKeyword(s).split(/[^\p{L}\p{N}]+/u).filter((w) => w && !STOP.has(w)).map(stem);

/** Share of the seed's words present in the phrase. */
export function overlapOf(seed: string, phrase: string): number {
  const s = [...new Set(words(seed))];
  if (s.length === 0) return 0;
  const p = new Set(words(phrase));
  return Math.round((s.filter((w) => p.has(w)).length / s.length) * 100) / 100;
}

/**
 * What discovery found for each seed, joined to the measured volumes Groundvolume already holds. Reading is free; measuring
 * (a few cents for up to a thousand phrases) is a separate step that needs an explicit confirm.
 */
export class SeedService {
  constructor(private db: Db, private store: DiscoveryStore, private keywords: KeywordService | null, private now: () => Date = () => new Date()) {}

  private location(country: string): number | null {
    return LOCATION_CODES[country.toLowerCase()] ?? null;
  }

  private async candidateRows(caller: string, seedId: number) {
    return this.db.query<{ phrase: string; is_question: boolean; sightings: string; sources: string }>(
      `SELECT c.phrase, c.is_question, SUM(s.count) AS sightings, COUNT(DISTINCT s.source) AS sources
       FROM candidate_sightings s JOIN candidates c ON c.id = s.candidate_id
       WHERE s.seed_id = $1 AND (c.owner_caller = $2 OR c.visibility = 'shared')
       GROUP BY c.id, c.phrase, c.is_question`,
      [seedId, caller],
    );
  }

  private async volumes(phrases: string[], language: string, country: string) {
    const loc = this.location(country);
    const out = new Map<string, { volume: number | null; difficulty: number | null; source: string; asOf: string }>();
    if (loc === null) return out;
    const keyOf = new Map(phrases.map((p) => [volumeCacheKey(loc, language, p), p]));
    const keys = [...keyOf.keys()];
    const nowMs = this.now().getTime();
    for (let i = 0; i < keys.length; i += 500) {
      const rows = await this.db.query<any>("SELECT cache_key, search_volume, difficulty, source, fetched_at, ttl_days FROM keyword_cache WHERE cache_key = ANY($1::text[])", [keys.slice(i, i + 500)]);
      for (const r of rows) {
        if (new Date(r.fetched_at).getTime() + Number(r.ttl_days) * 86_400_000 <= nowMs) continue;
        const p = keyOf.get(r.cache_key);
        if (p) out.set(p, { volume: r.search_volume === null ? null : Number(r.search_volume), difficulty: r.difficulty === null ? null : Number(r.difficulty), source: r.source, asOf: new Date(r.fetched_at).toISOString() });
      }
    }
    return out;
  }

  async list(caller: string): Promise<SeedSummary[]> {
    const seeds = await this.store.listSeeds(caller);
    const out: SeedSummary[] = [];
    for (const s of seeds) {
      const rows = await this.candidateRows(caller, s.id);
      const phrases = [...new Set(rows.map((r) => normaliseKeyword(r.phrase)))];
      const vols = await this.volumes(phrases, s.language, s.country);
      out.push({ id: s.id, phrase: s.phrase, language: s.language, country: s.country, discovered: phrases.length, measured: [...vols.values()].filter((v) => v.volume !== null).length });
    }
    return out;
  }

  /** Discovered phrases for one seed with their measured volumes. Null when the seed is not the caller's. */
  async phrases(
    caller: string,
    seedId: number,
    o: { minVolume?: number; includeUnmeasured?: boolean; q?: string; minOverlap?: number; sort?: "volume" | "sightings"; limit?: number; offset?: number },
  ): Promise<{ seed: { id: number; phrase: string; country: string; language: string }; rows: SeedPhrase[]; hasMore: boolean } | null> {
    const seed = (await this.store.listSeeds(caller)).find((s) => s.id === seedId);
    if (!seed) return null;
    const raw = await this.candidateRows(caller, seedId);
    const merged = new Map<string, { isQuestion: boolean; sightings: number; sources: number }>();
    for (const r of raw) {
      const p = normaliseKeyword(r.phrase);
      const cur = merged.get(p) ?? { isQuestion: r.is_question, sightings: 0, sources: 0 };
      cur.sightings += Number(r.sightings);
      cur.sources = Math.max(cur.sources, Number(r.sources));
      merged.set(p, cur);
    }
    const vols = await this.volumes([...merged.keys()], seed.language, seed.country);
    const needle = o.q ? normaliseKeyword(o.q) : "";
    let rows: SeedPhrase[] = [...merged.entries()].map(([phrase, m]) => {
      const v = vols.get(phrase);
      return { phrase, isQuestion: m.isQuestion, sightings: m.sightings, sources: m.sources, overlap: overlapOf(seed.phrase, phrase), volume: v?.volume ?? null, difficulty: v?.difficulty ?? null, volumeSource: v && v.volume !== null ? v.source : null, volumeAsOf: v && v.volume !== null ? v.asOf : null };
    });
    rows = rows.filter((r) => (o.includeUnmeasured || r.volume !== null) && (o.minVolume === undefined || (r.volume ?? 0) >= o.minVolume) && (!needle || r.phrase.includes(needle)) && (o.minOverlap === undefined || r.overlap >= o.minOverlap));
    rows.sort(o.sort === "sightings" ? (a, b) => b.sightings - a.sightings || a.phrase.localeCompare(b.phrase) : (a, b) => (b.volume ?? -1) - (a.volume ?? -1) || b.sightings - a.sightings || a.phrase.localeCompare(b.phrase));
    const limit = Math.min(Math.max(o.limit ?? 100, 1), 500);
    const offset = Math.max(o.offset ?? 0, 0);
    return { seed: { id: seed.id, phrase: seed.phrase, country: seed.country, language: seed.language }, rows: rows.slice(offset, offset + limit), hasMore: rows.length > offset + limit };
  }

  /**
   * Measures discovered phrases that have no volume yet. Without confirm this is a preview that shows the cost and spends
   * nothing. Spending goes through the same budget check and ledger as every other paid lookup.
   */
  async measure(caller: string, seedIds: number[], o: { limit?: number; confirm?: boolean } = {}) {
    if (!this.keywords) throw new PaidLookupsOffError();
    const limit = Math.min(Math.max(o.limit ?? 1000, 1), 1000);
    const seeds = (await this.store.listSeeds(caller)).filter((s) => seedIds.length === 0 || seedIds.includes(s.id));
    const byLocation = new Map<string, { language: string; location: number; phrases: Set<string> }>();
    for (const s of seeds) {
      const loc = this.location(s.country);
      if (loc === null) continue;
      const phrases = [...new Set((await this.candidateRows(caller, s.id)).map((r) => normaliseKeyword(r.phrase)).filter((p) => isSendableKeyword(p)))];
      const have = await this.volumes(phrases, s.language, s.country);
      const key = `${loc}:${s.language}`;
      const bucket = byLocation.get(key) ?? { language: s.language, location: loc, phrases: new Set<string>() };
      for (const p of phrases) if (!have.has(p)) bucket.phrases.add(p);
      byLocation.set(key, bucket);
    }
    let budget = limit;
    const plan = [...byLocation.values()].map((b) => ({ ...b, phrases: [...b.phrases].slice(0, Math.max(budget, 0)) })).map((b) => {
      budget -= b.phrases.length;
      return b;
    });
    const phrases = plan.flatMap((b) => b.phrases);
    let estimatedCostUsd = 0;
    let requests = 0;
    for (const b of plan) {
      if (b.phrases.length === 0) continue;
      const pv = await this.keywords.preview(b.phrases, { locationCode: b.location, languageCode: b.language });
      estimatedCostUsd += pv.estimatedCostUsd;
      requests += pv.requests;
    }
    estimatedCostUsd = Math.round(estimatedCostUsd * 1000) / 1000;
    const preview = { phrases: phrases.length, sample: phrases.slice(0, 8), requests, estimatedCostUsd, paidLookups: this.keywords.canBuy ? ("enabled" as const) : ("disabled" as const) };
    if (!o.confirm) return { mode: "preview" as const, preview };
    if (!this.keywords.canBuy) throw new PaidLookupsOffError();
    let measured = 0;
    let noData = 0;
    let costUsd = 0;
    for (const b of plan) {
      if (b.phrases.length === 0) continue;
      const out = await this.keywords.keywordMetrics(caller, b.phrases, { locationCode: b.location, languageCode: b.language, mode: "auto" });
      measured += out.results.filter((r) => r.status === "measured").length;
      noData += out.results.filter((r) => r.status === "no_data").length;
      costUsd += out.summary.costUsd;
    }
    return { mode: "measured" as const, preview, result: { measured, noData, costUsd: Math.round(costUsd * 1000) / 1000 } };
  }
}
