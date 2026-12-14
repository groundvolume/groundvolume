// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { ENGINES } from "../d0/runner";
import type { ParseResult } from "../d0/parsers";
import type { LicenceClass } from "../providers/types";

export interface SuggestSource {
  /** Stored in sightings, requests and the shared cache. */
  id: string;
  host: string;
  tier: "A";
  /** Unofficial, keyless endpoints stay internal-only (design 2.1). */
  licenceClass: LicenceClass;
  /** Off by default: needs an explicit operator decision. */
  enabledByDefault: boolean;
  /** Why it is off by default, shown in the source health listing. */
  defaultDisabledReason: string | null;
  buildUrl(query: string, locale: { language: string; country: string }): string;
  parse(raw: string): ParseResult;
  /** A very common query that must return at least `canaryMin` suggestions; used to detect silent blocks. */
  canaryQuery: string;
  canaryMin: number;
}

const fromEngine = (engineId: keyof typeof ENGINES, id: string, enabledByDefault: boolean, reason: string | null): SuggestSource => {
  const e = ENGINES[engineId]!;
  return {
    id,
    host: e.host,
    tier: "A",
    licenceClass: "internal-only",
    enabledByDefault,
    defaultDisabledReason: reason,
    buildUrl: (q, l) => e.buildUrl(q, { phrase: q, language: l.language, country: l.country, category: "" }),
    parse: e.parse,
    canaryQuery: "weather",
    canaryMin: 5,
  };
};

/**
 * Registered sources. DuckDuckGo, Amazon and eBay are deliberately absent: their robots.txt says `Disallow: /`
 * (design 2.4). Bing is registered but off: Microsoft's terms on its suggest endpoint are unresolved.
 */
export const SOURCES: Record<string, SuggestSource> = {
  google_suggest: fromEngine("google", "google_suggest", true, null),
  youtube_suggest: fromEngine("youtube", "youtube_suggest", true, null),
  bing_suggest: fromEngine("bing", "bing_suggest", false, "Microsoft terms on the Bing suggest endpoint are unresolved (spec Q9 and discovery design 2.1); enable only after a deliberate decision"),
};

export const DEFAULT_SOURCES = Object.values(SOURCES)
  .filter((s) => s.enabledByDefault)
  .map((s) => s.id);
