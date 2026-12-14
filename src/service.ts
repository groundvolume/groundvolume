// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "./db";
import { isSendableKeyword, isValidKeyword, normaliseKeyword } from "./keywords";
import type { SiteSignal, SiteSignalReader } from "./properties";
import {
  type Label,
  type LicenceClass,
  type KeywordVolumeProvider,
  ProviderAuthError,
  ProviderError,
} from "./providers/types";

export class BudgetExceededError extends Error {
  constructor(
    public caller: string,
    public period: "daily" | "monthly",
    public capUsd: number,
    public spentUsd: number,
    public neededUsd: number,
  ) {
    super(
      `${period} budget exceeded for "${caller}": spent $${spentUsd.toFixed(4)} + needed $${neededUsd.toFixed(4)} > cap $${capUsd.toFixed(2)}`,
    );
    this.name = "BudgetExceededError";
  }
}

export class UnknownCallerError extends Error {
  constructor(public caller: string) {
    super(`unknown caller "${caller}"`);
    this.name = "UnknownCallerError";
  }
}

/**
 * How to resolve keywords that are not in the cache:
 *  - auto: buy them from the paid provider (default).
 *  - skip_if_site_demand: do not buy keywords one of your own sites already gets impressions for.
 *    They resolve as "site_demand": real demand evidence, but no volume figure.
 *  - free_only: never buy. Anything not cached resolves as "not_looked_up". Costs nothing.
 */
export type LookupMode = "auto" | "skip_if_site_demand" | "free_only";

export interface KeywordMetric {
  keyword: string;
  /**
   * measured: a provider returned a volume. no_data: the provider was asked and has none.
   * site_demand: not looked up, but your own site already gets impressions for it.
   * not_looked_up: free_only mode and not cached. invalid: over provider limits; never sent.
   */
  status: "measured" | "no_data" | "site_demand" | "not_looked_up" | "invalid";
  /** What your own sites (Search Console, Bing) report for this query. Impressions are NOT search volume. */
  siteSignals: SiteSignal[];
  searchVolume: number | null;
  cpc: number | null;
  competitionIndex: number | null;
  /** Keyword difficulty 0-100 when the source measured it (imported data). NULL means unknown, never zero-by-default. */
  keywordDifficulty: number | null;
  monthly: { year: number; month: number; searchVolume: number | null }[];
  label: Label | null;
  source: string | null;
  licenceClass: LicenceClass | null;
  cached: boolean;
  fetchedAt: string | null;
}

export interface KeywordMetricsResponse {
  results: KeywordMetric[];
  summary: {
    requested: number;
    invalid: number;
    cacheHits: number;
    fetched: number;
    /** Resolved from your own site data instead of a paid lookup (skip_if_site_demand). */
    siteDemand: number;
    /** Not cached and not bought (free_only). */
    notLookedUp: number;
    withSiteSignals: number;
    costUsd: number;
    /** disabled: no paid provider is configured, so nothing was or could be bought. */
    paidLookups: "enabled" | "disabled";
  };
}

export interface ImportRow {
  keyword: string;
  /** null means "the source had no volume for this keyword". Skipped unless the import opts in. */
  searchVolume: number | null;
  cpc?: number | null;
  competitionIndex?: number | null;
  /** 0-100. Leave out (or null) when unknown: a missing difficulty must not be stored as zero. */
  keywordDifficulty?: number | null;
  locationCode?: number;
  languageCode?: string;
  /** When the volume was measured. Defaults to now; give the real date so staleness stays visible. */
  measuredAt?: string;
  monthly?: { year: number; month: number; searchVolume: number | null }[];
}

export interface ImportResult {
  received: number;
  imported: number;
  skippedInvalid: number;
  skippedNoData: number;
  /** Rows not written because the cache already held a newer measurement for the same keyword. */
  keptNewer: number;
}

export interface ServiceOptions {
  cacheTtlDays?: number;
  now?: () => Date;
  /** Reads the caller's own site data. Optional: without it, siteSignals are always empty. */
  signals?: SiteSignalReader;
}

export { isSendableKeyword, isValidKeyword, normaliseKeyword };

/**
 * Cache entries are keyed by what was measured (Google Ads search volume), not by who fetched it, so volumes
 * imported from elsewhere (for example ones an app already bought) are found exactly like freshly fetched ones.
 */
export const VOLUME_CACHE_NAMESPACE = "google_ads";
const cacheKey = (ns: string, loc: number, lang: string, kw: string) => `${ns}|${loc}|${lang}|${kw}`;

/** The cache key a measured volume for this keyword is stored under. */
export const volumeCacheKey = (loc: number, lang: string, keyword: string) => cacheKey(VOLUME_CACHE_NAMESPACE, loc, lang, normaliseKeyword(keyword));

/**
 * Throws BudgetExceededError if spending `neededUsd` more would take the caller over its daily or monthly cap. Every paid thing
 * (keyword lookups, AI answers) is checked against the same ledger, so one budget covers them all.
 */
export async function assertCallerBudget(db: Db, caller: string, neededUsd: number, now: Date): Promise<void> {
  const rows = await db.query<{ cap_d: string; cap_m: string; spent_d: string; spent_m: string }>(
    `SELECT c.daily_cap_usd AS cap_d, c.monthly_cap_usd AS cap_m,
            COALESCE((SELECT SUM(cost_usd) FROM ledger WHERE caller = c.id AND ts >= date_trunc('day', $2::timestamptz)), 0) AS spent_d,
            COALESCE((SELECT SUM(cost_usd) FROM ledger WHERE caller = c.id AND ts >= date_trunc('month', $2::timestamptz)), 0) AS spent_m
     FROM callers c WHERE c.id = $1`,
    [caller, now.toISOString()],
  );
  const r = rows[0];
  if (!r) throw new UnknownCallerError(caller);
  if (Number(r.spent_d) + neededUsd > Number(r.cap_d)) throw new BudgetExceededError(caller, "daily", Number(r.cap_d), Number(r.spent_d), neededUsd);
  if (Number(r.spent_m) + neededUsd > Number(r.cap_m)) throw new BudgetExceededError(caller, "monthly", Number(r.cap_m), Number(r.spent_m), neededUsd);
}

export class KeywordService {
  private readonly ttlDays: number;
  private readonly now: () => Date;
  private readonly readSignals: SiteSignalReader;

  constructor(
    private db: Db,
    /** The PAID volume provider. null means paid lookups are disabled: only cached and site data are served, and nothing is ever bought. */
    private provider: KeywordVolumeProvider | null,
    opts: ServiceOptions = {},
  ) {
    this.ttlDays = opts.cacheTtlDays ?? 30;
    this.now = opts.now ?? (() => new Date());
    this.readSignals = opts.signals ?? (async () => new Map());
  }

  /** Whether a paid provider is configured. When false, nothing can ever be bought. */
  get canBuy(): boolean {
    return this.provider !== null;
  }

  /**
   * What looking these keywords up would involve, without doing anything: how many are already cached (free), how many would be
   * bought, how many requests that is and what they would cost. No ledger entry, no provider call.
   */
  async preview(rawKeywords: string[], opts: { locationCode: number; languageCode: string }): Promise<{ valid: number; invalid: number; cached: number; toLookUp: number; requests: number; estimatedCostUsd: number; paidLookups: "enabled" | "disabled" }> {
    const seen = new Set<string>();
    const valid: string[] = [];
    let invalid = 0;
    for (const raw of rawKeywords) {
      const k = normaliseKeyword(raw);
      if (seen.has(k)) continue;
      seen.add(k);
      if (isSendableKeyword(k)) valid.push(k);
      else invalid++;
    }
    const hits = await this.readCache(valid, opts.locationCode, opts.languageCode);
    const toLookUp = valid.length - hits.size;
    const p = this.provider;
    const requests = p && toLookUp > 0 ? Math.ceil(toLookUp / p.maxKeywordsPerRequest) : 0;
    const estimatedCostUsd = p && toLookUp > 0 ? Math.round(p.estimateCostUsd(Math.min(toLookUp, p.maxKeywordsPerRequest)) * requests * 10_000) / 10_000 : 0;
    return { valid: valid.length, invalid, cached: hits.size, toLookUp, requests, estimatedCostUsd, paidLookups: p ? "enabled" : "disabled" };
  }

  async keywordMetrics(
    caller: string,
    rawKeywords: string[],
    opts: { locationCode: number; languageCode: string; mode?: LookupMode; minSiteImpressions?: number },
  ): Promise<KeywordMetricsResponse> {
    const mode: LookupMode = opts.mode ?? "auto";
    const minImpressions = opts.minSiteImpressions ?? 1;
    const seen = new Set<string>();
    const order: string[] = [];
    let invalid = 0;
    const results = new Map<string, KeywordMetric>();
    for (const raw of rawKeywords) {
      const k = normaliseKeyword(raw);
      if (seen.has(k)) continue;
      seen.add(k);
      order.push(k);
      if (!isSendableKeyword(k)) {
        invalid++;
        results.set(k, this.emptyMetric(k, "invalid"));
      }
    }
    const valid = order.filter((k) => !results.has(k));

    // 1. your own sites: free, always attached, never billed
    const signals = await this.readSignals(caller, valid);

    // 2. cache
    const hits = await this.readCache(valid, opts.locationCode, opts.languageCode);
    for (const [k, m] of hits) results.set(k, m);
    let misses = valid.filter((k) => !hits.has(k));
    if (hits.size > 0) {
      await this.ledger({ caller, endpoint: "keyword_volume", cost: 0, units: hits.size, cacheHit: true, outcome: "cache_hit" });
    }

    // 3. decide which misses are worth buying
    let siteDemand = 0;
    let notLookedUp = 0;
    if (mode === "free_only") {
      for (const k of misses) results.set(k, this.emptyMetric(k, "not_looked_up"));
      notLookedUp = misses.length;
      misses = [];
    } else if (mode === "skip_if_site_demand") {
      const skipped = misses.filter((k) => (signals.get(k) ?? []).reduce((n, s) => n + s.impressions, 0) >= minImpressions);
      for (const k of skipped) results.set(k, this.emptyMetric(k, "site_demand"));
      siteDemand = skipped.length;
      if (skipped.length > 0) {
        // Recorded so the ledger shows how many paid lookups the waterfall avoided.
        await this.ledger({ caller, endpoint: "keyword_volume", cost: 0, units: skipped.length, cacheHit: false, outcome: "site_demand" });
      }
      const skip = new Set(skipped);
      misses = misses.filter((k) => !skip.has(k));
    }

    // With no paid provider configured, anything still missing is simply not looked up. Nothing is bought.
    const provider = this.provider;
    if (!provider && misses.length > 0) {
      for (const k of misses) results.set(k, this.emptyMetric(k, "not_looked_up"));
      notLookedUp += misses.length;
      misses = [];
    }

    // 4. fetch the rest in batches. One request costs the same for 1 or 1,000 keywords.
    let costUsd = 0;
    const size = provider ? provider.maxKeywordsPerRequest : 1;
    for (let i = 0; provider && i < misses.length; i += size) {
      const batch = misses.slice(i, i + size);
      await this.assertBudget(caller, provider.estimateCostUsd(batch.length));
      try {
        const res = await provider.fetchKeywordVolume({
          keywords: batch,
          locationCode: opts.locationCode,
          languageCode: opts.languageCode,
        });
        costUsd += res.costUsd;
        await this.ledger({ caller, endpoint: "keyword_volume", cost: res.costUsd, units: batch.length, cacheHit: false, outcome: "ok" });
        await this.setHealth("ok", null);
        const fetchedAt = this.now().toISOString();
        for (const item of res.items) {
          const k = normaliseKeyword(item.keyword);
          await this.writeCache(provider, k, opts, item);
          results.set(k, {
            keyword: k,
            status: item.searchVolume === null ? "no_data" : "measured",
            siteSignals: [],
            searchVolume: item.searchVolume,
            cpc: item.cpc,
            competitionIndex: item.competitionIndex,
            keywordDifficulty: null,
            monthly: item.monthly,
            label: item.searchVolume === null ? null : provider.label,
            source: provider.source,
            licenceClass: provider.licenceClass,
            cached: false,
            fetchedAt,
          });
        }
      } catch (e) {
        const isAuth = e instanceof ProviderAuthError;
        const msg = e instanceof Error ? e.message : String(e);
        await this.ledger({
          caller,
          endpoint: "keyword_volume",
          cost: 0,
          units: batch.length,
          cacheHit: false,
          outcome: isAuth ? "auth_error" : "error",
          detail: msg,
        });
        if (isAuth || e instanceof ProviderError) await this.setHealth(isAuth ? "auth_failed" : "error", msg);
        throw e;
      }
    }

    const finalResults = order.map((k) => {
      const m = results.get(k) ?? this.emptyMetric(k, "no_data");
      return { ...m, siteSignals: signals.get(k) ?? [] };
    });
    return {
      results: finalResults,
      summary: {
        requested: order.length,
        invalid,
        cacheHits: hits.size,
        fetched: misses.length,
        siteDemand,
        notLookedUp,
        withSiteSignals: finalResults.filter((m) => m.siteSignals.length > 0).length,
        costUsd,
        paidLookups: provider ? "enabled" : "disabled",
      },
    };
  }

  /**
   * Seeds the volume cache with measurements that were bought or collected elsewhere (for example volumes an app
   * already paid for), so those keywords never cost anything again. Operator action: the data is then served to every
   * app on this instance, so it is stored as `internal-only` and tagged with where it came from.
   *
   * A newer cached value is never overwritten by an older import. Rows keep their ORIGINAL measurement date, so the
   * normal expiry rules apply and stale data is visibly stale.
   */
  async importVolumes(
    rows: ImportRow[],
    opts: { label: string; locationCode: number; languageCode: string; ttlDays: number; includeNoData?: boolean },
  ): Promise<ImportResult> {
    const result: ImportResult = { received: rows.length, imported: 0, skippedInvalid: 0, skippedNoData: 0, keptNewer: 0 };
    const nowMs = this.now().getTime();
    const byKey = new Map<string, { k: string; loc: number; lang: string; row: ImportRow; at: number }>();
    for (const row of rows) {
      const k = normaliseKeyword(row.keyword ?? "");
      const volume = row.searchVolume;
      if (!isValidKeyword(k) || (volume !== null && (!Number.isInteger(volume) || volume < 0))) {
        result.skippedInvalid++;
        continue;
      }
      if (volume === null && !opts.includeNoData) {
        result.skippedNoData++;
        continue;
      }
      const kd = row.keywordDifficulty;
      if (kd !== null && kd !== undefined && (!Number.isInteger(kd) || kd < 0 || kd > 100)) {
        result.skippedInvalid++;
        continue;
      }
      const at = row.measuredAt ? Date.parse(row.measuredAt) : nowMs;
      if (!Number.isFinite(at) || at > nowMs + 86_400_000) {
        result.skippedInvalid++;
        continue;
      }
      const loc = row.locationCode ?? opts.locationCode;
      const lang = row.languageCode ?? opts.languageCode;
      const key = cacheKey(VOLUME_CACHE_NAMESPACE, loc, lang, k);
      const cur = byKey.get(key);
      if (!cur || cur.at < at) byKey.set(key, { k, loc, lang, row, at });
    }
    const entries = [...byKey.entries()];
    const CHUNK = 300;
    for (let i = 0; i < entries.length; i += CHUNK) {
      const chunk = entries.slice(i, i + CHUNK);
      const params: unknown[] = [];
      const values = chunk.map(([key, e], j) => {
        const b = j * 13;
        params.push(key, e.k, e.loc, e.lang, e.row.searchVolume, e.row.cpc ?? null, e.row.competitionIndex ?? null, JSON.stringify(e.row.monthly ?? []), `import:${opts.label}`, "internal-only", new Date(e.at).toISOString(), opts.ttlDays, e.row.keywordDifficulty ?? null);
        return `($${b + 1},$${b + 2},$${b + 3}::int,$${b + 4},$${b + 5}::int,$${b + 6}::numeric,$${b + 7}::numeric,$${b + 8}::jsonb,$${b + 9},$${b + 10},$${b + 11}::timestamptz,$${b + 12}::int,$${b + 13}::int)`;
      });
      const written = await this.db.query<{ cache_key: string }>(
        `INSERT INTO keyword_cache (cache_key, keyword, location_code, language_code, search_volume, cpc, competition, monthly, source, licence_class, fetched_at, ttl_days, difficulty)
         VALUES ${values.join(",")}
         ON CONFLICT (cache_key) DO UPDATE SET search_volume = EXCLUDED.search_volume, cpc = EXCLUDED.cpc, competition = EXCLUDED.competition, difficulty = EXCLUDED.difficulty,
           monthly = EXCLUDED.monthly, source = EXCLUDED.source, licence_class = EXCLUDED.licence_class,
           fetched_at = EXCLUDED.fetched_at, ttl_days = EXCLUDED.ttl_days
         WHERE keyword_cache.fetched_at < EXCLUDED.fetched_at
         RETURNING cache_key`,
        params,
      );
      result.imported += written.length;
      result.keptNewer += chunk.length - written.length;
    }
    return result;
  }

  private emptyMetric(keyword: string, status: KeywordMetric["status"]): KeywordMetric {
    return {
      keyword,
      status,
      siteSignals: [],
      searchVolume: null,
      cpc: null,
      competitionIndex: null,
      keywordDifficulty: null,
      monthly: [],
      label: null,
      source: null,
      licenceClass: null,
      cached: false,
      fetchedAt: null,
    };
  }

  private async readCache(keywords: string[], loc: number, lang: string): Promise<Map<string, KeywordMetric>> {
    const out = new Map<string, KeywordMetric>();
    if (keywords.length === 0) return out;
    const keys = keywords.map((k) => cacheKey(VOLUME_CACHE_NAMESPACE, loc, lang, k));
    const rows = await this.db.query<any>("SELECT * FROM keyword_cache WHERE cache_key = ANY($1::text[])", [keys]);
    const now = this.now().getTime();
    for (const r of rows) {
      const fetched = new Date(r.fetched_at).getTime();
      if (fetched + Number(r.ttl_days) * 86_400_000 <= now) continue; // expired
      const volume = r.search_volume === null ? null : Number(r.search_volume);
      out.set(r.keyword, {
        keyword: r.keyword,
        status: volume === null ? "no_data" : "measured",
        siteSignals: [],
        searchVolume: volume,
        cpc: r.cpc === null ? null : Number(r.cpc),
        competitionIndex: r.competition === null ? null : Number(r.competition),
        keywordDifficulty: r.difficulty === null || r.difficulty === undefined ? null : Number(r.difficulty),
        monthly: r.monthly ?? [],
        label: volume === null ? null : ("measured" as const),
        source: r.source,
        licenceClass: r.licence_class,
        cached: true,
        fetchedAt: new Date(r.fetched_at).toISOString(),
      });
    }
    return out;
  }

  private async writeCache(
    provider: KeywordVolumeProvider,
    k: string,
    o: { locationCode: number; languageCode: string },
    item: { searchVolume: number | null; cpc: number | null; competitionIndex: number | null; monthly: unknown[] },
  ) {
    await this.db.query(
      `INSERT INTO keyword_cache (cache_key, keyword, location_code, language_code, search_volume, cpc, competition, monthly, source, licence_class, fetched_at, ttl_days)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12)
       ON CONFLICT (cache_key) DO UPDATE SET search_volume = EXCLUDED.search_volume, cpc = EXCLUDED.cpc, competition = EXCLUDED.competition,
         monthly = EXCLUDED.monthly, source = EXCLUDED.source, licence_class = EXCLUDED.licence_class, fetched_at = EXCLUDED.fetched_at, ttl_days = EXCLUDED.ttl_days`,
      [
        cacheKey(VOLUME_CACHE_NAMESPACE, o.locationCode, o.languageCode, k),
        k,
        o.locationCode,
        o.languageCode,
        item.searchVolume,
        item.cpc,
        item.competitionIndex,
        JSON.stringify(item.monthly),
        provider.source,
        provider.licenceClass,
        this.now().toISOString(),
        this.ttlDays,
      ],
    );
  }

  private async ledger(row: {
    caller: string;
    endpoint: string;
    cost: number;
    units: number;
    cacheHit: boolean;
    outcome: string;
    detail?: string;
  }) {
    await this.db.query(
      "INSERT INTO ledger (ts, caller, provider, endpoint, cost_usd, units, cache_hit, outcome, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [this.now().toISOString(), row.caller, this.provider?.name ?? "cache", row.endpoint, row.cost, row.units, row.cacheHit, row.outcome, row.detail ?? null],
    );
  }

  private async setHealth(status: string, message: string | null) {
    await this.db.query(
      `INSERT INTO provider_health (provider, status, message, updated_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (provider) DO UPDATE SET status = EXCLUDED.status, message = EXCLUDED.message, updated_at = EXCLUDED.updated_at`,
      [this.provider?.name ?? "none", status, message, this.now().toISOString()],
    );
  }

  /** Refuses loudly. A budget block is an error the caller must see, never a silent skip. */
  private async assertBudget(caller: string, neededUsd: number) {
    await assertCallerBudget(this.db, caller, neededUsd, this.now());
  }
}
