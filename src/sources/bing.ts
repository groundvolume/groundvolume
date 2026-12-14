// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { ProviderAuthError, ProviderError } from "../providers/types";
import type { SiteQueryRow, SiteQuerySource } from "./types";

const BASE = "https://ssl.bing.com/webmaster/api.svc/json";
const DATE_PATTERN = /\/Date\((-?\d+)(?:[+-]\d{4})?\)\//;

export interface BingOwnSiteConfig {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Bing serialises dates as /Date(1700000000000)/ or /Date(1700000000000-0800)/. */
export function parseBingDate(raw: unknown): Date | null {
  if (typeof raw !== "string") return null;
  const m = raw.match(DATE_PATTERN);
  return m && m[1] ? new Date(Number(m[1])) : null;
}

/**
 * Query performance for sites YOU own, from Bing Webmaster Tools (`GetQueryStats`).
 *
 * This is your own-site data, authorised by your own API key. It is deliberately NOT the
 * Bing-wide keyword research endpoints (GetKeyword, GetKeywordStats, GetRelatedKeywords):
 * Microsoft's terms on storing and pooling those are unresolved (spec launch gate G-Q9).
 *
 * The response shape follows Microsoft's JSON samples but has not been confirmed with a live
 * key in this project. Check the first real sync.
 */
export class BingOwnSiteSource implements SiteQuerySource {
  readonly name = "bing_own";
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private cfg: BingOwnSiteConfig) {
    if (!cfg.apiKey) throw new ProviderAuthError(this.name, "Bing Webmaster API key is not set");
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.timeoutMs = cfg.timeoutMs ?? 30_000;
  }

  async fetchQueries(siteUrl: string, window: { startDate: string; endDate: string }): Promise<SiteQueryRow[]> {
    const url = `${BASE}/GetQueryStats?apikey=${encodeURIComponent(this.cfg.apiKey)}&siteUrl=${encodeURIComponent(siteUrl)}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw new ProviderError(this.name, `network error: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new ProviderAuthError(this.name, `Bing rejected the API key (HTTP ${res.status})`);
    }
    if (!res.ok) {
      // Bing reports bad keys and unverified sites as HTTP 400 with an ErrorCode body.
      const text = await res.text().catch(() => "");
      if (/InvalidApiKey|NotAuthorized|UserNotFound/i.test(text)) {
        throw new ProviderAuthError(this.name, `Bing rejected the request: ${text.slice(0, 120)}`);
      }
      throw new ProviderError(this.name, `HTTP ${res.status} ${text.slice(0, 120)}`, res.status);
    }
    const json: any = await res.json();
    const items: any[] = Array.isArray(json?.d) ? json.d : [];

    const from = new Date(`${window.startDate}T00:00:00Z`).getTime();
    const to = new Date(`${window.endDate}T23:59:59Z`).getTime();
    const agg = new Map<string, { impressions: number; clicks: number; posWeighted: number; posImpressions: number }>();
    for (const it of items) {
      const q = it?.Query;
      if (typeof q !== "string") continue;
      const d = parseBingDate(it.Date);
      if (d && (d.getTime() < from || d.getTime() > to)) continue; // outside the window
      const impressions = Number(it.Impressions) || 0;
      const clicks = Number(it.Clicks) || 0;
      const pos = typeof it.AvgImpressionPosition === "number" && it.AvgImpressionPosition > 0 ? it.AvgImpressionPosition : null;
      const cur = agg.get(q) ?? { impressions: 0, clicks: 0, posWeighted: 0, posImpressions: 0 };
      cur.impressions += impressions;
      cur.clicks += clicks;
      if (pos !== null && impressions > 0) {
        cur.posWeighted += pos * impressions;
        cur.posImpressions += impressions;
      }
      agg.set(q, cur);
    }
    return [...agg.entries()].map(([query, a]) => ({
      query,
      impressions: a.impressions,
      clicks: a.clicks,
      position: a.posImpressions > 0 ? a.posWeighted / a.posImpressions : null,
    }));
  }
}
