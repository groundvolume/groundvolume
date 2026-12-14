// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { buildQueries, PLAN_PRESETS, type Technique } from "../d0/expand";
import type { Db } from "../db";
import type { DiscoveryStore } from "../discovery/store";
import type { HttpGet } from "../net";
import { volumeCacheKey, type KeywordService } from "../service";
import { extractSiteSignals, inferProfile, type Competitor, type PageLite, type SiteSignals, type Topic } from "./infer";
import { ambiguousCompetitors, buildSeedPlan, scoreCandidate, type Intent, type Opportunity, type PlannedSeed } from "./plan";

export interface Profile {
  connectionId: number;
  siteUrl: string | null;
  label: string;
  name: string;
  summary: string;
  audience: string[];
  topics: Topic[];
  competitors: Competitor[];
  status: "draft" | "confirmed";
  pagesRead: number;
  generatedAt: string;
  confirmedAt: string | null;
}

export interface ProfilePatch {
  name?: string;
  summary?: string;
  audience?: string[];
  topics?: { topic: string; weight?: number }[];
  competitors?: { name: string }[];
}

/** An opportunity with whatever measured numbers the cache holds for it (never fetched on the fly, so ranking costs nothing). */
export interface RankedOpportunity extends Opportunity {
  sightings: number;
  /** Measured monthly searches (Google Ads scale), or null when no measurement is cached. */
  volume: number | null;
  /** Keyword difficulty 0-100 on the measuring tool's scale, or null when unknown. */
  difficulty: number | null;
  /** Where the number came from, for example "import:seo-keywords-2026-08-22". */
  volumeSource: string | null;
  /** When the number was measured. */
  volumeAsOf: string | null;
  /** What the project's OWN connected search data (Search Console, Bing) says about this exact query. Impressions are not search volume. */
  siteImpressions: number | null;
  siteClicks: number | null;
  /** Impression-weighted average position on those sources, 1 = top. */
  sitePosition: number | null;
  /** The page of your own site that ranks for this query (the one with the most impressions), when page data has synced. */
  sitePage: string | null;
  /** priority x volume x winnability. Unknown volume and unknown difficulty are neutral, never zero. */
  score: number;
}

/** Bigger measured volume helps, on a log scale so a 20,000 phrase does not drown out a 1,000 one. */
export const volumeFactor = (volume: number | null): number => (volume === null ? 1 : 1 + Math.log10(1 + volume) / 4);
/** Lower difficulty helps. Floored so a hard keyword is demoted, not erased. */
export const winFactor = (difficulty: number | null): number => (difficulty === null ? 1 : Math.max(0.4, 1 - difficulty / 150));

export class ConfirmedProfileExistsError extends Error {
  constructor() {
    super("this project's profile is already confirmed; regenerate with force to replace it");
    this.name = "ConfirmedProfileExistsError";
  }
}

interface Row {
  connection_id: string;
  site_url: string | null;
  label: string;
  name: string;
  summary: string;
  audience: string[];
  topics: Topic[];
  competitors: Competitor[];
  status: "draft" | "confirmed";
  pages_read: number;
  generated_at: string;
  confirmed_at: string | null;
}

const SELECT = `SELECT p.connection_id, c.site_url, c.label, p.name, p.summary, p.audience, p.topics, p.competitors, p.status, p.pages_read, p.generated_at, p.confirmed_at
                FROM project_profiles p JOIN connections c ON c.id = p.connection_id`;
const toProfile = (r: Row): Profile => ({
  connectionId: Number(r.connection_id),
  siteUrl: r.site_url,
  label: r.label,
  name: r.name,
  summary: r.summary,
  audience: r.audience,
  topics: r.topics,
  competitors: r.competitors,
  status: r.status,
  pagesRead: Number(r.pages_read),
  generatedAt: new Date(r.generated_at).toISOString(),
  confirmedAt: r.confirmed_at ? new Date(r.confirmed_at).toISOString() : null,
});

const clean = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);

export class ProfileService {
  constructor(
    private readonly db: Db,
    private readonly get: HttpGet,
    private readonly store: DiscoveryStore | null,
    /** Used only to measure the shortlist, and only when the owner confirms. Optional: without it ranking works and measuring is unavailable. */
    private readonly keywords: KeywordService | null = null,
  ) {}

  async list(caller: string): Promise<Profile[]> {
    return (await this.db.query<Row>(`${SELECT} WHERE p.caller = $1 ORDER BY p.connection_id`, [caller])).map(toProfile);
  }

  async getProfile(caller: string, connectionId: number): Promise<Profile | null> {
    const rows = await this.db.query<Row>(`${SELECT} WHERE p.caller = $1 AND p.connection_id = $2`, [caller, connectionId]);
    return rows[0] ? toProfile(rows[0]) : null;
  }

  /**
   * Reads what the project has published (the pages already synced, plus the public home page) and drafts a profile. Returns null
   * when the connection is not the caller's. A confirmed profile is never replaced unless `force` is set.
   */
  async generate(caller: string, connectionId: number, opts: { force?: boolean } = {}): Promise<Profile | null> {
    const conn = await this.db.query<{ id: string; site_url: string | null; label: string }>("SELECT id, site_url, label FROM connections WHERE id = $1 AND caller = $2", [connectionId, caller]);
    const c = conn[0];
    if (!c || !c.site_url) return null;
    const existing = await this.getProfile(caller, connectionId);
    if (existing?.status === "confirmed" && !opts.force) throw new ConfirmedProfileExistsError();

    const pages = (await this.db.query<{ title: string; focus_keyword: string | null; post_type: string }>("SELECT title, focus_keyword, post_type FROM site_pages WHERE connection_id = $1", [connectionId])).map(
      (p): PageLite => ({ title: p.title, focusKeyword: p.focus_keyword, type: p.post_type }),
    );
    let signals: SiteSignals = { headings: [] };
    try {
      const res = await this.get(`${c.site_url}/`, { Accept: "text/html" });
      if (res.status === 200 && /<html|<title|<meta/i.test(res.body)) signals = extractSiteSignals(res.body);
    } catch {
      // the home page is a bonus; a profile can still be drafted from the synced pages alone
    }
    const p = inferProfile(pages, signals, c.site_url);
    await this.db.query(
      `INSERT INTO project_profiles (connection_id, caller, name, summary, audience, topics, competitors, status, pages_read, generated_at, confirmed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'draft',$8,now(),NULL)
       ON CONFLICT (connection_id) DO UPDATE SET name = EXCLUDED.name, summary = EXCLUDED.summary, audience = EXCLUDED.audience, topics = EXCLUDED.topics,
         competitors = EXCLUDED.competitors, status = 'draft', pages_read = EXCLUDED.pages_read, generated_at = now(), confirmed_at = NULL`,
      [connectionId, caller, p.name, p.summary, JSON.stringify(p.audience), JSON.stringify(p.topics), JSON.stringify(p.competitors), pages.length],
    );
    return this.getProfile(caller, connectionId);
  }

  /** The owner's edits. Saving them is the confirmation: whatever is here is what the owner says the project is. */
  async confirm(caller: string, connectionId: number, patch: ProfilePatch): Promise<Profile | null> {
    const cur = await this.getProfile(caller, connectionId);
    if (!cur) return null;
    const known = new Map(cur.competitors.map((c) => [c.name.toLowerCase(), c]));
    const competitors: Competitor[] = (patch.competitors ?? cur.competitors).map((c) => ({ name: clean(c.name, 60), mentions: known.get(c.name.toLowerCase())?.mentions ?? 0, source: "user" as const })).filter((c) => c.name.length >= 2);
    const topics: Topic[] = (patch.topics ?? cur.topics).map((t) => ({ topic: clean(t.topic, 80).toLowerCase(), weight: Math.min(Math.max(t.weight ?? 1, 0.05), 1) })).filter((t) => t.topic.length >= 2);
    await this.db.query(
      `UPDATE project_profiles SET name = $3, summary = $4, audience = $5, topics = $6, competitors = $7, status = 'confirmed', confirmed_at = now() WHERE connection_id = $1 AND caller = $2`,
      [
        connectionId,
        caller,
        clean(patch.name ?? cur.name, 80) || cur.name,
        clean(patch.summary ?? cur.summary, 600),
        JSON.stringify((patch.audience ?? cur.audience).map((a) => clean(a, 100)).filter(Boolean).slice(0, 10)),
        JSON.stringify(topics.slice(0, 30)),
        JSON.stringify(competitors.slice(0, 30)),
      ],
    );
    return this.getProfile(caller, connectionId);
  }

  async seedPlan(caller: string, connectionId: number): Promise<PlannedSeed[] | null> {
    const p = await this.getProfile(caller, connectionId);
    return p ? buildSeedPlan(p) : null;
  }

  /**
   * Registers the chosen phrases as seeds and queues one discovery run for as many of them as fit inside today's remaining request
   * allowance; the rest stay registered and are reported as deferred so a later run can pick them up.
   */
  async startDiscovery(caller: string, phrases: string[]): Promise<{ registered: number; queued: number; estimatedRequests: number; deferred: string[]; runId: number | null }> {
    if (!this.store) throw new Error("keyword discovery is not enabled on this server");
    const unique = [...new Map(phrases.map((p) => [p.trim().toLowerCase(), p.trim()])).values()].filter((p) => p.length >= 3 && p.length <= 100).slice(0, 80);
    const have = new Set((await this.store.listSeeds(caller)).map((s) => s.phrase.toLowerCase()));
    const fresh = unique.filter((p) => !have.has(p.toLowerCase()));
    if (fresh.length > 0) await this.store.addSeeds(caller, fresh, "en", "us");
    const byPhrase = new Map((await this.store.listSeeds(caller)).map((s) => [s.phrase.toLowerCase(), s]));
    const wanted = unique.map((p) => byPhrase.get(p.toLowerCase())).filter((s): s is NonNullable<typeof s> => !!s);

    const techniques = PLAN_PRESETS.pilot as Technique[];
    const cap = (await this.store.dailyCap(caller)) ?? 0;
    const used = await this.store.fetchRequestsToday(caller);
    const room = Math.max(cap - used - 100, 0);
    const chosen: typeof wanted = [];
    let estimate = 0;
    for (const s of wanted) {
      const n = buildQueries(s.phrase, techniques, s.language).length;
      if (estimate + n > room) break;
      chosen.push(s);
      estimate += n;
    }
    let runId: number | null = null;
    if (chosen.length > 0) {
      const run = await this.store.createRun(caller, {
        seedIds: chosen.map((s) => s.id),
        sources: ["google_suggest"],
        techniques,
        maxRequests: estimate + 50,
        maxCandidatesPerSeed: 2000,
        includeSiteQuestions: false,
        blocklist: [],
      });
      runId = run.id;
    }
    return { registered: wanted.length, queued: chosen.length, estimatedRequests: estimate, deferred: wanted.slice(chosen.length).map((s) => s.phrase), runId };
  }

  /**
   * Discovered phrases ranked by how much they matter to this project, with intent and whether its own pages already cover them. Where
   * the cache holds a measured volume (imported or bought earlier) it is shown and counted in the score; it is never fetched here.
   */
  async opportunities(caller: string, connectionId: number, opts: { limit?: number; minRelevance?: number; intent?: Intent } = {}): Promise<{ profile: Profile; considered: number; withVolume: number; items: RankedOpportunity[] } | null> {
    const r = await this.rank(caller, connectionId, opts);
    return r ? { ...r, items: r.items.slice(0, Math.min(Math.max(opts.limit ?? 50, 1), 200)) } : null;
  }

  /** Every relevant phrase, scored and sorted. Opportunities slices it; measuring picks its shortlist from it. */
  private async rank(caller: string, connectionId: number, opts: { minRelevance?: number; intent?: Intent } = {}): Promise<{ profile: Profile; considered: number; withVolume: number; items: RankedOpportunity[] } | null> {
    const profile = await this.getProfile(caller, connectionId);
    if (!profile || !this.store) return null;
    const pages = (await this.db.query<{ title: string; focus_keyword: string | null }>("SELECT title, focus_keyword FROM site_pages WHERE connection_id = $1", [connectionId])).map(
      (p): PageLite => ({ title: p.title, focusKeyword: p.focus_keyword }),
    );
    const all: { phrase: string; sightings: number }[] = [];
    for (let offset = 0; offset < 6000; offset += 1000) {
      const batch = await this.store.listCandidates(caller, { limit: 1000, offset });
      for (const c of batch) all.push({ phrase: c.phrase, sightings: c.sightingCount });
      if (batch.length < 1000) break;
    }
    const ambiguous = ambiguousCompetitors(all.map((c) => c.phrase), profile);
    const scored: (Opportunity & { sightings: number })[] = [];
    for (const c of all) {
      const o = scoreCandidate(c.phrase, profile, pages, ambiguous);
      if (o.relevance >= (opts.minRelevance ?? 0.3) && (!opts.intent || o.intent === opts.intent)) scored.push({ ...o, sightings: c.sightings });
    }

    // measured numbers already in the cache (US English, the scale volumes are imported and bought on)
    const keys = [...new Set(scored.map((o) => volumeCacheKey(2840, "en", o.phrase)))];
    const cached = new Map<string, { volume: number | null; difficulty: number | null; source: string; at: string; ttl: number }>();
    for (let i = 0; i < keys.length; i += 500) {
      const rows = await this.db.query<{ cache_key: string; search_volume: number | null; difficulty: number | null; source: string; fetched_at: string; ttl_days: number }>(
        "SELECT cache_key, search_volume, difficulty, source, fetched_at, ttl_days FROM keyword_cache WHERE cache_key = ANY($1::text[])",
        [keys.slice(i, i + 500)],
      );
      for (const r of rows) cached.set(r.cache_key, { volume: r.search_volume === null ? null : Number(r.search_volume), difficulty: r.difficulty === null ? null : Number(r.difficulty), source: r.source, at: new Date(r.fetched_at).toISOString(), ttl: Number(r.ttl_days) });
    }
    // the project's own search data for exactly these queries (private to the caller; nothing is fetched here)
    const own = new Map<string, { impressions: number; clicks: number; position: number | null }>();
    const wanted = [...new Set(scored.map((o) => o.phrase.toLowerCase().replace(/\s+/g, " ").trim()))];
    for (let i = 0; i < wanted.length; i += 500) {
      const rows = await this.db.query<{ q: string; impressions: string; clicks: string; position: string | null }>(
        `SELECT lower(q.query) AS q, SUM(q.impressions) AS impressions, SUM(q.clicks) AS clicks,
                CASE WHEN SUM(q.impressions) > 0 THEN SUM(q.position * q.impressions) / SUM(q.impressions) END AS position
         FROM site_queries q JOIN properties p ON p.id = q.property_id
         WHERE p.caller = $1 AND lower(q.query) = ANY($2::text[]) GROUP BY lower(q.query)`,
        [caller, wanted.slice(i, i + 500)],
      );
      for (const r of rows) own.set(r.q, { impressions: Number(r.impressions), clicks: Number(r.clicks), position: r.position === null ? null : Math.round(Number(r.position) * 10) / 10 });
    }
    const pageOf = new Map<string, string>();
    for (let i = 0; i < wanted.length; i += 500) {
      const rows = await this.db.query<{ q: string; page: string }>(
        `SELECT DISTINCT ON (lower(q.query)) lower(q.query) AS q, q.page
         FROM site_query_pages q JOIN properties p ON p.id = q.property_id
         WHERE p.caller = $1 AND lower(q.query) = ANY($2::text[])
         ORDER BY lower(q.query), q.impressions DESC, q.clicks DESC, q.page`,
        [caller, wanted.slice(i, i + 500)],
      );
      for (const r of rows) pageOf.set(r.q, r.page);
    }
    const now = Date.now();
    const items: RankedOpportunity[] = scored.map((o) => {
      const mine = own.get(o.phrase.toLowerCase().replace(/\s+/g, " ").trim());
      const c = cached.get(volumeCacheKey(2840, "en", o.phrase));
      const fresh = c && new Date(c.at).getTime() + c.ttl * 86_400_000 > now ? c : undefined;
      const volume = fresh?.volume ?? null;
      const difficulty = fresh?.difficulty ?? null;
      return { ...o, siteImpressions: mine?.impressions ?? null, siteClicks: mine?.clicks ?? null, sitePosition: mine?.position ?? null, sitePage: pageOf.get(o.phrase.toLowerCase().replace(/\s+/g, " ").trim()) ?? null, volume, difficulty, volumeSource: fresh && volume !== null ? fresh.source : null, volumeAsOf: fresh && volume !== null ? fresh.at : null, score: Math.round(o.priority * volumeFactor(volume) * winFactor(difficulty) * 100) / 100 };
    });
    items.sort((a, b) => b.score - a.score || b.priority - a.priority || b.relevance - a.relevance || b.sightings - a.sightings || a.phrase.localeCompare(b.phrase));
    return { profile, considered: all.length, withVolume: items.filter((i) => i.volume !== null).length, items };
  }

  /**
   * Measures the phrases most worth knowing a volume for: relevant, not about jobs or training, with a real priority, and nothing measured yet.
   * Without `confirm` this only reports what it would do and what it would cost. With it, one batched lookup is made through the normal
   * router, so the caller's budget, the ledger and the cache all apply. Never runs unless paid lookups were switched on by the operator.
   */
  async measureShortlist(caller: string, connectionId: number, opts: { limit?: number; confirm?: boolean } = {}): Promise<
    | null
    | {
        mode: "preview" | "measured";
        phrases: number;
        sample: string[];
        preview: { valid: number; invalid: number; cached: number; toLookUp: number; requests: number; estimatedCostUsd: number; paidLookups: "enabled" | "disabled" };
        result?: { measured: number; noData: number; costUsd: number };
      }
  > {
    if (!this.keywords) throw new Error("measuring is not available on this server");
    const ranked = await this.rank(caller, connectionId, { minRelevance: 0.3 });
    if (!ranked) return null;
    const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 1000);
    const shortlist = ranked.items.filter((i) => i.volume === null && i.intent !== "career" && i.priority >= 0.3).slice(0, limit).map((i) => i.phrase);
    const loc = { locationCode: 2840, languageCode: "en" };
    const preview = await this.keywords.preview(shortlist, loc);
    if (!opts.confirm) return { mode: "preview", phrases: shortlist.length, sample: shortlist.slice(0, 8), preview };
    if (!this.keywords.canBuy) throw new PaidLookupsDisabledError();
    const out = await this.keywords.keywordMetrics(caller, shortlist, { ...loc, mode: "auto" });
    return {
      mode: "measured",
      phrases: shortlist.length,
      sample: shortlist.slice(0, 8),
      preview,
      result: { measured: out.results.filter((r) => r.status === "measured").length, noData: out.results.filter((r) => r.status === "no_data").length, costUsd: out.summary.costUsd },
    };
  }
}

export class PaidLookupsDisabledError extends Error {
  constructor() {
    super("paid lookups are switched off on this server, so nothing can be measured. The operator enables them with DATAFORSEO_ENABLED and the DataForSEO login.");
    this.name = "PaidLookupsDisabledError";
  }
}
