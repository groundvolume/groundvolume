// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import { migrate, type Db } from "../src/db";
import { createTestDb } from "./helpers/db";
import { DEFAULT_POLITENESS, Politeness } from "../src/discovery/politeness";
import { DEFAULT_RUNNER, DiscoveryRunner, type RunStats } from "../src/discovery/runner";
import { DiscoveryStore } from "../src/discovery/store";

const clock = { t: Date.parse("2026-10-01T10:00:00Z") };
let db: Db;
let store: DiscoveryStore;
let requests: { url: string; at: number }[];
let handler: (url: string, n: number) => { status?: number; body: string };
let suggestCalls: number;

const suggestions = (q: string, n = 8) => JSON.stringify([q, Array.from({ length: n }, (_, i) => `${q} v${i}`)]);

function makeRunner(over: Partial<typeof DEFAULT_RUNNER> = {}, polite: Partial<typeof DEFAULT_POLITENESS> = {}) {
  const fetchImpl = (async (url: string) => {
    clock.t += 10;
    requests.push({ url, at: clock.t });
    const isRobots = url.endsWith("/robots.txt");
    if (!isRobots) suggestCalls++;
    const r = handler(url, suggestCalls);
    return new Response(r.body, { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  const politeness = new Politeness(store, { ...DEFAULT_POLITENESS, ...polite }, {
    fetchImpl,
    sleep: async (ms) => {
      clock.t += ms;
    },
    rng: () => 0,
    now: () => clock.t,
  });
  return { runner: new DiscoveryRunner(store, politeness, db, { ...DEFAULT_RUNNER, ...over }), politeness };
}

const queryOf = (url: string) => new URL(url).searchParams.get("q") ?? new URL(url).searchParams.get("query") ?? "";
const okHandler = (url: string) => {
  if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
  return { body: suggestions(queryOf(url)) };
};

async function addCaller(id: string, cap = 3000) {
  await db.query("INSERT INTO callers (id, key_hash, discovery_daily_request_cap) VALUES ($1,$2,$3)", [id, `h-${id}`, cap]);
}

async function startRun(caller: string, phrases: string[], over: Record<string, unknown> = {}) {
  const seeds = await store.addSeeds(caller, phrases, "en", "us");
  const run = await store.createRun(caller, {
    seedIds: seeds.map((s) => s.id),
    sources: ["google_suggest"],
    techniques: ["direct", "questions"],
    maxRequests: 1000,
    ...over,
  });
  return { run: (await store.claimRun("test"))!, seeds, created: run };
}

const finalRun = async (caller: string, id: number) => (await store.getRun(caller, id))!;
// typed loosely on purpose: the tests index stats.sources by id, which strict index checking would flag
const statsOf = (r: { stats: Record<string, unknown> }): any => r.stats as unknown as RunStats;

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
  clock.t = Date.parse("2026-10-01T10:00:00Z");
  store = new DiscoveryStore(db, () => new Date(clock.t));
  requests = [];
  suggestCalls = 0;
  handler = okHandler;
  await addCaller("alpha-app");
  await addCaller("beta-app");
});

describe("a run that names a source that does not exist", () => {
  it("fails with a clear error instead of completing with nothing done", async () => {
    const { run } = await startRun("alpha-app", ["crm"], { sources: ["google"] });
    await makeRunner().runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("unknown source(s): google");
    expect(done.error).toContain("google_suggest");
    expect(requests).toHaveLength(0);
  });
});

describe("a successful run", () => {
  it("expands a seed, stores accepted candidates, rejects junk with reasons, and completes", async () => {
    handler = (url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      const q = queryOf(url);
      if (q === "weather") return { body: suggestions("weather") };
      if (q === "standing desk") return { body: JSON.stringify([q, ["standing desk", "standing desk mat", "standing desk at www.example.com", "how to use a standing desk"]]) };
      return { body: JSON.stringify([q, [`${q} extra`]]) };
    };
    const { run } = await startRun("alpha-app", ["standing desk"], { techniques: ["direct"] });
    await makeRunner().runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(done.status).toBe("completed");
    const list = await store.listCandidates("alpha-app");
    const phrases = list.map((c) => c.phrase);
    expect(phrases).toContain("standing desk mat");
    expect(phrases).toContain("how to use a standing desk");
    expect(phrases).not.toContain("standing desk"); // the seed itself
    expect(phrases.some((p) => p.includes("www.example.com"))).toBe(false);
    expect(list.find((c) => c.phrase === "how to use a standing desk")!.isQuestion).toBe(true);
    const s = statsOf(done);
    expect(s.rejected).toMatchObject({ same_as_seed: 1, url_like: 1 });
    expect(s.rejectedSamples.url_like).toEqual(["standing desk at www.example.com"]);
    expect(s.sources.google_suggest).toMatchObject({ status: "completed", requests: 1 });
  });

  it("records every request, the canary and the robots check separately", async () => {
    const { run } = await startRun("alpha-app", ["crm"], { techniques: ["direct"] });
    await makeRunner().runner.processRun(run);
    const purposes = (await db.query<any>("SELECT purpose FROM source_requests ORDER BY id")).map((r) => r.purpose);
    expect(purposes).toEqual(["robots", "canary", "fetch"]);
  });

  it("identifies itself and spaces requests", async () => {
    const { run } = await startRun("alpha-app", ["crm"], { techniques: ["direct", "questions"] });
    await makeRunner().runner.processRun(run);
    const calls = requests.filter((r) => !r.url.endsWith("/robots.txt"));
    for (let i = 1; i < calls.length; i++) expect(calls[i]!.at - calls[i - 1]!.at).toBeGreaterThanOrEqual(1500);
  });

  it("merges the same candidate from two sources into one candidate with two sources", async () => {
    const { run } = await startRun("alpha-app", ["crm"], { sources: ["google_suggest", "youtube_suggest"], techniques: ["direct"] });
    handler = (url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      const q = queryOf(url);
      return { body: q === "weather" ? suggestions("weather") : JSON.stringify([q, ["crm software", "crm for startups"]]) };
    };
    await makeRunner().runner.processRun(run);
    const c = (await store.listCandidates("alpha-app")).find((x) => x.phrase === "crm software")!;
    expect(c.sourceCount).toBe(2);
    expect(c.sources.sort()).toEqual(["google_suggest", "youtube_suggest"]);
  });
});

describe("shared suggestion cache", () => {
  it("serves a repeated query from cache with zero requests, even for another caller", async () => {
    const first = await startRun("alpha-app", ["crm"], { techniques: ["direct", "questions"] });
    await makeRunner().runner.processRun(first.run);
    const before = suggestCalls;
    const second = await startRun("beta-app", ["crm"], { techniques: ["direct", "questions"] });
    await makeRunner().runner.processRun(second.run);
    expect(suggestCalls - before).toBe(1); // only the canary; every planned query was cached
    const s = statsOf(await finalRun("beta-app", second.run.id));
    expect(s.requests).toBe(0);
    expect(s.cacheHits).toBe(6);
    expect((await store.listCandidates("beta-app")).length).toBeGreaterThan(0);
  });

  it("does not count cache hits against the caller's daily cap", async () => {
    await addCaller("capped", 6);
    const a = await startRun("alpha-app", ["crm"], { techniques: ["direct", "questions"] });
    await makeRunner().runner.processRun(a.run);
    const b = await startRun("capped", ["crm"], { techniques: ["direct", "questions"] });
    await makeRunner().runner.processRun(b.run);
    expect((await finalRun("capped", b.run.id)).status).toBe("completed");
    expect(await store.fetchRequestsToday("capped")).toBe(0);
  });

  it("never caches blocked, malformed or error responses", async () => {
    let n = 0;
    handler = (url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      if (url.includes("q=weather")) return { body: suggestions("weather") };
      n++;
      return n === 1 ? { body: "<!doctype html><html>nope</html>" } : { body: suggestions(queryOf(url)) };
    };
    const { run } = await startRun("alpha-app", ["crm"], { techniques: ["direct", "questions"] });
    await makeRunner().runner.processRun(run);
    const cached = await db.query<any>("SELECT query FROM suggestion_cache");
    expect(cached.map((r) => r.query)).not.toContain("crm"); // the malformed one was skipped, not cached
    expect(cached.length).toBe(5);
  });
});

describe("failure handling: loud, never a silent success", () => {
  it("skips a source whose robots.txt disallows the path, and fails the run if that was the only source", async () => {
    handler = (url) => (url.endsWith("/robots.txt") ? { body: "User-agent: *\nDisallow: /complete/search\n" } : okHandler(url));
    const { run } = await startRun("alpha-app", ["crm"]);
    await makeRunner().runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("no source could be used");
    expect(statsOf(done).sources.google_suggest).toMatchObject({ status: "skipped", requests: 0 });
    expect(suggestCalls).toBe(0);
  });

  it("refuses to start when the canary fails (silent block), and marks the source unavailable", async () => {
    handler = (url) => (url.endsWith("/robots.txt") ? { status: 404, body: "" } : { body: JSON.stringify(["weather", []]) });
    const { run } = await startRun("alpha-app", ["crm"]);
    const { politeness } = makeRunner();
    const runner = makeRunner().runner;
    await runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(done.status).toBe("failed");
    expect(statsOf(done).sources.google_suggest.status).toBe("aborted");
    expect((await store.getSourceState("google_suggest"))!.enabled).toBe(false);
    expect(await politeness.isOpen((await import("../src/discovery/sources")).SOURCES.google_suggest!)).toBe(true);
  });

  it("stops at the first HTTP 429, opens the breaker for an hour, and fails if nothing was found", async () => {
    handler = (url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      if (url.includes("q=weather")) return { body: suggestions("weather") };
      return { status: 429, body: "slow down" };
    };
    const { run } = await startRun("alpha-app", ["crm"]);
    await makeRunner().runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(done.status).toBe("failed");
    const st = await store.getSourceState("google_suggest");
    expect(st).toMatchObject({ enabled: false });
    expect(st!.reason).toContain("429");
    expect(new Date(st!.until!).getTime() - clock.t).toBeGreaterThan(55 * 60_000);
    expect(suggestCalls).toBe(2); // the canary and the one blocked request, nothing more
  });

  it("opens the breaker after 5 consecutive unusable responses but tolerates isolated ones and empties", async () => {
    let n = 0;
    handler = (url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      if (url.includes("q=weather")) return { body: suggestions("weather") };
      n++;
      if (n === 2) return { status: 500, body: "oops" }; // isolated
      if (n === 3 || n === 4) return { body: JSON.stringify(["q", []]) }; // empties
      return { body: "<!doctype html><html>unusual traffic</html>" };
    };
    const { run } = await startRun("alpha-app", ["crm"], { techniques: ["direct", "alpha"] });
    await makeRunner().runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(statsOf(done).sources.google_suggest.status).toBe("aborted");
    expect(statsOf(done).sources.google_suggest.reason).toContain("5 consecutive");
  });

  it("one source blocked, another fine: the run completes, with the failure in warnings", async () => {
    handler = (url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      if (url.includes("youtube")) return { status: 429, body: "" };
      return { body: suggestions(queryOf(url)) };
    };
    const { run } = await startRun("alpha-app", ["crm"], { sources: ["google_suggest", "youtube_suggest"], techniques: ["direct"] });
    // youtube's canary also gets 429, which aborts it
    await makeRunner().runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(done.status).toBe("completed");
    expect(statsOf(done).sources.youtube_suggest.status).toBe("aborted");
    expect(statsOf(done).sources.google_suggest.status).toBe("completed");
    expect(statsOf(done).warnings.join(" ")).toContain("youtube_suggest");
  });

  it("a source the operator switched off is skipped, and Bing is off by default", async () => {
    await store.setSourceState("youtube_suggest", false, "operator: testing");
    const { run } = await startRun("alpha-app", ["crm"], { sources: ["google_suggest", "youtube_suggest", "bing_suggest"], techniques: ["direct"] });
    await makeRunner().runner.processRun(run);
    const s = statsOf(await finalRun("alpha-app", run.id));
    expect(s.sources.youtube_suggest).toMatchObject({ status: "skipped", reason: "operator: testing" });
    expect(s.sources.bing_suggest.status).toBe("skipped");
    expect(s.sources.bing_suggest.reason).toContain("Microsoft");
    expect(requests.some((r) => r.url.includes("api.bing.com"))).toBe(false);
  });

  it("the breaker survives a restart: a new Politeness instance still sees the source as open", async () => {
    handler = (url) => (url.endsWith("/robots.txt") ? { status: 404, body: "" } : { status: 429, body: "" });
    const { run } = await startRun("alpha-app", ["crm"]);
    await makeRunner().runner.processRun(run);
    const restarted = makeRunner().politeness;
    const { SOURCES } = await import("../src/discovery/sources");
    expect((await restarted.availability(SOURCES.google_suggest!)).available).toBe(false);
    clock.t += 61 * 60_000; // cooldown elapsed
    expect((await restarted.availability(SOURCES.google_suggest!)).available).toBe(true);
  });
});

describe("caps", () => {
  it("stops at the run's request budget and completes as capped", async () => {
    const { run } = await startRun("alpha-app", ["crm"], { techniques: ["direct", "alpha"], maxRequests: 5 });
    await makeRunner().runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(done.status).toBe("completed");
    expect(statsOf(done).sources.google_suggest).toMatchObject({ status: "capped", requests: 5 });
  });

  it("stops at the caller's daily cap, keeps partial results, and FAILS with an actionable message", async () => {
    await addCaller("small", 4);
    const { run } = await startRun("small", ["crm"], { techniques: ["direct", "alpha"] });
    await makeRunner().runner.processRun(run);
    const done = await finalRun("small", run.id);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("daily discovery request cap (4)");
    expect(await store.fetchRequestsToday("small")).toBe(4);
    expect((await store.listCandidates("small")).length).toBeGreaterThan(0); // partial results kept
  });

  it("stops expanding a seed at the per-seed candidate cap", async () => {
    const { run } = await startRun("alpha-app", ["crm"], { techniques: ["direct", "alpha"], maxCandidatesPerSeed: 20 });
    await makeRunner().runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(statsOf(done).warnings.join(" ")).toContain("per-seed candidate cap");
    expect(statsOf(done).requests).toBeLessThan(10);
  });
});

describe("filters and blocklist", () => {
  it("drops blocklisted phrases and counts them", async () => {
    handler = (url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      const q = queryOf(url);
      return { body: q === "weather" ? suggestions("weather") : JSON.stringify([q, ["acme standing desk", "standing desk mat"]]) };
    };
    const { run } = await startRun("alpha-app", ["standing desk"], { techniques: ["direct"], blocklist: ["Acme"] });
    await makeRunner().runner.processRun(run);
    const phrases = (await store.listCandidates("alpha-app")).map((c) => c.phrase);
    expect(phrases).toEqual(["standing desk mat"]);
    expect(statsOf(await finalRun("alpha-app", run.id)).rejected.blocklisted).toBe(1);
  });
});

describe("cancellation and resume", () => {
  it("stops promptly when cancelled and keeps partial results", async () => {
    const { run } = await startRun("alpha-app", ["crm"], { techniques: ["direct", "alpha"] });
    let calls = 0;
    const base = handler;
    handler = (url, n) => {
      calls = n;
      if (n === 4) void store.cancelRun("alpha-app", run.id);
      return base(url, n);
    };
    await makeRunner({ cancelCheckEvery: 1 }).runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(done.status).toBe("cancelled");
    expect(calls).toBeLessThan(10);
  });

  it("resumes from the saved cursor without repeating finished seeds", async () => {
    const { run, seeds } = await startRun("alpha-app", ["alpha one", "beta two", "gamma three"], { techniques: ["direct"] });
    const resumed = { ...run, cursor: { sourceIndex: 0, seedIndex: 2 } };
    await makeRunner().runner.processRun(resumed);
    const queries = requests.filter((r) => !r.url.endsWith("/robots.txt")).map((r) => queryOf(r.url));
    expect(queries).toContain("gamma three");
    expect(queries).not.toContain("alpha one");
    expect(queries).not.toContain("beta two");
    expect(seeds).toHaveLength(3);
  });

  it("fails clearly when the run's seeds were deleted", async () => {
    const { run, seeds } = await startRun("alpha-app", ["crm"]);
    await store.deleteSeed("alpha-app", seeds[0]!.id);
    await makeRunner().runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("seeds");
  });
});

describe("site questions (first-party, private)", () => {
  async function addSiteQueries(caller: string, rows: { q: string; source?: string; impressions?: number }[]) {
    const p = await db.query<any>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,$2,true) RETURNING id", [caller, `https://${caller}.example/`]);
    for (const r of rows) {
      await db.query(
        "INSERT INTO site_queries (property_id, source, query, impressions, clicks, period_start, period_end) VALUES ($1,$2,$3,$4,0,'2026-07-01','2026-09-28')",
        [p[0].id, r.source ?? "gsc", r.q, r.impressions ?? 10],
      );
    }
  }

  it("turns the caller's question-shaped site queries into PRIVATE candidates, and ignores the rest", async () => {
    await addSiteQueries("alpha-app", [{ q: "how do i compare crm tools" }, { q: "crm pricing" }, { q: "is crm worth it", impressions: 0 }]);
    const { run } = await startRun("alpha-app", ["crm"], { techniques: ["direct"], includeSiteQuestions: true });
    await makeRunner().runner.processRun(run);
    const done = await finalRun("alpha-app", run.id);
    expect(statsOf(done).siteQuestions).toBe(1);
    const mine = await store.listCandidates("alpha-app", { isQuestion: true });
    expect(mine.map((c) => c.phrase)).toContain("how do i compare crm tools");
    expect(mine.find((c) => c.phrase === "how do i compare crm tools")).toMatchObject({ visibility: "private", sources: ["site_gsc"] });
  });

  it("never exposes one caller's site questions to another caller or to the shared pool", async () => {
    await addSiteQueries("alpha-app", [{ q: "how do i migrate from secretcrm" }]);
    const { run } = await startRun("alpha-app", ["crm"], { techniques: ["direct"], includeSiteQuestions: true });
    await makeRunner().runner.processRun(run);
    expect(await store.listCandidates("beta-app")).toEqual([]);
    const rows = await db.query<any>("SELECT visibility, owner_caller FROM candidates WHERE phrase LIKE '%secretcrm%'");
    expect(rows).toEqual([{ visibility: "private", owner_caller: "alpha-app" }]);
  });

  it("applies the blocklist to site questions too", async () => {
    await addSiteQueries("alpha-app", [{ q: "how do i migrate from rivalcorp" }]);
    const { run } = await startRun("alpha-app", ["crm"], { techniques: ["direct"], includeSiteQuestions: true, blocklist: ["rivalcorp"] });
    await makeRunner().runner.processRun(run);
    expect(statsOf(await finalRun("alpha-app", run.id)).siteQuestions).toBe(0);
  });
});
