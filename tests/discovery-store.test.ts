// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import { migrate, type Db } from "../src/db";
import { createTestDb } from "./helpers/db";
import type { AggregatedSighting } from "../src/discovery/pipeline";
import { DiscoveryStore, STALE_LOCK_MS } from "../src/discovery/store";

let db: Db;
let store: DiscoveryStore;
let now = new Date("2026-10-01T10:00:00Z");
const LOCALE = { language: "en", country: "us" };

async function addCaller(id: string) {
  await db.query("INSERT INTO callers (id, key_hash) VALUES ($1,$2)", [id, `h-${id}`]);
}

const agg = (over: Partial<AggregatedSighting> = {}): AggregatedSighting => ({
  phrase: "standing desk mat",
  canonicalKey: "desk mat standing",
  isQuestion: false,
  reject: null,
  source: "google_suggest",
  seedId: null,
  count: 1,
  bestRank: 3,
  maxRelevance: 600,
  ...over,
});

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
  now = new Date("2026-10-01T10:00:00Z");
  store = new DiscoveryStore(db, () => now);
  await addCaller("alpha-app");
  await addCaller("beta-app");
});

describe("seeds", () => {
  it("normalises and de-duplicates seeds, and is idempotent", async () => {
    const a = await store.addSeeds("alpha-app", ["Standing  Desk", "standing desk", "crm"], "en", "us");
    expect(a.map((s) => s.phrase)).toEqual(["standing desk", "crm"]);
    const b = await store.addSeeds("alpha-app", ["standing desk"], "en", "us");
    expect(b[0]!.id).toBe(a[0]!.id);
    expect(await store.listSeeds("alpha-app")).toHaveLength(2);
  });

  it("keeps seeds private to the caller that created them", async () => {
    const [s] = await store.addSeeds("alpha-app", ["secret competitor"], "en", "us");
    expect(await store.getSeeds("beta-app", [s!.id])).toEqual([]);
    expect(await store.listSeeds("beta-app")).toEqual([]);
    expect(await store.deleteSeed("beta-app", s!.id)).toBe(false);
    expect(await store.deleteSeed("alpha-app", s!.id)).toBe(true);
  });
});

describe("run queue", () => {
  const run = { seedIds: [1], sources: ["google_suggest"], techniques: ["direct"], maxRequests: 100 };

  it("claims the oldest queued run once, and never hands the same run to two workers", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["crm"], "en", "us");
    const r1 = await store.createRun("alpha-app", { ...run, seedIds: [seed!.id] });
    const r2 = await store.createRun("alpha-app", { ...run, seedIds: [seed!.id] });
    const [a, b, c] = [await store.claimRun("w1"), await store.claimRun("w2"), await store.claimRun("w3")];
    expect(a!.id).toBe(r1.id);
    expect(b!.id).toBe(r2.id);
    expect(c).toBeNull();
    expect(a!.status).toBe("running");
  });

  it("claims two runs concurrently without duplication", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["crm"], "en", "us");
    for (let i = 0; i < 4; i++) await store.createRun("alpha-app", { ...run, seedIds: [seed!.id] });
    const claimed = (await Promise.all([store.claimRun("w1"), store.claimRun("w2"), store.claimRun("w3"), store.claimRun("w4")])).filter(Boolean);
    expect(new Set(claimed.map((r) => r!.id)).size).toBe(claimed.length);
  });

  it("reclaims a run whose worker died (stale lock) but not a live one", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["crm"], "en", "us");
    const r = await store.createRun("alpha-app", { ...run, seedIds: [seed!.id] });
    await store.claimRun("dead-worker");
    expect(await store.claimRun("w2")).toBeNull(); // lock is fresh
    now = new Date(now.getTime() + STALE_LOCK_MS + 1000);
    const re = await store.claimRun("w2");
    expect(re!.id).toBe(r.id);
  });

  it("a heartbeat keeps a long run from being reclaimed", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["crm"], "en", "us");
    const r = await store.createRun("alpha-app", { ...run, seedIds: [seed!.id] });
    await store.claimRun("w1");
    now = new Date(now.getTime() + STALE_LOCK_MS - 1000);
    await store.saveProgress(r.id, { seed: 0 }, { requests: 5 });
    now = new Date(now.getTime() + STALE_LOCK_MS - 1000);
    expect(await store.claimRun("w2")).toBeNull();
  });

  it("stores progress and the final result, and a caller sees only its own runs", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["crm"], "en", "us");
    const r = await store.createRun("alpha-app", { ...run, seedIds: [seed!.id] });
    await store.claimRun("w1");
    await store.saveProgress(r.id, { seedIndex: 2 }, { requests: 10 });
    await store.finishRun(r.id, "completed", { requests: 12 }, null);
    const got = (await store.getRun("alpha-app", r.id))!;
    expect(got).toMatchObject({ status: "completed", stats: { requests: 12 }, cursor: { seedIndex: 2 } });
    expect(got.finishedAt).not.toBeNull();
    expect(await store.getRun("beta-app", r.id)).toBeNull();
  });

  it("cancels queued and running runs only, and the worker can see the cancellation", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["crm"], "en", "us");
    const r = await store.createRun("alpha-app", { ...run, seedIds: [seed!.id] });
    expect(await store.cancelRun("beta-app", r.id)).toBe(false);
    expect(await store.cancelRun("alpha-app", r.id)).toBe(true);
    expect(await store.isCancelled(r.id)).toBe(true);
    expect(await store.cancelRun("alpha-app", r.id)).toBe(false); // already cancelled
  });
});

describe("request log and caps", () => {
  const req = (over = {}) => ({ runId: 1, caller: "alpha-app", source: "google_suggest", host: "suggestqueries.google.com", purpose: "fetch" as const, query: "crm", httpStatus: 200, outcome: "ok", latencyMs: 80, items: 12, ...over });

  it("counts only today's real fetches for a caller, not canaries or robots checks", async () => {
    await store.recordRequest(req());
    await store.recordRequest(req());
    await store.recordRequest(req({ purpose: "canary" }));
    await store.recordRequest(req({ purpose: "robots" }));
    await store.recordRequest(req({ caller: "beta-app" }));
    expect(await store.fetchRequestsToday("alpha-app")).toBe(2);
    now = new Date("2026-10-02T01:00:00Z");
    expect(await store.fetchRequestsToday("alpha-app")).toBe(0); // new UTC day
  });

  it("has a default daily cap per caller and lets the operator change it", async () => {
    expect(await store.dailyCap("alpha-app")).toBe(3000);
    expect(await store.setDailyCap("alpha-app", 500)).toBe(true);
    expect(await store.dailyCap("alpha-app")).toBe(500);
    expect(await store.dailyCap("ghost")).toBeNull();
  });

  it("summarises recent outcomes per source for health and block detection", async () => {
    await store.recordRequest(req());
    await store.recordRequest(req({ outcome: "empty", items: 0 }));
    await store.recordRequest(req({ outcome: "blocked", httpStatus: 429, items: null }));
    await store.recordRequest(req({ outcome: "malformed", items: null }));
    await store.recordRequest(req({ outcome: "http_error", httpStatus: 500, items: null }));
    expect(await store.recentSourceStats("google_suggest")).toEqual({ total: 5, ok: 1, empty: 1, blocked: 1, malformed: 1, errors: 1 });
  });

  it("persists the source kill switch", async () => {
    expect(await store.getSourceState("bing_suggest")).toBeNull();
    await store.setSourceState("bing_suggest", false, "terms unresolved");
    expect(await store.getSourceState("bing_suggest")).toMatchObject({ enabled: false, reason: "terms unresolved" });
    await store.setSourceState("bing_suggest", true, null);
    expect((await store.getSourceState("bing_suggest"))!.enabled).toBe(true);
  });
});

describe("shared suggestion cache", () => {
  const items = [{ text: "standing desk mat", rank: 1, relevance: 600 }];

  it("returns fresh entries, honours the TTL, and separates source and locale", async () => {
    await store.putCachedSuggestions("google_suggest", "en", "us", "standing desk", items);
    expect((await store.getCachedSuggestions("google_suggest", "en", "us", ["standing desk"], 14)).get("standing desk")).toEqual(items);
    expect((await store.getCachedSuggestions("youtube_suggest", "en", "us", ["standing desk"], 14)).size).toBe(0);
    expect((await store.getCachedSuggestions("google_suggest", "en", "gb", ["standing desk"], 14)).size).toBe(0);
    now = new Date("2026-10-20T10:00:00Z"); // 19 days later
    expect((await store.getCachedSuggestions("google_suggest", "en", "us", ["standing desk"], 14)).size).toBe(0);
  });

  it("caches a legitimately empty list as an answer", async () => {
    await store.putCachedSuggestions("google_suggest", "en", "us", "odd phrase", []);
    expect((await store.getCachedSuggestions("google_suggest", "en", "us", ["odd phrase"], 14)).get("odd phrase")).toEqual([]);
  });
});

describe("candidates: storage and aggregation", () => {
  it("creates a shared candidate and merges later sightings into it", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["standing desk"], "en", "us");
    await store.upsertSightings("shared", null, LOCALE, [agg({ seedId: seed!.id, count: 2, bestRank: 5, maxRelevance: 500 })]);
    await store.upsertSightings("shared", null, LOCALE, [agg({ seedId: seed!.id, count: 1, bestRank: 2, maxRelevance: 650 })]);
    const [c] = await store.listCandidates("alpha-app");
    expect(c).toMatchObject({ phrase: "standing desk mat", sightingCount: 3, sourceCount: 1, bestRank: 2, maxRelevance: 650, visibility: "shared" });
  });

  it("counts distinct sources, and a candidate seen by two sources ranks above one seen by one", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["standing desk"], "en", "us");
    await store.upsertSightings("shared", null, LOCALE, [
      agg({ seedId: seed!.id, phrase: "both", canonicalKey: "both", source: "google_suggest" }),
      agg({ seedId: seed!.id, phrase: "both", canonicalKey: "both", source: "youtube_suggest" }),
      agg({ seedId: seed!.id, phrase: "single", canonicalKey: "single", count: 50 }),
    ]);
    const list = await store.listCandidates("alpha-app");
    expect(list.map((c) => c.phrase)).toEqual(["both", "single"]);
    expect(list[0]).toMatchObject({ sourceCount: 2 });
    expect((await store.listCandidates("alpha-app", { minSources: 2 })).map((c) => c.phrase)).toEqual(["both"]);
  });

  it("never persists rejected phrases", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["standing desk"], "en", "us");
    const n = await store.upsertSightings("shared", null, LOCALE, [agg({ seedId: seed!.id, reject: "url_like", canonicalKey: "bad" })]);
    expect(n).toBe(0);
    expect(await store.listCandidates("alpha-app")).toEqual([]);
  });

  it("handles several sightings of the same candidate in one batch (no duplicate-row conflict)", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["standing desk"], "en", "us");
    await expect(
      store.upsertSightings("shared", null, LOCALE, [
        agg({ seedId: seed!.id, source: "google_suggest" }),
        agg({ seedId: seed!.id, source: "youtube_suggest" }),
      ]),
    ).resolves.toBe(1);
  });

  it("filters by question, language and seed", async () => {
    const [a, b] = await store.addSeeds("alpha-app", ["standing desk", "crm"], "en", "us");
    await store.upsertSightings("shared", null, LOCALE, [
      agg({ seedId: a!.id, phrase: "how to use a standing desk", canonicalKey: "q1", isQuestion: true }),
      agg({ seedId: a!.id, phrase: "standing desk mat", canonicalKey: "n1" }),
      agg({ seedId: b!.id, phrase: "crm tools", canonicalKey: "n2" }),
    ]);
    expect((await store.listCandidates("alpha-app", { isQuestion: true })).map((c) => c.phrase)).toEqual(["how to use a standing desk"]);
    expect((await store.listCandidates("alpha-app", { seedId: b!.id })).map((c) => c.phrase)).toEqual(["crm tools"]);
    expect(await store.listCandidates("alpha-app", { language: "fr" })).toEqual([]);
  });

  it("paginates", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["standing desk"], "en", "us");
    await store.upsertSightings("shared", null, LOCALE, Array.from({ length: 7 }, (_, i) => agg({ seedId: seed!.id, phrase: `p${i}`, canonicalKey: `k${i}` })));
    expect(await store.listCandidates("alpha-app", { limit: 3 })).toHaveLength(3);
    expect(await store.listCandidates("alpha-app", { limit: 3, offset: 6 })).toHaveLength(1);
  });
});

describe("candidates: privacy", () => {
  it("shows a caller only shared candidates found through ITS OWN seeds", async () => {
    const [mine] = await store.addSeeds("alpha-app", ["standing desk"], "en", "us");
    const [theirs] = await store.addSeeds("beta-app", ["secret competitor"], "en", "us");
    await store.upsertSightings("shared", null, LOCALE, [
      agg({ seedId: mine!.id, phrase: "standing desk mat", canonicalKey: "a" }),
      agg({ seedId: theirs!.id, phrase: "secret competitor pricing", canonicalKey: "b" }),
    ]);
    expect((await store.listCandidates("alpha-app")).map((c) => c.phrase)).toEqual(["standing desk mat"]);
    expect((await store.listCandidates("beta-app")).map((c) => c.phrase)).toEqual(["secret competitor pricing"]);
  });

  it("shares ONE shared candidate between callers but reports each caller only its own sightings", async () => {
    const [a] = await store.addSeeds("alpha-app", ["standing desk"], "en", "us");
    const [b] = await store.addSeeds("beta-app", ["office desk"], "en", "us");
    await store.upsertSightings("shared", null, LOCALE, [agg({ seedId: a!.id, count: 4 })]);
    await store.upsertSightings("shared", null, LOCALE, [agg({ seedId: b!.id, count: 7 })]);
    expect((await db.query("SELECT 1 FROM candidates")).length).toBe(1); // deduplicated across callers
    expect((await store.listCandidates("alpha-app"))[0]).toMatchObject({ sightingCount: 4 });
    expect((await store.listCandidates("beta-app"))[0]).toMatchObject({ sightingCount: 7 });
  });

  it("keeps private candidates private, and never lets a private phrase add a sighting to the shared pool", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["standing desk"], "en", "us");
    await store.upsertSightings("shared", null, LOCALE, [agg({ seedId: seed!.id })]);
    await store.upsertSightings("private", "alpha-app", LOCALE, [agg({ source: "site_gsc", seedId: null, count: 9 })]);
    const rows = await db.query<any>("SELECT visibility, owner_caller, sighting_count FROM candidates ORDER BY id");
    expect(rows).toHaveLength(2); // same phrase, but two distinct candidates: shared and private
    expect(rows.find((r) => r.visibility === "shared")!.sighting_count).toBe(1); // the private sighting did not leak in
    expect((await store.listCandidates("beta-app"))).toEqual([]);
  });

  it("rejects an inconsistent visibility and owner", async () => {
    await expect(store.upsertSightings("private", null, LOCALE, [agg()])).rejects.toThrow();
    await expect(store.upsertSightings("shared", "alpha-app", LOCALE, [agg()])).rejects.toThrow();
  });

  it("deleting a seed removes its sightings, so its phrase does not outlive it", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["secret competitor"], "en", "us");
    await store.upsertSightings("shared", null, LOCALE, [agg({ seedId: seed!.id })]);
    await store.deleteSeed("alpha-app", seed!.id);
    expect((await db.query("SELECT 1 FROM candidate_sightings")).length).toBe(0);
    expect(await store.listCandidates("alpha-app")).toEqual([]);
  });

  it("drops (rather than crashing on) sightings whose seed was deleted before the flush", async () => {
    const [seed] = await store.addSeeds("alpha-app", ["gone"], "en", "us");
    await store.deleteSeed("alpha-app", seed!.id);
    await expect(store.upsertSightings("shared", null, LOCALE, [agg({ seedId: seed!.id })])).resolves.toBeTypeOf("number");
    expect((await db.query("SELECT 1 FROM candidate_sightings")).length).toBe(0);
  });

  it("deletes a caller's private candidates mined from one source", async () => {
    await store.upsertSightings("private", "alpha-app", LOCALE, [agg({ source: "site_gsc", seedId: null })]);
    expect(await store.deletePrivateCandidates("alpha-app", "site_gsc")).toBe(1);
    expect((await db.query("SELECT 1 FROM candidates")).length).toBe(0);
  });
});
