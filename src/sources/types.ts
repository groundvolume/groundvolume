// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
/** One query's performance on one of the caller's own sites over a window. */
export interface SiteQueryRow {
  query: string;
  impressions: number;
  clicks: number;
  /** Average position, 1 = top. null when the source did not report it. */
  position: number | null;
}

/** One query's performance on one page of the caller's own site. */
export interface SiteQueryPageRow extends SiteQueryRow {
  /** The page URL that appeared in the results for this query. */
  page: string;
}

export interface SiteQuerySource {
  /** Stored in site_queries.source, e.g. "gsc" or "bing_own". */
  readonly name: string;
  /** Inclusive dates, YYYY-MM-DD. */
  fetchQueries(siteUrl: string, window: { startDate: string; endDate: string }): Promise<SiteQueryRow[]>;
  /** Optional: the same data split by the page that ranked, so a query can be traced to a URL. Sources without it simply have no page data. */
  fetchQueryPages?(siteUrl: string, window: { startDate: string; endDate: string }): Promise<SiteQueryPageRow[]>;
}
