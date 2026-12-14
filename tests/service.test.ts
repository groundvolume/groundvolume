// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import { migrate, type Db } from "../src/db";
import { createTestDb } from "./helpers/db";
import {
  ProviderAuthError,
  type KeywordVolume,
  type KeywordVolumeProvider,
  type KeywordVolumeRequest,
  type KeywordVolumeResult,
} from "../src/providers/types";
import { BudgetExceededError, KeywordService, UnknownCallerError, isSendableKeyword, isValidKeyword, normaliseKeyword } from "../src/service";

class FakeProvider implements KeywordVolumeProvider {
  readonly name = "fake";
  readonly source = "fake:test";
  readonly label = "measured" as const;
  readonly licenceClass = "commercial-ok" as const;
  maxKeywordsPerRequest = 1000;
  calls: KeywordVolumeRequest[] = [];
  failWith: Error | null = null;
  /** keyword -> volume; missing keys return no_data */
  volumes: Record<string, number | null> = {};
  costPerRequest = 0.09;

  estimateCostUsd() {
    return this.costPerRequest;
  }
  async fetchKeywordVolume(req: KeywordVolumeRequest): Promise<KeywordVolumeResult> {
    this.calls.push(req);
    if (this.failWith) throw this.failWith;
    const items: KeywordVolume[] = req.keywords.map((k) => ({
      keyword: k,
      searchVolume: k in this.volumes ? this.volumes[k]! : null,
      cpc: 1.5,
      competitionIndex: 40,
      monthly: [],
    }));
    return { items, costUsd: this.costPerRequest };
  }
}

const OPTS = { locationCode: 2840, languageCode: "en" };
let db: Db;
let provider: FakeProvider;
let now = new Date("2026-10-01T10:00:00Z");
let svc: KeywordService;

async function addCaller(id: string, daily = 5, monthly = 50) {
  await db.query("INSERT INTO callers (id, key_hash, daily_cap_usd, monthly_cap_usd) VALUES ($1,$2,$3,$4)", [id, `hash-${id}`, daily, monthly]);
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
  provider = new FakeProvider();
  now = new Date("2026-10-01T10:00:00Z");
  svc = new KeywordService(db, provider, { now: () => now });
  await addCaller("alpha-app");
});

describe("normalisation", () => {
  it("lowercases, trims and collapses whitespace", () => {
    expect(normaliseKeyword("  Best  CRM   Tools ")).toBe("best crm tools");
  });
  it("rejects keywords over 80 chars or 10 words", () => {
    expect(isValidKeyword("a".repeat(81))).toBe(false);
    expect(isValidKeyword("one two three four five six seven eight nine ten eleven")).toBe(false);
    expect(isValidKeyword("best crm")).toBe(true);
    expect(isValidKeyword("")).toBe(false);
    const zw = String.fromCharCode(0x200b, 0x200b);
    expect(normaliseKeyword(`${zw}Product Marketing  Manager`)).toBe("product marketing manager");
    expect(isValidKeyword(normaliseKeyword(`${zw}product marketing manager`))).toBe(true);
    expect(isSendableKeyword("pricing <script>")).toBe(false);
    expect(isSendableKeyword("what is klue's pricing?")).toBe(true);
  });
});

describe("keywordMetrics", () => {
  it("fetches misses in ONE request, labels measured values, and records the cost", async () => {
    provider.volumes = { "crm tools": 5400, "best crm": 12000 };
    const r = await svc.keywordMetrics("alpha-app", ["CRM tools", "best crm", "crm tools"], OPTS);
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]!.keywords).toEqual(["crm tools", "best crm"]); // deduped, normalised
    expect(r.summary).toMatchObject({ requested: 2, cacheHits: 0, fetched: 2, costUsd: 0.09 });
    const m = r.results.find((x) => x.keyword === "crm tools")!;
    expect(m).toMatchObject({ status: "measured", searchVolume: 5400, label: "measured", source: "fake:test", cached: false });
  });

  it("serves the second call from cache and pays nothing", async () => {
    provider.volumes = { "crm tools": 5400 };
    await svc.keywordMetrics("alpha-app", ["crm tools"], OPTS);
    const r = await svc.keywordMetrics("alpha-app", ["crm tools"], OPTS);
    expect(provider.calls).toHaveLength(1);
    expect(r.summary).toMatchObject({ cacheHits: 1, fetched: 0, costUsd: 0 });
    expect(r.results[0]).toMatchObject({ searchVolume: 5400, cached: true });
  });

  it("caches 'no data' as an answer, not a miss, and never labels it measured", async () => {
    await svc.keywordMetrics("alpha-app", ["obscure phrase xyz"], OPTS);
    const r = await svc.keywordMetrics("alpha-app", ["obscure phrase xyz"], OPTS);
    expect(provider.calls).toHaveLength(1);
    expect(r.results[0]).toMatchObject({ status: "no_data", searchVolume: null, label: null, cached: true });
  });

  it("re-fetches after the TTL expires", async () => {
    provider.volumes = { "crm tools": 5400 };
    await svc.keywordMetrics("alpha-app", ["crm tools"], OPTS);
    now = new Date("2026-11-05T10:00:00Z"); // 35 days later
    await svc.keywordMetrics("alpha-app", ["crm tools"], OPTS);
    expect(provider.calls).toHaveLength(2);
  });

  it("separates cache by location and language", async () => {
    provider.volumes = { "crm tools": 100 };
    await svc.keywordMetrics("alpha-app", ["crm tools"], OPTS);
    await svc.keywordMetrics("alpha-app", ["crm tools"], { locationCode: 2826, languageCode: "en" });
    expect(provider.calls).toHaveLength(2);
  });

  it("splits into batches at the provider maximum", async () => {
    provider.maxKeywordsPerRequest = 2;
    const r = await svc.keywordMetrics("alpha-app", ["a1", "a2", "a3", "a4", "a5"], OPTS);
    expect(provider.calls.map((c) => c.keywords.length)).toEqual([2, 2, 1]);
    expect(r.summary.costUsd).toBeCloseTo(0.27);
  });

  it("never sends or bills invalid keywords", async () => {
    const r = await svc.keywordMetrics("alpha-app", ["a".repeat(90), "ok kw"], OPTS);
    expect(provider.calls[0]!.keywords).toEqual(["ok kw"]);
    expect(r.summary.invalid).toBe(1);
    expect(r.results[0]).toMatchObject({ status: "invalid" });
  });
});

describe("ledger", () => {
  it("writes a row for the paid fetch and a zero-cost row for cache hits", async () => {
    provider.volumes = { "crm tools": 5400 };
    await svc.keywordMetrics("alpha-app", ["crm tools"], OPTS);
    await svc.keywordMetrics("alpha-app", ["crm tools"], OPTS);
    const rows = await db.query<any>("SELECT caller, cost_usd, units, cache_hit, outcome FROM ledger ORDER BY id");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ caller: "alpha-app", units: 1, cache_hit: false, outcome: "ok" });
    expect(Number(rows[0].cost_usd)).toBeCloseTo(0.09);
    expect(rows[1]).toMatchObject({ cache_hit: true, outcome: "cache_hit" });
    expect(Number(rows[1].cost_usd)).toBe(0);
  });
});

describe("budgets", () => {
  it("refuses with an explicit error when the daily cap would be exceeded", async () => {
    await addCaller("tiny", 0.1, 50);
    await svc.keywordMetrics("tiny", ["kw one"], OPTS); // $0.09, within cap
    await expect(svc.keywordMetrics("tiny", ["kw two"], OPTS)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(provider.calls).toHaveLength(1); // second was never sent
  });

  it("enforces the monthly cap independently of the daily cap", async () => {
    await addCaller("monthly", 5, 0.1);
    await svc.keywordMetrics("monthly", ["kw one"], OPTS);
    now = new Date("2026-10-02T10:00:00Z"); // new day, same month
    await expect(svc.keywordMetrics("monthly", ["kw two"], OPTS)).rejects.toMatchObject({ period: "monthly" });
  });

  it("does not charge cache hits against the budget", async () => {
    await addCaller("cachey", 0.1, 50);
    await svc.keywordMetrics("cachey", ["kw one"], OPTS);
    await expect(svc.keywordMetrics("cachey", ["kw one"], OPTS)).resolves.toBeTruthy();
  });

  it("rejects an unknown caller", async () => {
    await expect(svc.keywordMetrics("nobody", ["kw"], OPTS)).rejects.toBeInstanceOf(UnknownCallerError);
  });
});

describe("failure handling", () => {
  it("surfaces an auth failure loudly, logs it, marks the provider unhealthy, and does not cache anything", async () => {
    provider.failWith = new ProviderAuthError("fake", "credentials rejected");
    await expect(svc.keywordMetrics("alpha-app", ["crm tools"], OPTS)).rejects.toBeInstanceOf(ProviderAuthError);
    const ledger = await db.query<any>("SELECT outcome, cost_usd, detail FROM ledger");
    expect(ledger[0]).toMatchObject({ outcome: "auth_error" });
    expect(Number(ledger[0].cost_usd)).toBe(0);
    const health = await db.query<any>("SELECT status FROM provider_health WHERE provider = 'fake'");
    expect(health[0]!.status).toBe("auth_failed");
    const cached = await db.query<any>("SELECT 1 FROM keyword_cache");
    expect(cached).toHaveLength(0);
  });

  it("recovers: health returns to ok after a successful call", async () => {
    provider.failWith = new ProviderAuthError("fake", "bad");
    await svc.keywordMetrics("alpha-app", ["a b"], OPTS).catch(() => {});
    provider.failWith = null;
    await svc.keywordMetrics("alpha-app", ["a b"], OPTS);
    const health = await db.query<any>("SELECT status FROM provider_health WHERE provider = 'fake'");
    expect(health[0]!.status).toBe("ok");
  });
});
