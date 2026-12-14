// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { buildQueries, type SeedLine, type Technique } from "./expand";
import type { Outcome, RequestRecord } from "./metrics";
import { parseBingSuggest, parseGoogleSuggest, parseYoutubeSuggest, type ParseResult } from "./parsers";
import { isAllowed, parseRobots, type RobotsRules } from "./robots";

export interface EngineDef {
  id: string;
  host: string;
  /** Path (with query) that will be requested, used for the robots check. */
  buildUrl(query: string, seed: SeedLine): string;
  parse(raw: string): ParseResult;
}

const enc = encodeURIComponent;

export const ENGINES: Record<string, EngineDef> = {
  google: {
    id: "google",
    host: "suggestqueries.google.com",
    buildUrl: (q, s) => `https://suggestqueries.google.com/complete/search?client=chrome&q=${enc(q)}&hl=${enc(s.language)}&gl=${enc(s.country)}`,
    parse: parseGoogleSuggest,
  },
  youtube: {
    id: "youtube",
    host: "suggestqueries.google.com",
    buildUrl: (q, s) => `https://suggestqueries.google.com/complete/search?client=youtube&ds=yt&q=${enc(q)}&hl=${enc(s.language)}&gl=${enc(s.country)}`,
    parse: parseYoutubeSuggest,
  },
  bing: {
    id: "bing",
    host: "api.bing.com",
    buildUrl: (q, s) => `https://api.bing.com/osjson.aspx?query=${enc(q)}&mkt=${enc(`${s.language}-${s.country.toUpperCase()}`)}`,
    parse: parseBingSuggest,
  },
  // DuckDuckGo, Amazon and eBay are deliberately absent: their robots.txt says Disallow: /
  // (design section 2.4). They can be added after a deliberate review.
};

export interface RunOptions {
  seeds: SeedLine[];
  engines: string[];
  techniques: Technique[];
  spacingMs: number;
  jitterMs: number;
  /** Hard cap on requests per engine (excludes canaries and robots fetches). */
  maxRequestsPerEngine: number;
  userAgent: string;
  /** Re-run the canary every N requests. */
  canaryEvery: number;
  /** Consecutive unusable responses that open the breaker. */
  breakerThreshold: number;
}

export interface RunDeps {
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  rng: () => number;
  now: () => number;
  onRecord: (r: RequestRecord) => void;
  log: (line: string) => void;
}

export interface EngineOutcome {
  engine: string;
  status: "completed" | "capped" | "aborted" | "skipped";
  reason: string | null;
  requests: number;
}

const CANARY_QUERY = "weather";
const CANARY_MIN = 5;

/** Serialises and spaces requests per host so engines sharing a host (google, youtube) share one budget. */
class HostLane {
  private last = 0;
  private chain: Promise<void> = Promise.resolve();
  constructor(private spacing: number, private jitter: number, private deps: Pick<RunDeps, "sleep" | "rng" | "now">) {}
  wait(): Promise<void> {
    const next = this.chain.then(async () => {
      const gap = this.spacing + Math.floor(this.deps.rng() * this.jitter);
      const since = this.deps.now() - this.last;
      if (this.last !== 0 && since < gap) await this.deps.sleep(gap - since);
      this.last = this.deps.now();
    });
    this.chain = next.catch(() => undefined);
    return next;
  }
}

interface Fetched {
  outcome: Outcome;
  status: number | null;
  latencyMs: number | null;
  parsed: ParseResult | null;
}

async function doRequest(def: EngineDef, url: string, opts: RunOptions, deps: RunDeps): Promise<Fetched> {
  const t0 = deps.now();
  let res: Response;
  try {
    res = await deps.fetchImpl(url, { headers: { "User-Agent": opts.userAgent, Accept: "application/json,text/javascript,*/*" }, signal: AbortSignal.timeout(20_000) });
  } catch {
    return { outcome: "network_error", status: null, latencyMs: deps.now() - t0, parsed: null };
  }
  const latencyMs = deps.now() - t0;
  if (res.status === 429 || res.status === 403) return { outcome: "blocked", status: res.status, latencyMs, parsed: null };
  if (!res.ok) return { outcome: "http_error", status: res.status, latencyMs, parsed: null };
  const parsed = def.parse(await res.text());
  if (!parsed.ok) return { outcome: "malformed", status: res.status, latencyMs, parsed };
  return { outcome: parsed.suggestions.length === 0 ? "empty" : "ok", status: res.status, latencyMs, parsed };
}

async function checkRobots(def: EngineDef, sampleUrl: string, opts: RunOptions, deps: RunDeps): Promise<{ allowed: boolean; detail: string }> {
  let rules: RobotsRules;
  try {
    const res = await deps.fetchImpl(`https://${def.host}/robots.txt`, { headers: { "User-Agent": opts.userAgent }, signal: AbortSignal.timeout(15_000) });
    // RFC 9309: a 4xx robots.txt is "unavailable": the crawler may access any resource. A 5xx is
    // "unreachable": assume complete disallow. 429 is treated like a server failure (conservative).
    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      return { allowed: true, detail: `no usable robots.txt (HTTP ${res.status}): allowed under RFC 9309` };
    }
    if (!res.ok) return { allowed: false, detail: `robots.txt returned HTTP ${res.status}: treating as not allowed` };
    rules = parseRobots(await res.text(), opts.userAgent);
  } catch {
    return { allowed: false, detail: "robots.txt could not be fetched: treating as not allowed" };
  }
  const u = new URL(sampleUrl);
  const allowed = isAllowed(rules, u.pathname + u.search);
  return { allowed, detail: allowed ? "robots.txt allows the suggest path" : "robots.txt DISALLOWS the suggest path" };
}

async function runEngine(def: EngineDef, lane: HostLane, opts: RunOptions, deps: RunDeps): Promise<EngineOutcome> {
  const first = opts.seeds[0];
  if (!first) return { engine: def.id, status: "skipped", reason: "no seeds", requests: 0 };

  const robots = await checkRobots(def, def.buildUrl("test", first), opts, deps);
  deps.log(`[${def.id}] robots: ${robots.detail}`);
  if (!robots.allowed) return { engine: def.id, status: "skipped", reason: robots.detail, requests: 0 };

  const canary = async (label: string): Promise<boolean> => {
    await lane.wait();
    const r = await doRequest(def, def.buildUrl(CANARY_QUERY, first), opts, deps);
    const ok = r.outcome === "ok" && r.parsed?.ok === true && r.parsed.suggestions.length >= CANARY_MIN;
    deps.log(`[${def.id}] canary (${label}): ${ok ? "ok" : `FAILED (${r.outcome}, http ${r.status ?? "-"})`}`);
    return ok;
  };

  if (!(await canary("start"))) return { engine: def.id, status: "aborted", reason: "canary failed before starting", requests: 0 };

  let requests = 0;
  let consecutiveBad = 0;
  for (const seed of opts.seeds) {
    for (const pq of buildQueries(seed.phrase, opts.techniques, seed.language)) {
      if (requests >= opts.maxRequestsPerEngine) return { engine: def.id, status: "capped", reason: `reached ${opts.maxRequestsPerEngine} requests`, requests };
      if (requests > 0 && requests % opts.canaryEvery === 0 && !(await canary(`after ${requests}`))) {
        return { engine: def.id, status: "aborted", reason: `canary failed after ${requests} requests: possible silent block`, requests };
      }
      await lane.wait();
      const r = await doRequest(def, def.buildUrl(pq.query, seed), opts, deps);
      requests++;
      deps.onRecord({
        engine: def.id,
        seed: seed.phrase,
        category: seed.category,
        technique: pq.technique,
        query: pq.query,
        outcome: r.outcome,
        httpStatus: r.status,
        latencyMs: r.latencyMs,
        suggestions: r.parsed?.ok ? r.parsed.suggestions.map((s) => s.text) : [],
        ...(r.parsed && !r.parsed.ok ? { parseFailure: r.parsed.reason } : {}),
      });
      if (r.outcome === "blocked") return { engine: def.id, status: "aborted", reason: `HTTP ${r.status} received: stopping immediately`, requests };
      // empty is legitimate (sensitive or odd queries); only unusable responses count toward the breaker
      if (r.outcome === "ok" || r.outcome === "empty") consecutiveBad = 0;
      else if (++consecutiveBad >= opts.breakerThreshold) {
        return { engine: def.id, status: "aborted", reason: `${consecutiveBad} consecutive unusable responses (last: ${r.outcome})`, requests };
      }
    }
  }
  return { engine: def.id, status: "completed", reason: null, requests };
}

/** Runs each engine concurrently, each on its host's shared lane. */
export async function runMeasurement(opts: RunOptions, deps: RunDeps): Promise<EngineOutcome[]> {
  const lanes = new Map<string, HostLane>();
  const defs = opts.engines.map((id) => {
    const def = ENGINES[id];
    if (!def) throw new Error(`unknown engine "${id}". Available: ${Object.keys(ENGINES).join(", ")}`);
    return def;
  });
  for (const d of defs) if (!lanes.has(d.host)) lanes.set(d.host, new HostLane(opts.spacingMs, opts.jitterMs, deps));
  return Promise.all(defs.map((d) => runEngine(d, lanes.get(d.host)!, opts, deps)));
}

export function estimateRequests(opts: Pick<RunOptions, "seeds" | "techniques" | "engines" | "maxRequestsPerEngine">): { perEngine: number; total: number } {
  // Sum per seed: the question technique depends on the seed's language.
  const all = opts.seeds.reduce((n, s) => n + buildQueries(s.phrase, opts.techniques, s.language).length, 0);
  const perEngine = Math.min(all, opts.maxRequestsPerEngine);
  return { perEngine, total: perEngine * opts.engines.length };
}
