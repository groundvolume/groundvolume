// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "./db";
import { normaliseKeyword } from "./keywords";
import { ProviderAuthError, ProviderError } from "./providers/types";
import type { SiteQueryPageRow, SiteQuerySource } from "./sources/types";

/** Search Console data lags about two to three days; Bing is similar. */
const DATA_LAG_DAYS = 3;
const INSERT_CHUNK = 500;

export class SourceNotConfiguredError extends Error {
  constructor(public source: string) {
    super(`source "${source}" is not configured on this server`);
    this.name = "SourceNotConfiguredError";
  }
}

export class InvalidSiteUrlError extends Error {
  constructor(url: string) {
    super(`invalid site_url "${url}": use https://example.com/ (with trailing slash) or sc-domain:example.com`);
    this.name = "InvalidSiteUrlError";
  }
}

export interface Property {
  id: number;
  siteUrl: string;
  useGsc: boolean;
  useBing: boolean;
  createdAt: string;
  sync: { source: string; status: string; message: string | null; rows: number; syncedAt: string }[];
}

/** What one of the caller's own sites knows about a query. Impressions are NOT search volume. */
export interface SiteSignal {
  source: string;
  siteUrl: string;
  impressions: number;
  clicks: number;
  position: number | null;
  periodStart: string;
  periodEnd: string;
  syncedAt: string;
}

export interface SyncResult {
  source: string;
  status: "ok" | "auth_failed" | "error";
  rows: number;
  message: string | null;
}

/** A query that already ranks on page one or two for the owner's site, with the page that ranks. */
export interface QuickWin {
  query: string;
  page: string | null;
  impressions: number;
  clicks: number;
  position: number;
  /** Extra clicks in the window if it reached the top three, assuming roughly a 10% click rate there. A rough guide, not a forecast. */
  upside: number;
}

export interface QueryRow {
  query: string;
  source: string;
  impressions: number;
  clicks: number;
  ctr: number;
  position: number | null;
  /** The page of the site with the most impressions for this query, when page data has synced. */
  page: string | null;
  periodStart: string;
  periodEnd: string;
}

export interface PageRow {
  page: string;
  impressions: number;
  clicks: number;
  ctr: number;
  position: number | null;
  queries: number;
  topQueries: { query: string; impressions: number }[];
}

export type QuerySort = "impressions" | "clicks" | "position";

const ctrOf = (clicks: number, impressions: number) => (impressions > 0 ? Math.round((clicks / impressions) * 10_000) / 10_000 : 0);

export type SiteSignalReader = (caller: string, keywords: string[]) => Promise<Map<string, SiteSignal[]>>;

const iso = (d: Date) => d.toISOString().slice(0, 10);
/** A `date` column comes back as a Date from Postgres and as a string elsewhere; either way, the day as YYYY-MM-DD. */
export const dayOf = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

export function validSiteUrl(u: string): boolean {
  return /^sc-domain:[a-z0-9.-]+\.[a-z]{2,}$/i.test(u) || /^https?:\/\/[^\s/]+(\/\S*)?$/i.test(u);
}

export class PropertyService {
  /** Called after every sync of a property, whoever started it (the scheduler, the dashboard, an API call). Failures here never affect the sync. */
  onSynced: ((caller: string, site: { id: number; siteUrl: string }, results: SyncResult[]) => void) | null = null;

  constructor(
    private db: Db,
    private sources: { gsc?: SiteQuerySource; bing_own?: SiteQuerySource },
    private now: () => Date = () => new Date(),
  ) {}

  availableSources(): string[] {
    return Object.entries(this.sources).filter(([, v]) => v).map(([k]) => k);
  }

  async register(caller: string, siteUrl: string, use: { gsc: boolean; bing: boolean }): Promise<Property> {
    if (!validSiteUrl(siteUrl)) throw new InvalidSiteUrlError(siteUrl);
    if (use.gsc && !this.sources.gsc) throw new SourceNotConfiguredError("gsc");
    if (use.bing && !this.sources.bing_own) throw new SourceNotConfiguredError("bing_own");
    const rows = await this.db.query<{ id: string }>(
      `INSERT INTO properties (caller, site_url, use_gsc, use_bing) VALUES ($1,$2,$3,$4)
       ON CONFLICT (caller, site_url) DO UPDATE SET use_gsc = EXCLUDED.use_gsc, use_bing = EXCLUDED.use_bing
       RETURNING id`,
      [caller, siteUrl, use.gsc, use.bing],
    );
    return (await this.get(caller, Number(rows[0]!.id)))!;
  }

  async get(caller: string, id: number): Promise<Property | null> {
    return (await this.list(caller)).find((p) => p.id === id) ?? null;
  }

  async list(caller: string): Promise<Property[]> {
    const props = await this.db.query<any>("SELECT * FROM properties WHERE caller = $1 ORDER BY id", [caller]);
    if (props.length === 0) return [];
    const syncs = await this.db.query<any>(
      "SELECT * FROM property_sync WHERE property_id = ANY($1::bigint[])",
      [props.map((p) => p.id)],
    );
    return props.map((p) => ({
      id: Number(p.id),
      siteUrl: p.site_url,
      useGsc: p.use_gsc,
      useBing: p.use_bing,
      createdAt: new Date(p.created_at).toISOString(),
      sync: syncs
        .filter((s) => Number(s.property_id) === Number(p.id))
        .map((s) => ({ source: s.source, status: s.status, message: s.message, rows: Number(s.rows), syncedAt: new Date(s.synced_at).toISOString() })),
    }));
  }

  /** The queries a property gets the most impressions for. Impressions are demand evidence for this site, NOT search volume. */
  async topQueries(caller: string, id: number, limit = 50): Promise<{ query: string; source: string; impressions: number; clicks: number; position: number | null; periodStart: string; periodEnd: string }[] | null> {
    if (!(await this.get(caller, id))) return null;
    const rows = await this.db.query<any>(
      "SELECT query, source, impressions, clicks, position, period_start, period_end FROM site_queries WHERE property_id = $1 ORDER BY impressions DESC, clicks DESC, query LIMIT $2",
      [id, Math.min(Math.max(limit, 1), 200)],
    );
    return rows.map((r) => ({ query: r.query, source: r.source, impressions: Number(r.impressions), clicks: Number(r.clicks), position: r.position === null ? null : Number(r.position), periodStart: dayOf(r.period_start), periodEnd: dayOf(r.period_end) }));
  }

  /** A filtered, sorted, paginated view of a property's queries, each with the page that ranks. Returns null for a property that is not the caller's. */
  async queryRows(
    caller: string,
    id: number,
    o: { minImpressions?: number; positionMin?: number; positionMax?: number; q?: string; sort?: QuerySort; descending?: boolean; limit?: number; offset?: number },
  ): Promise<{ rows: QueryRow[]; hasMore: boolean } | null> {
    if (!(await this.get(caller, id))) return null;
    const limit = Math.min(Math.max(o.limit ?? 100, 1), 500);
    const where = ["s.property_id = $1", "s.impressions >= $2"];
    const params: unknown[] = [id, Math.max(o.minImpressions ?? 0, 0)];
    if (o.positionMin !== undefined) { params.push(o.positionMin); where.push(`s.position >= $${params.length}`); }
    if (o.positionMax !== undefined) { params.push(o.positionMax); where.push(`s.position <= $${params.length}`); }
    if (o.q) { params.push(`%${o.q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`); where.push(`s.query LIKE $${params.length}`); }
    const col = { impressions: "s.impressions", clicks: "s.clicks", position: "s.position" }[o.sort ?? "impressions"];
    const dir = o.descending === false ? "ASC" : "DESC";
    params.push(limit + 1, Math.max(o.offset ?? 0, 0));
    const rows = await this.db.query<any>(
      `SELECT s.query, s.source, s.impressions, s.clicks, s.position, s.period_start, s.period_end, tp.page
       FROM site_queries s
       LEFT JOIN LATERAL (SELECT p.page FROM site_query_pages p WHERE p.property_id = s.property_id AND p.query = s.query ORDER BY p.impressions DESC, p.clicks DESC, p.page LIMIT 1) tp ON true
       WHERE ${where.join(" AND ")}
       ORDER BY ${col} ${dir} NULLS LAST, s.query
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return {
      hasMore: rows.length > limit,
      rows: rows.slice(0, limit).map((r) => ({
        query: r.query,
        source: r.source,
        impressions: Number(r.impressions),
        clicks: Number(r.clicks),
        ctr: ctrOf(Number(r.clicks), Number(r.impressions)),
        position: r.position === null ? null : Math.round(Number(r.position) * 10) / 10,
        page: r.page ?? null,
        periodStart: dayOf(r.period_start),
        periodEnd: dayOf(r.period_end),
      })),
    };
  }

  /** The site's pages as seen in search: impressions, clicks, average position and their strongest queries. */
  async pageRows(
    caller: string,
    id: number,
    o: { minImpressions?: number; q?: string; sort?: "impressions" | "clicks" | "queries"; limit?: number; offset?: number },
  ): Promise<{ rows: PageRow[]; hasMore: boolean } | null> {
    if (!(await this.get(caller, id))) return null;
    const limit = Math.min(Math.max(o.limit ?? 100, 1), 500);
    const params: unknown[] = [id, Math.max(o.minImpressions ?? 0, 0)];
    let filter = "";
    if (o.q) { params.push(`%${o.q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`); filter = `AND lower(page) LIKE $${params.length}`; }
    const order = { impressions: "SUM(impressions)", clicks: "SUM(clicks)", queries: "COUNT(DISTINCT query)" }[o.sort ?? "impressions"];
    params.push(limit + 1, Math.max(o.offset ?? 0, 0));
    const rows = await this.db.query<any>(
      `SELECT page, SUM(impressions) AS impressions, SUM(clicks) AS clicks, COUNT(DISTINCT query) AS queries,
              CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) / SUM(impressions) END AS position
       FROM site_query_pages WHERE property_id = $1 ${filter}
       GROUP BY page HAVING SUM(impressions) >= $2
       ORDER BY ${order} DESC, page
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const shown = rows.slice(0, limit);
    const top = new Map<string, { query: string; impressions: number }[]>();
    if (shown.length > 0) {
      const qs = await this.db.query<any>("SELECT page, query, SUM(impressions) AS impressions FROM site_query_pages WHERE property_id = $1 AND page = ANY($2::text[]) GROUP BY page, query ORDER BY SUM(impressions) DESC, query", [id, shown.map((r) => r.page)]);
      for (const r of qs) {
        const list = top.get(r.page) ?? [];
        if (list.length < 3) list.push({ query: r.query, impressions: Number(r.impressions) });
        top.set(r.page, list);
      }
    }
    return {
      hasMore: rows.length > limit,
      rows: shown.map((r) => ({
        page: r.page,
        impressions: Number(r.impressions),
        clicks: Number(r.clicks),
        ctr: ctrOf(Number(r.clicks), Number(r.impressions)),
        position: r.position === null ? null : Math.round(Number(r.position) * 10) / 10,
        queries: Number(r.queries),
        topQueries: top.get(r.page) ?? [],
      })),
    };
  }

  /** Deletes the property and every row synced from it. Data must be removable on request. */
  async remove(caller: string, id: number): Promise<boolean> {
    const rows = await this.db.query("DELETE FROM properties WHERE caller = $1 AND id = $2 RETURNING id", [caller, id]);
    return rows.length > 0;
  }

  /**
   * Pulls query data for each enabled source. One source failing never blocks the other,
   * and a failed sync keeps the last good rows but records the failure where you can see it.
   */
  async sync(caller: string, id: number, days = 90): Promise<SyncResult[] | null> {
    const prop = await this.get(caller, id);
    if (!prop) return null;
    const end = new Date(this.now().getTime() - DATA_LAG_DAYS * 86_400_000);
    const start = new Date(end.getTime() - (days - 1) * 86_400_000);
    const window = { startDate: iso(start), endDate: iso(end) };

    const jobs: { name: "gsc" | "bing_own"; on: boolean }[] = [
      { name: "gsc", on: prop.useGsc },
      { name: "bing_own", on: prop.useBing },
    ];
    const results: SyncResult[] = [];
    for (const job of jobs) {
      if (!job.on) continue;
      const source = this.sources[job.name];
      if (!source) {
        results.push(await this.recordSync(id, job.name, "error", 0, "source not configured on this server"));
        continue;
      }
      try {
        const fetched = await source.fetchQueries(prop.siteUrl, window);
        const rows = await this.replaceRows(id, job.name, fetched, window);
        // Which page ranks for each query. A failure here never discards the query data that just synced.
        let note: string | null = null;
        if (source.fetchQueryPages) {
          try {
            await this.replacePages(id, job.name, await source.fetchQueryPages(prop.siteUrl, window), window);
          } catch (e) {
            if (!(e instanceof ProviderAuthError) && !(e instanceof ProviderError)) throw e;
            note = `queries synced; ranking pages unavailable: ${e.message}`;
          }
        }
        results.push(await this.recordSync(id, job.name, "ok", rows, note));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        const status = e instanceof ProviderAuthError ? "auth_failed" : "error";
        if (!(e instanceof ProviderAuthError) && !(e instanceof ProviderError)) throw e;
        results.push(await this.recordSync(id, job.name, status, 0, message));
      }
    }
    try {
      this.onSynced?.(caller, { id: prop.id, siteUrl: prop.siteUrl }, results);
    } catch {
      // a listener problem must not turn a good sync into an error
    }
    return results;
  }

  /** Properties with enabled sources that have not synced within the interval (or never). */
  async due(intervalMs: number): Promise<{ caller: string; id: number }[]> {
    const cutoff = new Date(this.now().getTime() - intervalMs).toISOString();
    const rows = await this.db.query<{ caller: string; id: string }>(
      `SELECT p.caller, p.id FROM properties p
       WHERE (p.use_gsc OR p.use_bing)
         AND NOT EXISTS (SELECT 1 FROM property_sync s WHERE s.property_id = p.id AND s.synced_at > $1)
       ORDER BY p.id`,
      [cutoff],
    );
    return rows.map((r) => ({ caller: r.caller, id: Number(r.id) }));
  }

  /** Queries sitting on page one or two (positions 4-20) with real impressions, with the page that ranks: the cheapest pages to improve. */
  async quickWins(caller: string, id: number, limit = 50, minImpressions = 10): Promise<QuickWin[] | null> {
    if (!(await this.get(caller, id))) return null;
    const rows = await this.db.query<any>(
      `SELECT query, impressions, clicks, position FROM site_queries
       WHERE property_id = $1 AND position >= 4 AND position <= 20 AND impressions >= $2
       ORDER BY impressions DESC, query LIMIT $3`,
      [id, minImpressions, Math.min(Math.max(limit, 1), 200)],
    );
    const pages = await this.topPages(id, rows.map((r) => r.query));
    return rows.map((r) => {
      const impressions = Number(r.impressions);
      const clicks = Number(r.clicks);
      return { query: r.query, page: pages.get(r.query) ?? null, impressions, clicks, position: Math.round(Number(r.position) * 10) / 10, upside: Math.max(0, Math.round(impressions * 0.1) - clicks) };
    });
  }

  /** The page with the most impressions for each query, across sources. */
  private async topPages(id: number, queries: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (queries.length === 0) return out;
    const rows = await this.db.query<{ query: string; page: string }>(
      `SELECT DISTINCT ON (query) query, page FROM site_query_pages
       WHERE property_id = $1 AND query = ANY($2::text[])
       ORDER BY query, impressions DESC, clicks DESC, page`,
      [id, queries],
    );
    for (const r of rows) out.set(r.query, r.page);
    return out;
  }

  private async recordSync(id: number, source: string, status: SyncResult["status"], rows: number, message: string | null): Promise<SyncResult> {
    await this.db.query(
      `INSERT INTO property_sync (property_id, source, status, message, rows, synced_at) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (property_id, source) DO UPDATE SET status = EXCLUDED.status, message = EXCLUDED.message, rows = EXCLUDED.rows, synced_at = EXCLUDED.synced_at`,
      [id, source, status, message, rows, this.now().toISOString()],
    );
    return { source, status, rows, message };
  }

  /** Upsert then delete anything not refreshed, so a crash mid-sync never leaves the property empty. */
  private async replaceRows(
    id: number,
    source: string,
    fetched: { query: string; impressions: number; clicks: number; position: number | null }[],
    window: { startDate: string; endDate: string },
  ): Promise<number> {
    // Different raw queries can normalise to the same key; combine them.
    const merged = new Map<string, { impressions: number; clicks: number; posWeighted: number; posImpressions: number }>();
    for (const r of fetched) {
      const q = normaliseKeyword(r.query);
      if (!q) continue;
      const cur = merged.get(q) ?? { impressions: 0, clicks: 0, posWeighted: 0, posImpressions: 0 };
      cur.impressions += r.impressions;
      cur.clicks += r.clicks;
      if (r.position !== null && r.impressions > 0) {
        cur.posWeighted += r.position * r.impressions;
        cur.posImpressions += r.impressions;
      }
      merged.set(q, cur);
    }
    const startedAt = this.now().toISOString();
    const entries = [...merged.entries()];
    for (let i = 0; i < entries.length; i += INSERT_CHUNK) {
      const chunk = entries.slice(i, i + INSERT_CHUNK);
      const params: unknown[] = [];
      const values = chunk.map(([q, a], j) => {
        const b = j * 9;
        params.push(id, source, q, a.impressions, a.clicks, a.posImpressions > 0 ? a.posWeighted / a.posImpressions : null, window.startDate, window.endDate, startedAt);
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9})`;
      });
      await this.db.query(
        `INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end, synced_at)
         VALUES ${values.join(",")}
         ON CONFLICT (property_id, source, query) DO UPDATE SET impressions = EXCLUDED.impressions, clicks = EXCLUDED.clicks,
           position = EXCLUDED.position, period_start = EXCLUDED.period_start, period_end = EXCLUDED.period_end, synced_at = EXCLUDED.synced_at`,
        params,
      );
    }
    await this.db.query("DELETE FROM site_queries WHERE property_id = $1 AND source = $2 AND synced_at < $3", [id, source, startedAt]);
    return entries.length;
  }

  /** Same upsert-then-prune as replaceRows, for the query-by-page rows. Different raw queries that normalise alike are merged per page. */
  private async replacePages(
    id: number,
    source: string,
    fetched: SiteQueryPageRow[],
    window: { startDate: string; endDate: string },
  ): Promise<number> {
    const merged = new Map<string, { query: string; page: string; impressions: number; clicks: number; posWeighted: number; posImpressions: number }>();
    for (const r of fetched) {
      const q = normaliseKeyword(r.query);
      if (!q || !r.page) continue;
      const key = `${q}\u0000${r.page}`;
      const cur = merged.get(key) ?? { query: q, page: r.page, impressions: 0, clicks: 0, posWeighted: 0, posImpressions: 0 };
      cur.impressions += r.impressions;
      cur.clicks += r.clicks;
      if (r.position !== null && r.impressions > 0) {
        cur.posWeighted += r.position * r.impressions;
        cur.posImpressions += r.impressions;
      }
      merged.set(key, cur);
    }
    const startedAt = this.now().toISOString();
    const entries = [...merged.values()];
    for (let i = 0; i < entries.length; i += INSERT_CHUNK) {
      const chunk = entries.slice(i, i + INSERT_CHUNK);
      const params: unknown[] = [];
      const values = chunk.map((a, j) => {
        const b = j * 10;
        params.push(id, source, a.query, a.page, a.impressions, a.clicks, a.posImpressions > 0 ? a.posWeighted / a.posImpressions : null, window.startDate, window.endDate, startedAt);
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10})`;
      });
      await this.db.query(
        `INSERT INTO site_query_pages (property_id, source, query, page, impressions, clicks, position, period_start, period_end, synced_at)
         VALUES ${values.join(",")}
         ON CONFLICT (property_id, source, query, page) DO UPDATE SET impressions = EXCLUDED.impressions, clicks = EXCLUDED.clicks,
           position = EXCLUDED.position, period_start = EXCLUDED.period_start, period_end = EXCLUDED.period_end, synced_at = EXCLUDED.synced_at`,
        params,
      );
    }
    await this.db.query("DELETE FROM site_query_pages WHERE property_id = $1 AND source = $2 AND synced_at < $3", [id, source, startedAt]);
    return entries.length;
  }

  /** Signals from the CALLER'S OWN properties only. One app never sees another app's site data. */
  readonly signals: SiteSignalReader = async (caller, keywords) => {
    const out = new Map<string, SiteSignal[]>();
    if (keywords.length === 0) return out;
    const rows = await this.db.query<any>(
      `SELECT q.query, q.source, p.site_url, q.impressions, q.clicks, q.position, q.period_start, q.period_end, q.synced_at
       FROM site_queries q JOIN properties p ON p.id = q.property_id
       WHERE p.caller = $1 AND q.query = ANY($2::text[])
       ORDER BY q.impressions DESC`,
      [caller, keywords],
    );
    for (const r of rows) {
      const list = out.get(r.query) ?? [];
      list.push({
        source: r.source,
        siteUrl: r.site_url,
        impressions: Number(r.impressions),
        clicks: Number(r.clicks),
        position: r.position === null ? null : Number(r.position),
        periodStart: dayOf(r.period_start),
        periodEnd: dayOf(r.period_end),
        syncedAt: new Date(r.synced_at).toISOString(),
      });
      out.set(r.query, list);
    }
    return out;
  };
}
