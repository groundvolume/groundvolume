// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "../db";
import { normaliseKeyword } from "../keywords";
import type { AggregatedSighting } from "./pipeline";

export interface Seed {
  id: number;
  phrase: string;
  language: string;
  country: string;
}

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface Run {
  id: number;
  caller: string;
  status: RunStatus;
  seedIds: number[];
  sources: string[];
  techniques: string[];
  maxRequests: number;
  maxCandidatesPerSeed: number;
  includeSiteQuestions: boolean;
  blocklist: string[];
  cursor: Record<string, unknown>;
  stats: Record<string, unknown>;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface NewRun {
  seedIds: number[];
  sources: string[];
  techniques: string[];
  maxRequests: number;
  maxCandidatesPerSeed?: number;
  includeSiteQuestions?: boolean;
  blocklist?: string[];
}

export interface RequestRow {
  runId: number | null;
  caller: string | null;
  source: string;
  host: string;
  purpose: "fetch" | "canary" | "robots";
  query: string | null;
  httpStatus: number | null;
  outcome: string;
  latencyMs: number | null;
  items: number | null;
}

export interface CandidateView {
  id: number;
  phrase: string;
  language: string;
  country: string;
  isQuestion: boolean;
  visibility: "shared" | "private";
  firstSeen: string;
  lastSeen: string;
  sightingCount: number;
  sourceCount: number;
  sources: string[];
  bestRank: number | null;
  maxRelevance: number | null;
}

export interface CandidateFilter {
  isQuestion?: boolean;
  language?: string;
  minSources?: number;
  seedId?: number;
  limit?: number;
  offset?: number;
}

/** A run whose lock is older than this is treated as abandoned (the worker died) and can be reclaimed. */
export const STALE_LOCK_MS = 10 * 60 * 1000;

const toRun = (r: any): Run => ({
  id: Number(r.id),
  caller: r.caller,
  status: r.status,
  seedIds: (r.seed_ids ?? []).map(Number),
  sources: r.sources,
  techniques: r.techniques,
  maxRequests: Number(r.max_requests),
  maxCandidatesPerSeed: Number(r.max_candidates_per_seed),
  includeSiteQuestions: r.include_site_questions,
  blocklist: r.blocklist ?? [],
  cursor: r.cursor ?? {},
  stats: r.stats ?? {},
  error: r.error,
  createdAt: new Date(r.created_at).toISOString(),
  startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
  finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
});

export class DiscoveryStore {
  constructor(
    private db: Db,
    private now: () => Date = () => new Date(),
  ) {}

  // ── seeds ──────────────────────────────────────────────────────────────────
  async addSeeds(caller: string, phrases: string[], language: string, country: string): Promise<Seed[]> {
    const out: Seed[] = [];
    const seen = new Set<string>();
    for (const raw of phrases) {
      const phrase = normaliseKeyword(raw);
      if (!phrase || seen.has(phrase)) continue;
      seen.add(phrase);
      const rows = await this.db.query<any>(
        `INSERT INTO discovery_seeds (caller, phrase, language, country) VALUES ($1,$2,$3,$4)
         ON CONFLICT (caller, phrase, language, country) DO UPDATE SET phrase = EXCLUDED.phrase
         RETURNING id, phrase, language, country`,
        [caller, phrase, language, country],
      );
      const r = rows[0]!;
      out.push({ id: Number(r.id), phrase: r.phrase, language: r.language, country: r.country });
    }
    return out;
  }

  async getSeeds(caller: string, ids: number[]): Promise<Seed[]> {
    if (ids.length === 0) return [];
    const rows = await this.db.query<any>(
      "SELECT id, phrase, language, country FROM discovery_seeds WHERE caller = $1 AND id = ANY($2::bigint[]) ORDER BY id",
      [caller, ids],
    );
    return rows.map((r) => ({ id: Number(r.id), phrase: r.phrase, language: r.language, country: r.country }));
  }

  async listSeeds(caller: string): Promise<Seed[]> {
    const rows = await this.db.query<any>("SELECT id, phrase, language, country FROM discovery_seeds WHERE caller = $1 ORDER BY id", [caller]);
    return rows.map((r) => ({ id: Number(r.id), phrase: r.phrase, language: r.language, country: r.country }));
  }

  /** Removes the seed and every sighting it produced. Shared candidates remain (they are public phrases), unlinked from the seed. */
  async deleteSeed(caller: string, id: number): Promise<boolean> {
    const rows = await this.db.query("DELETE FROM discovery_seeds WHERE caller = $1 AND id = $2 RETURNING id", [caller, id]);
    return rows.length > 0;
  }

  // ── runs (the queue) ───────────────────────────────────────────────────────
  async createRun(caller: string, r: NewRun): Promise<Run> {
    const rows = await this.db.query<any>(
      `INSERT INTO discovery_runs (caller, seed_ids, sources, techniques, max_requests, max_candidates_per_seed, include_site_questions, blocklist)
       VALUES ($1,$2::bigint[],$3::text[],$4::text[],$5,$6,$7,$8::text[]) RETURNING *`,
      [caller, r.seedIds, r.sources, r.techniques, r.maxRequests, r.maxCandidatesPerSeed ?? 2000, r.includeSiteQuestions ?? false, (r.blocklist ?? []).map(normaliseKeyword)],
    );
    return toRun(rows[0]);
  }

  async getRun(caller: string, id: number): Promise<Run | null> {
    const rows = await this.db.query<any>("SELECT * FROM discovery_runs WHERE caller = $1 AND id = $2", [caller, id]);
    return rows[0] ? toRun(rows[0]) : null;
  }

  async listRuns(caller: string, limit = 20): Promise<Run[]> {
    const rows = await this.db.query<any>("SELECT * FROM discovery_runs WHERE caller = $1 ORDER BY id DESC LIMIT $2", [caller, limit]);
    return rows.map(toRun);
  }

  /**
   * Claims the oldest queued run (or one whose worker died) with row locking, so two workers never take the same run.
   * Not wrapped in a transaction: the single UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED) is atomic.
   */
  async claimRun(workerId: string): Promise<Run | null> {
    const now = this.now();
    const stale = new Date(now.getTime() - STALE_LOCK_MS);
    const rows = await this.db.query<any>(
      `UPDATE discovery_runs SET status = 'running', locked_at = $2, locked_by = $1, started_at = COALESCE(started_at, $2)
       WHERE id = (
         SELECT id FROM discovery_runs
         WHERE status = 'queued' OR (status = 'running' AND locked_at < $3)
         ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
       ) RETURNING *`,
      [workerId, now.toISOString(), stale.toISOString()],
    );
    return rows[0] ? toRun(rows[0]) : null;
  }

  /** Heartbeat and progress. Extends the lock so a long run is not mistaken for a dead one. */
  async saveProgress(id: number, cursor: object, stats: object): Promise<void> {
    await this.db.query("UPDATE discovery_runs SET cursor = $2::jsonb, stats = $3::jsonb, locked_at = $4 WHERE id = $1 AND status = 'running'", [
      id,
      JSON.stringify(cursor),
      JSON.stringify(stats),
      this.now().toISOString(),
    ]);
  }

  async finishRun(id: number, status: "completed" | "failed" | "cancelled", stats: object, error: string | null): Promise<void> {
    await this.db.query("UPDATE discovery_runs SET status = $2, stats = $3::jsonb, error = $4, finished_at = $5, locked_at = NULL WHERE id = $1", [
      id,
      status,
      JSON.stringify(stats),
      error,
      this.now().toISOString(),
    ]);
  }

  async cancelRun(caller: string, id: number): Promise<boolean> {
    const rows = await this.db.query(
      "UPDATE discovery_runs SET status = 'cancelled', finished_at = $3 WHERE caller = $1 AND id = $2 AND status IN ('queued','running') RETURNING id",
      [caller, id, this.now().toISOString()],
    );
    return rows.length > 0;
  }

  async isCancelled(id: number): Promise<boolean> {
    const rows = await this.db.query<{ status: string }>("SELECT status FROM discovery_runs WHERE id = $1", [id]);
    return rows[0]?.status === "cancelled";
  }

  // ── request log and caps ───────────────────────────────────────────────────
  async recordRequest(r: RequestRow): Promise<void> {
    await this.db.query(
      `INSERT INTO source_requests (ts, run_id, caller, source, host, purpose, query, http_status, outcome, latency_ms, items)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [this.now().toISOString(), r.runId, r.caller, r.source, r.host, r.purpose, r.query, r.httpStatus, r.outcome, r.latencyMs, r.items],
    );
  }

  /** Real network requests made on a caller's behalf today (UTC). Cache hits are not counted: they cost the source nothing. */
  async fetchRequestsToday(caller: string): Promise<number> {
    const rows = await this.db.query<{ n: string }>(
      "SELECT COUNT(*) AS n FROM source_requests WHERE caller = $1 AND purpose = 'fetch' AND ts >= date_trunc('day', $2::timestamptz)",
      [caller, this.now().toISOString()],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async dailyCap(caller: string): Promise<number | null> {
    const rows = await this.db.query<{ c: string }>("SELECT discovery_daily_request_cap AS c FROM callers WHERE id = $1", [caller]);
    return rows[0] ? Number(rows[0].c) : null;
  }

  async setDailyCap(caller: string, cap: number): Promise<boolean> {
    const rows = await this.db.query("UPDATE callers SET discovery_daily_request_cap = $2 WHERE id = $1 RETURNING id", [caller, cap]);
    return rows.length > 0;
  }

  // ── source state (kill switch) ─────────────────────────────────────────────
  async getSourceState(source: string): Promise<{ enabled: boolean; reason: string | null; until: string | null } | null> {
    const rows = await this.db.query<any>("SELECT enabled, disabled_reason, disabled_until FROM source_state WHERE source = $1", [source]);
    const r = rows[0];
    return r ? { enabled: r.enabled, reason: r.disabled_reason, until: r.disabled_until ? new Date(r.disabled_until).toISOString() : null } : null;
  }

  async setSourceState(source: string, enabled: boolean, reason: string | null, until: Date | null = null): Promise<void> {
    await this.db.query(
      `INSERT INTO source_state (source, enabled, disabled_reason, disabled_until, updated_at) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (source) DO UPDATE SET enabled = EXCLUDED.enabled, disabled_reason = EXCLUDED.disabled_reason,
         disabled_until = EXCLUDED.disabled_until, updated_at = EXCLUDED.updated_at`,
      [source, enabled, reason, until ? until.toISOString() : null, this.now().toISOString()],
    );
  }

  async recentSourceStats(source: string, minutes = 60): Promise<{ total: number; ok: number; empty: number; blocked: number; malformed: number; errors: number }> {
    const rows = await this.db.query<any>(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE outcome = 'ok') AS ok,
              COUNT(*) FILTER (WHERE outcome = 'empty') AS empty,
              COUNT(*) FILTER (WHERE outcome = 'blocked') AS blocked,
              COUNT(*) FILTER (WHERE outcome = 'malformed') AS malformed,
              COUNT(*) FILTER (WHERE outcome IN ('http_error','network_error')) AS errors
       FROM source_requests WHERE source = $1 AND purpose = 'fetch' AND ts >= $2::timestamptz`,
      [source, new Date(this.now().getTime() - minutes * 60_000).toISOString()],
    );
    const r = rows[0] ?? {};
    return { total: Number(r.total ?? 0), ok: Number(r.ok ?? 0), empty: Number(r.empty ?? 0), blocked: Number(r.blocked ?? 0), malformed: Number(r.malformed ?? 0), errors: Number(r.errors ?? 0) };
  }

  // ── shared suggestion cache ────────────────────────────────────────────────
  async getCachedSuggestions(source: string, language: string, country: string, queries: string[], ttlDays: number): Promise<Map<string, { text: string; rank: number; relevance?: number }[]>> {
    const out = new Map<string, { text: string; rank: number; relevance?: number }[]>();
    if (queries.length === 0) return out;
    const cutoff = new Date(this.now().getTime() - ttlDays * 86_400_000).toISOString();
    const rows = await this.db.query<any>(
      "SELECT query, items FROM suggestion_cache WHERE source = $1 AND language = $2 AND country = $3 AND query = ANY($4::text[]) AND fetched_at >= $5::timestamptz",
      [source, language, country, queries, cutoff],
    );
    for (const r of rows) out.set(r.query, r.items);
    return out;
  }

  /** Only genuine results are cached (including a legitimately empty list). Blocks and malformed responses never are. */
  async putCachedSuggestions(source: string, language: string, country: string, query: string, items: { text: string; rank: number; relevance?: number }[]): Promise<void> {
    await this.db.query(
      `INSERT INTO suggestion_cache (source, language, country, query, items, fetched_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6)
       ON CONFLICT (source, language, country, query) DO UPDATE SET items = EXCLUDED.items, fetched_at = EXCLUDED.fetched_at`,
      [source, language, country, query, JSON.stringify(items), this.now().toISOString()],
    );
  }

  // ── candidates ─────────────────────────────────────────────────────────────
  /**
   * Stores accepted sightings. Shared (public-source) phrases go to the shared pool; private ones are owned by one
   * caller. Rejected phrases are never persisted here: their rejection can depend on the seed or on one caller's
   * blocklist, so storing them in the shared pool could hide a legitimate discovery from someone else.
   */
  async upsertSightings(
    visibility: "shared" | "private",
    ownerCaller: string | null,
    locale: { language: string; country: string },
    items: AggregatedSighting[],
  ): Promise<number> {
    const accepted = items.filter((i) => !i.reject);
    if (accepted.length === 0) return 0;
    if ((visibility === "private") !== (ownerCaller !== null)) throw new Error("private candidates need an owner and shared ones must not have one");
    const nowIso = this.now().toISOString();

    // one row per canonical key (an INSERT cannot touch the same conflict target twice)
    const byKey = new Map<string, { phrase: string; isQuestion: boolean; total: number }>();
    for (const i of accepted) {
      const cur = byKey.get(i.canonicalKey);
      if (cur) cur.total += i.count;
      else byKey.set(i.canonicalKey, { phrase: i.phrase, isQuestion: i.isQuestion, total: i.count });
    }
    const keys = [...byKey.keys()];
    const idByKey = new Map<string, number>();
    const CHUNK = 400;
    for (let s = 0; s < keys.length; s += CHUNK) {
      const chunk = keys.slice(s, s + CHUNK);
      const params: unknown[] = [];
      const values = chunk.map((k, j) => {
        const v = byKey.get(k)!;
        const b = j * 10;
        params.push(k, v.phrase, locale.language, locale.country, v.isQuestion, visibility, ownerCaller, nowIso, nowIso, v.total);
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8}::timestamptz,$${b + 9}::timestamptz,$${b + 10})`;
      });
      const rows = await this.db.query<{ id: string; canonical_key: string }>(
        `INSERT INTO candidates (canonical_key, phrase, language, country, is_question, visibility, owner_caller, first_seen, last_seen, sighting_count)
         VALUES ${values.join(",")}
         ON CONFLICT (COALESCE(owner_caller, ''), language, country, canonical_key)
         DO UPDATE SET last_seen = EXCLUDED.last_seen, sighting_count = candidates.sighting_count + EXCLUDED.sighting_count
         RETURNING id, canonical_key`,
        params,
      );
      for (const r of rows) idByKey.set(r.canonical_key, Number(r.id));
    }

    for (let s = 0; s < accepted.length; s += CHUNK) {
      const chunk = accepted.slice(s, s + CHUNK);
      const params: unknown[] = [];
      const values = chunk.map((i, j) => {
        const b = j * 8;
        params.push(idByKey.get(i.canonicalKey), i.source, i.seedId, i.bestRank, i.maxRelevance, i.count, nowIso, nowIso);
        // explicit casts: untyped parameters inside a VALUES list default to text
        return `($${b + 1}::bigint,$${b + 2}::text,$${b + 3}::bigint,1,$${b + 4}::int,$${b + 5}::int,$${b + 6}::int,$${b + 7}::timestamptz,$${b + 8}::timestamptz)`;
      });
      // a seed deleted between fetch and flush would violate the foreign key; such sightings are simply dropped
      await this.db.query(
        `INSERT INTO candidate_sightings (candidate_id, source, seed_id, depth, best_rank, max_relevance, count, first_seen, last_seen)
         SELECT v.candidate_id, v.source, v.seed_id, v.depth, v.best_rank, v.max_relevance, v.count, v.first_seen, v.last_seen
         FROM (VALUES ${values.join(",")}) AS v(candidate_id, source, seed_id, depth, best_rank, max_relevance, count, first_seen, last_seen)
         WHERE v.seed_id IS NULL OR EXISTS (SELECT 1 FROM discovery_seeds d WHERE d.id = v.seed_id)
         ON CONFLICT (candidate_id, source, COALESCE(seed_id, 0)) DO UPDATE SET
           count = candidate_sightings.count + EXCLUDED.count,
           best_rank = CASE WHEN candidate_sightings.best_rank IS NULL THEN EXCLUDED.best_rank
                            WHEN EXCLUDED.best_rank IS NULL THEN candidate_sightings.best_rank
                            ELSE LEAST(candidate_sightings.best_rank, EXCLUDED.best_rank) END,
           max_relevance = CASE WHEN candidate_sightings.max_relevance IS NULL THEN EXCLUDED.max_relevance
                                WHEN EXCLUDED.max_relevance IS NULL THEN candidate_sightings.max_relevance
                                ELSE GREATEST(candidate_sightings.max_relevance, EXCLUDED.max_relevance) END,
           last_seen = EXCLUDED.last_seen`,
        params,
      );
    }

    const ids = [...idByKey.values()];
    await this.db.query(
      `UPDATE candidates c SET source_count = (SELECT COUNT(DISTINCT s.source) FROM candidate_sightings s WHERE s.candidate_id = c.id)
       WHERE c.id = ANY($1::bigint[])`,
      [ids],
    );
    return keys.length;
  }

  /**
   * Candidates visible to a caller: its own private ones, plus shared ones found through ITS seeds. Counts and sources
   * include only sightings from its own seeds, so nothing reveals what other callers searched for.
   */
  async listCandidates(caller: string, f: CandidateFilter = {}): Promise<CandidateView[]> {
    const params: unknown[] = [caller];
    const where: string[] = ["(c.owner_caller = $1 OR (c.visibility = 'shared' AND d.caller = $1))"];
    if (f.isQuestion !== undefined) {
      params.push(f.isQuestion);
      where.push(`c.is_question = $${params.length}`);
    }
    if (f.language) {
      params.push(f.language);
      where.push(`c.language = $${params.length}`);
    }
    if (f.seedId !== undefined) {
      params.push(f.seedId);
      where.push(`s.seed_id = $${params.length}`);
    }
    const having = f.minSources ? `HAVING COUNT(DISTINCT s.source) >= ${Math.max(1, Math.floor(f.minSources))}` : "";
    params.push(Math.min(Math.max(f.limit ?? 100, 1), 1000));
    const limitIdx = params.length;
    params.push(Math.max(f.offset ?? 0, 0));
    const offsetIdx = params.length;
    const rows = await this.db.query<any>(
      `SELECT c.id, c.phrase, c.language, c.country, c.is_question, c.visibility, c.first_seen, c.last_seen,
              COALESCE(SUM(s.count), 0) AS sighting_count, COUNT(DISTINCT s.source) AS source_count,
              MIN(s.best_rank) AS best_rank, MAX(s.max_relevance) AS max_relevance, array_agg(DISTINCT s.source) AS sources
       FROM candidates c
       JOIN candidate_sightings s ON s.candidate_id = c.id
       LEFT JOIN discovery_seeds d ON d.id = s.seed_id
       WHERE ${where.join(" AND ")}
       GROUP BY c.id ${having}
       ORDER BY COUNT(DISTINCT s.source) DESC, COALESCE(SUM(s.count), 0) DESC, c.id
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params,
    );
    return rows.map((r) => ({
      id: Number(r.id),
      phrase: r.phrase,
      language: r.language,
      country: r.country,
      isQuestion: r.is_question,
      visibility: r.visibility,
      firstSeen: new Date(r.first_seen).toISOString(),
      lastSeen: new Date(r.last_seen).toISOString(),
      sightingCount: Number(r.sighting_count),
      sourceCount: Number(r.source_count),
      sources: r.sources,
      bestRank: r.best_rank === null ? null : Number(r.best_rank),
      maxRelevance: r.max_relevance === null ? null : Number(r.max_relevance),
    }));
  }

  async countCandidatesForSeed(seedId: number): Promise<number> {
    const rows = await this.db.query<{ n: string }>("SELECT COUNT(DISTINCT candidate_id) AS n FROM candidate_sightings WHERE seed_id = $1", [seedId]);
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * Removes a caller's private candidates whose phrase no longer appears in any of the caller's remaining site data.
   * Called when a property is deleted, so questions mined from it do not outlive it.
   */
  async pruneOrphanPrivateCandidates(caller: string): Promise<number> {
    const rows = await this.db.query(
      `DELETE FROM candidates c
       WHERE c.owner_caller = $1 AND c.visibility = 'private'
         -- only candidates that came purely from site data; anything with another kind of sighting is left alone
         AND NOT EXISTS (SELECT 1 FROM candidate_sightings s WHERE s.candidate_id = c.id AND s.source NOT LIKE 'site\\_%')
         AND NOT EXISTS (
           SELECT 1 FROM site_queries q JOIN properties p ON p.id = q.property_id
           WHERE p.caller = $1 AND regexp_replace(lower(trim(q.query)), '\\s+', ' ', 'g') = c.phrase
         )
       RETURNING c.id`,
      [caller],
    );
    return rows.length;
  }

  /** Removes a caller's private candidates, for example when a property they were mined from is deleted. */
  async deletePrivateCandidates(caller: string, source: string): Promise<number> {
    const rows = await this.db.query(
      `DELETE FROM candidates c WHERE c.owner_caller = $1 AND c.visibility = 'private'
         AND NOT EXISTS (SELECT 1 FROM candidate_sightings s WHERE s.candidate_id = c.id AND s.source <> $2)
       RETURNING c.id`,
      [caller, source],
    );
    return rows.length;
  }
}
