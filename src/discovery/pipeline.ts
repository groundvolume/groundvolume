// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { canonicalKey } from "../d0/metrics";
import { QUESTION_WORDS_INTL } from "../d0/expand";
import { isValidKeyword, normaliseKeyword } from "../keywords";

export type RejectReason = "empty" | "too_long" | "same_as_seed" | "url_like" | "no_letters" | "gibberish" | "blocklisted";

export interface Classified {
  phrase: string;
  canonicalKey: string;
  isQuestion: boolean;
  /** Set when the phrase should be stored as filtered out, with the reason. */
  reject: RejectReason | null;
}

const ENGLISH_QUESTION = /^(who|what|when|where|why|how|can|is|are|does|do|should|will|which|was|were|did)\b/;

/** Language-aware question detection. English by pattern; other languages by the (unreviewed) prefix lists or a trailing "?". */
export function isQuestionPhrase(phrase: string, language = "en"): boolean {
  const p = normaliseKeyword(phrase);
  if (p.endsWith("?")) return true;
  if (language === "en") return ENGLISH_QUESTION.test(p);
  const words = QUESTION_WORDS_INTL[language];
  return !!words && words.some((w) => p === w || p.startsWith(`${w} `));
}

const URL_LIKE = /(https?:\/\/|www\.|\.[a-z]{2,}\/|[a-z0-9-]+\.(com|net|org|io|co|uk|de|fr|es|in)\b)/i;
const REPEATED_CHAR = /(.)\1{4,}/u;
const HAS_LETTER = /\p{L}/u;

export interface ClassifyContext {
  language: string;
  /** The seed that produced this phrase; the seed itself is not a new discovery. */
  seedPhrase?: string;
  /** Per-caller brand or competitor terms to drop. Matched as whole words or whole phrases, case-insensitive. */
  blocklist?: string[];
}

/**
 * Deterministic clean-and-filter step. Rejected phrases are returned with a reason so filtering is explainable.
 * Deliberately not here (design 5, later phases): language identification, profanity, intent, semantic filtering.
 */
export function classifyPhrase(raw: string, ctx: ClassifyContext): Classified {
  const phrase = normaliseKeyword(raw.replace(/<[^>]*>/g, " "));
  const key = canonicalKey(phrase);
  const base = { phrase, canonicalKey: key, isQuestion: isQuestionPhrase(phrase, ctx.language) };
  const reject = (reason: RejectReason): Classified => ({ ...base, reject: reason });

  if (!phrase || !key) return reject("empty");
  if (!isValidKeyword(phrase)) return reject("too_long");
  if (ctx.seedPhrase && canonicalKey(ctx.seedPhrase) === key) return reject("same_as_seed");
  if (URL_LIKE.test(phrase)) return reject("url_like");
  if (!HAS_LETTER.test(phrase)) return reject("no_letters");
  if (REPEATED_CHAR.test(phrase) || phrase.split(" ").some((t) => t.length > 30)) return reject("gibberish");
  if (ctx.blocklist && ctx.blocklist.length > 0) {
    const padded = ` ${phrase} `;
    for (const term of ctx.blocklist) {
      const t = normaliseKeyword(term);
      if (t && padded.includes(` ${t} `)) return reject("blocklisted");
    }
  }
  return { ...base, reject: null };
}

export interface Sighting {
  phrase: string;
  canonicalKey: string;
  isQuestion: boolean;
  reject: RejectReason | null;
  source: string;
  seedId: number | null;
  rank: number | null;
  relevance: number | null;
}

export interface AggregatedSighting {
  phrase: string;
  canonicalKey: string;
  isQuestion: boolean;
  reject: RejectReason | null;
  source: string;
  seedId: number | null;
  count: number;
  bestRank: number | null;
  maxRelevance: number | null;
}

/** Collapses repeated sightings of the same candidate from the same source and seed into one row. */
export class SightingAggregator {
  private map = new Map<string, AggregatedSighting>();

  add(s: Sighting): void {
    const id = `${s.canonicalKey}\u0000${s.source}\u0000${s.seedId ?? ""}`;
    const cur = this.map.get(id);
    if (!cur) {
      this.map.set(id, {
        phrase: s.phrase,
        canonicalKey: s.canonicalKey,
        isQuestion: s.isQuestion,
        reject: s.reject,
        source: s.source,
        seedId: s.seedId,
        count: 1,
        bestRank: s.rank,
        maxRelevance: s.relevance,
      });
      return;
    }
    cur.count++;
    if (s.rank !== null) cur.bestRank = cur.bestRank === null ? s.rank : Math.min(cur.bestRank, s.rank);
    if (s.relevance !== null) cur.maxRelevance = cur.maxRelevance === null ? s.relevance : Math.max(cur.maxRelevance, s.relevance);
  }

  get size(): number {
    return this.map.size;
  }

  /** Distinct canonical keys among accepted (not rejected) phrases. */
  acceptedKeys(): number {
    return new Set([...this.map.values()].filter((a) => !a.reject).map((a) => a.canonicalKey)).size;
  }

  drain(): AggregatedSighting[] {
    const out = [...this.map.values()];
    this.map.clear();
    return out;
  }
}
