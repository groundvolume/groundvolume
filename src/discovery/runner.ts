// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "../db";
import { buildQueries, type Technique } from "../d0/expand";
import { normaliseKeyword } from "../keywords";
import { classifyPhrase, SightingAggregator } from "./pipeline";
import type { Politeness } from "./politeness";
import { SOURCES, type SuggestSource } from "./sources";
import type { DiscoveryStore, Run, Seed } from "./store";

export interface RunnerConfig {
  /** Cached suggestions older than this are fetched again. */
  cacheTtlDays: number;
  /** Write candidates and progress every N planned queries. */
  flushEvery: number;
  /** Re-check the canary every N real requests to catch a silent block mid-run. */
  canaryEvery: number;
  /** Check for cancellation every N planned queries. */
  cancelCheckEvery: number;
}

export const DEFAULT_RUNNER: RunnerConfig = { cacheTtlDays: 14, flushEvery: 50, canaryEvery: 200, cancelCheckEvery: 25 };

interface SourceStats {
  status: "pending" | "completed" | "capped" | "aborted" | "skipped";
  reason: string | null;
  requests: number;
  cacheHits: number;
  empty: number;
}

export interface RunStats {
  requests: number;
  cacheHits: number;
  accepted: number;
  rejected: Record<string, number>;
  rejectedSamples: Record<string, string[]>;
  sources: Record<string, SourceStats>;
  siteQuestions: number;
  warnings: string[];
  incompleteReason: string | null;
}

const emptyStats = (): RunStats => ({ requests: 0, cacheHits: 0, accepted: 0, rejected: {}, rejectedSamples: {}, sources: {}, siteQuestions: 0, warnings: [], incompleteReason: null });

interface Cursor {
  sourceIndex: number;
  seedIndex: number;
}

export class DiscoveryRunner {
  constructor(
    private store: DiscoveryStore,
    private politeness: Politeness,
    private db: Db,
    private cfg: RunnerConfig = DEFAULT_RUNNER,
    private log: (line: string) => void = () => {},
  ) {}

  /** Executes a claimed run to a terminal status. Never throws for source problems; those are recorded in the run. */
  async processRun(run: Run): Promise<void> {
    try {
      await this.execute(run);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log(`[discovery] run ${run.id} crashed: ${msg}`);
      await this.store.finishRun(run.id, "failed", { ...(run.stats as object) }, `internal error: ${msg}`);
    }
  }

  private async execute(run: Run): Promise<void> {
    const stats: RunStats = { ...emptyStats(), ...(run.stats as Partial<RunStats>) };
    const cursor: Cursor = { sourceIndex: Number(run.cursor.sourceIndex ?? 0), seedIndex: Number(run.cursor.seedIndex ?? 0) };
    const seeds = await this.store.getSeeds(run.caller, run.seedIds);
    const ctx = { runId: run.id, caller: run.caller };

    if (seeds.length === 0 && !run.includeSiteQuestions) {
      return this.store.finishRun(run.id, "failed", stats, "none of the run's seeds exist any more");
    }
    const unknown = run.sources.filter((id) => !SOURCES[id]);
    if (unknown.length > 0) {
      // A run that names a source that does not exist must fail loudly, not "complete" with nothing done.
      return this.store.finishRun(run.id, "failed", stats, `unknown source(s): ${unknown.join(", ")}. Available: ${Object.keys(SOURCES).join(", ")}`);
    }
    const sources = run.sources.map((id) => SOURCES[id]).filter((s): s is SuggestSource => !!s);
    const techniques = run.techniques as Technique[];
    const dailyCap = (await this.store.dailyCap(run.caller)) ?? 0;
    let usedToday = await this.store.fetchRequestsToday(run.caller);
    let runRequests = stats.requests;
    let stopAll = false;

    for (let si = cursor.sourceIndex; si < sources.length && !stopAll && seeds.length > 0; si++) {
      const src = sources[si]!;
      const st = (stats.sources[src.id] ??= { status: "pending", reason: null, requests: 0, cacheHits: 0, empty: 0 });

      const avail = await this.politeness.availability(src);
      if (!avail.available) {
        st.status = "skipped";
        st.reason = avail.reason;
        continue;
      }
      const robots = await this.politeness.robotsAllows(src, src.buildUrl("test", { language: seeds[0]!.language, country: seeds[0]!.country }), ctx);
      if (!robots.allowed) {
        st.status = "skipped";
        st.reason = robots.detail;
        continue;
      }
      if (!(await this.politeness.canary(src, ctx))) {
        st.status = "aborted";
        st.reason = "canary failed before starting: possible block or changed endpoint";
        continue;
      }

      const startSeed = si === cursor.sourceIndex ? cursor.seedIndex : 0;
      sourceLoop: for (let di = startSeed; di < seeds.length; di++) {
        const seed = seeds[di]!;
        const locale = { language: seed.language, country: seed.country };
        const planned = dedupeQueries(buildQueries(seed.phrase, techniques, seed.language));
        const cached = await this.store.getCachedSuggestions(src.id, seed.language, seed.country, planned.map((q) => q.key), this.cfg.cacheTtlDays);
        const agg = new SightingAggregator();
        const seedKeys = new Set<string>();

        const flush = async () => {
          const drained = agg.drain();
          if (drained.length > 0) await this.store.upsertSightings("shared", null, locale, drained);
          await this.store.saveProgress(run.id, { sourceIndex: si, seedIndex: di }, stats);
        };

        for (let qi = 0; qi < planned.length; qi++) {
          const pq = planned[qi]!;
          if (qi % this.cfg.cancelCheckEvery === 0 && (await this.store.isCancelled(run.id))) {
            await flush();
            return; // a cancelled run keeps its partial results; the status was already set by cancelRun
          }
          if (seedKeys.size >= run.maxCandidatesPerSeed) {
            stats.warnings.push(`seed "${seed.phrase}" reached the per-seed candidate cap (${run.maxCandidatesPerSeed})`);
            break;
          }

          let items = cached.get(pq.key);
          if (items) {
            stats.cacheHits++;
            st.cacheHits++;
          } else {
            if (runRequests >= run.maxRequests) {
              st.status = "capped";
              st.reason = `reached the run's request budget (${run.maxRequests})`;
              await flush();
              break sourceLoop;
            }
            if (usedToday >= dailyCap) {
              st.status = "capped";
              st.reason = "daily request cap reached";
              stats.incompleteReason = `daily discovery request cap (${dailyCap}) reached; re-run after the cap resets or ask the operator to raise it`;
              stopAll = true;
              await flush();
              break sourceLoop;
            }
            if (runRequests > 0 && runRequests % this.cfg.canaryEvery === 0 && !(await this.politeness.canary(src, ctx))) {
              st.status = "aborted";
              st.reason = `canary failed after ${runRequests} requests: possible silent block`;
              await flush();
              break sourceLoop;
            }
            const res = await this.politeness.fetch(src, pq.query, locale, ctx);
            runRequests++;
            usedToday++;
            stats.requests++;
            st.requests++;
            if (res.outcome === "ok" || res.outcome === "empty") {
              items = res.parsed && res.parsed.ok ? res.parsed.suggestions.map((s) => ({ text: s.text, rank: s.rank, ...(s.relevance !== undefined ? { relevance: s.relevance } : {}) })) : [];
              if (res.outcome === "empty") st.empty++;
              // only genuine answers are cached; blocks, malformed pages and errors never are
              await this.store.putCachedSuggestions(src.id, seed.language, seed.country, pq.key, items);
            } else {
              if (await this.politeness.isOpen(src)) {
                const state = await this.store.getSourceState(src.id);
                st.status = "aborted";
                st.reason = state?.reason ?? `source stopped after ${res.outcome}`;
                await flush();
                break sourceLoop;
              }
              continue; // an isolated unusable response: skip this query, keep going
            }
          }

          for (const it of items) {
            const c = classifyPhrase(it.text, { language: seed.language, seedPhrase: seed.phrase, blocklist: run.blocklist });
            if (c.reject) {
              stats.rejected[c.reject] = (stats.rejected[c.reject] ?? 0) + 1;
              const samples = (stats.rejectedSamples[c.reject] ??= []);
              if (samples.length < 5) samples.push(c.phrase);
            } else {
              stats.accepted++;
              seedKeys.add(c.canonicalKey);
            }
            agg.add({ phrase: c.phrase, canonicalKey: c.canonicalKey, isQuestion: c.isQuestion, reject: c.reject, source: src.id, seedId: seed.id, rank: it.rank, relevance: it.relevance ?? null });
          }
          if ((qi + 1) % this.cfg.flushEvery === 0) await flush();
        }
        await flush();
      }
      if (st.status === "pending") st.status = "completed";
    }

    if (run.includeSiteQuestions && !stopAll) {
      stats.siteQuestions = await this.mineSiteQuestions(run, seeds);
    }

    // Final status. A run whose sources all failed must not look successful.
    const results = Object.values(stats.sources);
    const produced = stats.accepted > 0 || stats.siteQuestions > 0;
    const unusable = results.length > 0 && results.every((s) => s.status === "skipped" || s.status === "aborted");
    for (const [id, s] of Object.entries(stats.sources)) {
      if (s.status === "skipped" || s.status === "aborted") stats.warnings.push(`${id}: ${s.status} (${s.reason})`);
    }
    if (stats.incompleteReason) return this.store.finishRun(run.id, "failed", stats, stats.incompleteReason);
    if (!produced && unusable) {
      const why = results.map((s) => s.reason).filter(Boolean).join("; ");
      return this.store.finishRun(run.id, "failed", stats, `no source could be used: ${why}`);
    }
    return this.store.finishRun(run.id, "completed", stats, null);
  }

  /**
   * Question-shaped queries from the caller's OWN site data (Search Console, Bing own-site). They become PRIVATE
   * candidates: never merged into the shared pool, never visible to another caller.
   */
  private async mineSiteQuestions(run: Run, seeds: Seed[]): Promise<number> {
    const locale = { language: seeds[0]?.language ?? "en", country: seeds[0]?.country ?? "us" };
    const rows = await this.db.query<{ query: string; source: string }>(
      `SELECT q.query, q.source FROM site_queries q JOIN properties p ON p.id = q.property_id
       WHERE p.caller = $1 AND q.impressions > 0`,
      [run.caller],
    );
    const agg = new SightingAggregator();
    let n = 0;
    for (const r of rows) {
      const c = classifyPhrase(r.query, { language: locale.language, blocklist: run.blocklist });
      if (c.reject || !c.isQuestion) continue;
      agg.add({ phrase: c.phrase, canonicalKey: c.canonicalKey, isQuestion: true, reject: null, source: `site_${r.source}`, seedId: null, rank: null, relevance: null });
      n++;
    }
    const drained = agg.drain();
    if (drained.length > 0) await this.store.upsertSightings("private", run.caller, locale, drained);
    return n;
  }
}

function dedupeQueries(planned: { query: string; technique: string }[]): { query: string; technique: string; key: string }[] {
  const seen = new Set<string>();
  const out: { query: string; technique: string; key: string }[] = [];
  for (const p of planned) {
    const key = normaliseKeyword(p.query);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...p, key });
  }
  return out;
}
