// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import { migrate, type Db } from "../src/db";
import { createTestDb } from "./helpers/db";
import { InvalidSiteUrlError, PropertyService, SourceNotConfiguredError } from "../src/properties";
import {
  ProviderAuthError,
  type KeywordVolume,
  type KeywordVolumeProvider,
  type KeywordVolumeRequest,
  type KeywordVolumeResult,
} from "../src/providers/types";
import { KeywordService } from "../src/service";
import type { SiteQueryRow, SiteQuerySource } from "../src/sources/types";

class FakeSource implements SiteQuerySource {
  calls: { siteUrl: string; startDate: string; endDate: string }[] = [];
  rows: SiteQueryRow[] = [];
  fail: Error | null = null;
  constructor(public readonly name: string) {}
  async fetchQueries(siteUrl: string, w: { startDate: string; endDate: string }) {
    this.calls.push({ siteUrl, ...w });
    if (this.fail) throw this.fail;
    return this.rows;
  }
}

class FakeProvider implements KeywordVolumeProvider {
  readonly name = "fake";
  readonly source = "fake:test";
  readonly label = "measured" as const;
  readonly licenceClass = "commercial-ok" as const;
  readonly maxKeywordsPerRequest = 1000;
  calls: KeywordVolumeRequest[] = [];
  estimateCostUsd() {
    return 0.09;
  }
  async fetchKeywordVolume(req: KeywordVolumeRequest): Promise<KeywordVolumeResult> {
    this.calls.push(req);
    const items: KeywordVolume[] = req.keywords.map((k) => ({ keyword: k, searchVolume: 500, cpc: 1, competitionIndex: 20, monthly: [] }));
    return { items, costUsd: 0.09 };
  }
}

const NOW = new Date("2026-10-01T10:00:00Z");
const OPTS = { locationCode: 2840, languageCode: "en" };
let db: Db;
let gsc: FakeSource;
let bing: FakeSource;
let props: PropertyService;
let provider: FakeProvider;
let svc: KeywordService;

async function addCaller(id: string) {
  await db.query("INSERT INTO callers (id, key_hash, daily_cap_usd, monthly_cap_usd) VALUES ($1,$2,5,50)", [id, `h-${id}`]);
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
  gsc = new FakeSource("gsc");
  bing = new FakeSource("bing_own");
  props = new PropertyService(db, { gsc, bing_own: bing }, () => NOW);
  provider = new FakeProvider();
  svc = new KeywordService(db, provider, { now: () => NOW, signals: props.signals });
  await addCaller("alpha-app");
  await addCaller("beta-app");
});

describe("registering properties", () => {
  it("accepts URL-prefix and domain properties and rejects junk", async () => {
    await expect(props.register("alpha-app", "sc-domain:example.com", { gsc: true, bing: false })).resolves.toMatchObject({ siteUrl: "sc-domain:example.com", useGsc: true });
    await expect(props.register("alpha-app", "https://example.com/", { gsc: true, bing: true })).resolves.toBeTruthy();
    await expect(props.register("alpha-app", "example.com", { gsc: true, bing: false })).rejects.toBeInstanceOf(InvalidSiteUrlError);
    await expect(props.register("alpha-app", "javascript:alert(1)", { gsc: true, bing: false })).rejects.toBeInstanceOf(InvalidSiteUrlError);
  });

  it("refuses to enable a source the server has no credentials for", async () => {
    const bare = new PropertyService(db, { gsc }, () => NOW);
    await expect(bare.register("alpha-app", "https://example.com/", { gsc: false, bing: true })).rejects.toBeInstanceOf(SourceNotConfiguredError);
  });

  it("is idempotent per caller and site", async () => {
    const a = await props.register("alpha-app", "https://example.com/", { gsc: true, bing: false });
    const b = await props.register("alpha-app", "https://example.com/", { gsc: true, bing: true });
    expect(b.id).toBe(a.id);
    expect(b.useBing).toBe(true);
    expect(await props.list("alpha-app")).toHaveLength(1);
  });
});

describe("syncing", () => {
  it("pulls a 90-day window ending 3 days ago, stores normalised queries, and records success", async () => {
    gsc.rows = [
      { query: "CRM Tools", impressions: 100, clicks: 5, position: 4 },
      { query: "crm  tools", impressions: 300, clicks: 7, position: 8 }, // normalises to the same key
      { query: "other thing", impressions: 10, clicks: 0, position: null },
    ];
    const p = await props.register("alpha-app", "sc-domain:example.com", { gsc: true, bing: false });
    const res = await props.sync("alpha-app", p.id);
    expect(res).toEqual([{ source: "gsc", status: "ok", rows: 2, message: null }]);
    expect(gsc.calls[0]).toMatchObject({ siteUrl: "sc-domain:example.com", startDate: "2026-07-01", endDate: "2026-09-28" });
    const sig = await props.signals("alpha-app", ["crm tools"]);
    expect(sig.get("crm tools")![0]).toMatchObject({ source: "gsc", impressions: 400, clicks: 12 });
    expect(sig.get("crm tools")![0]!.position).toBeCloseTo((4 * 100 + 8 * 300) / 400);
  });

  it("removes queries that dropped out on the next sync (no stale demand evidence)", async () => {
    const p = await props.register("alpha-app", "https://example.com/", { gsc: true, bing: false });
    gsc.rows = [{ query: "old query", impressions: 50, clicks: 1, position: 5 }, { query: "keep me", impressions: 5, clicks: 0, position: 9 }];
    await props.sync("alpha-app", p.id);
    gsc.rows = [{ query: "keep me", impressions: 6, clicks: 0, position: 9 }];
    // a later sync starts later, so its rows carry a later synced_at
    const later = new PropertyService(db, { gsc, bing_own: bing }, () => new Date("2026-10-08T10:00:00Z"));
    await later.sync("alpha-app", p.id);
    const sig = await props.signals("alpha-app", ["old query", "keep me"]);
    expect(sig.has("old query")).toBe(false);
    expect(sig.get("keep me")![0]!.impressions).toBe(6);
  });

  it("records an auth failure per source, keeps the last good rows, and still syncs the other source", async () => {
    const p = await props.register("alpha-app", "https://example.com/", { gsc: true, bing: true });
    gsc.rows = [{ query: "kept query", impressions: 20, clicks: 1, position: 3 }];
    bing.rows = [{ query: "bing query", impressions: 9, clicks: 0, position: 6 }];
    await props.sync("alpha-app", p.id);

    gsc.fail = new ProviderAuthError("gsc", "add signal@x.iam.gserviceaccount.com as a user");
    const res = (await props.sync("alpha-app", p.id))!;
    expect(res.find((r) => r.source === "gsc")).toMatchObject({ status: "auth_failed", rows: 0 });
    expect(res.find((r) => r.source === "bing_own")).toMatchObject({ status: "ok", rows: 1 });

    const sig = await props.signals("alpha-app", ["kept query"]);
    expect(sig.get("kept query")).toHaveLength(1); // stale but present
    const listed = (await props.get("alpha-app", p.id))!;
    expect(listed.sync.find((s) => s.source === "gsc")).toMatchObject({ status: "auth_failed" });
    expect(listed.sync.find((s) => s.source === "gsc")!.message).toContain("iam.gserviceaccount.com");
  });

  it("returns null for a property that belongs to someone else", async () => {
    const p = await props.register("alpha-app", "https://example.com/", { gsc: true, bing: false });
    expect(await props.sync("beta-app", p.id)).toBeNull();
    expect(await props.get("beta-app", p.id)).toBeNull();
    expect(await props.remove("beta-app", p.id)).toBe(false);
  });

  it("deletes all synced data when a property is removed", async () => {
    gsc.rows = [{ query: "crm tools", impressions: 10, clicks: 1, position: 3 }];
    const p = await props.register("alpha-app", "https://example.com/", { gsc: true, bing: false });
    await props.sync("alpha-app", p.id);
    expect(await props.remove("alpha-app", p.id)).toBe(true);
    expect((await db.query("SELECT 1 FROM site_queries")).length).toBe(0);
    expect((await db.query("SELECT 1 FROM property_sync")).length).toBe(0);
  });
});

describe("site data isolation", () => {
  it("never shows one app's site data to another app", async () => {
    gsc.rows = [{ query: "secret keyword", impressions: 999, clicks: 50, position: 2 }];
    const p = await props.register("alpha-app", "https://alpha-app.example/", { gsc: true, bing: false });
    await props.sync("alpha-app", p.id);
    const mine = await svc.keywordMetrics("alpha-app", ["secret keyword"], OPTS);
    const theirs = await svc.keywordMetrics("beta-app", ["secret keyword"], OPTS);
    expect(mine.results[0]!.siteSignals).toHaveLength(1);
    expect(theirs.results[0]!.siteSignals).toHaveLength(0);
  });
});

describe("waterfall modes", () => {
  beforeEach(async () => {
    gsc.rows = [
      { query: "proven demand", impressions: 200, clicks: 10, position: 5 },
      { query: "tiny demand", impressions: 1, clicks: 0, position: 40 },
    ];
    const p = await props.register("alpha-app", "https://example.com/", { gsc: true, bing: false });
    await props.sync("alpha-app", p.id);
  });

  it("auto: attaches site signals AND still buys the volume", async () => {
    const r = await svc.keywordMetrics("alpha-app", ["proven demand", "brand new"], OPTS);
    expect(provider.calls[0]!.keywords.sort()).toEqual(["brand new", "proven demand"]);
    const m = r.results.find((x) => x.keyword === "proven demand")!;
    expect(m).toMatchObject({ status: "measured", searchVolume: 500 });
    expect(m.siteSignals[0]).toMatchObject({ impressions: 200 });
    expect(r.summary.withSiteSignals).toBe(1);
  });

  it("skip_if_site_demand: does not buy keywords your own site already gets impressions for", async () => {
    const r = await svc.keywordMetrics("alpha-app", ["proven demand", "brand new"], { ...OPTS, mode: "skip_if_site_demand" });
    expect(provider.calls[0]!.keywords).toEqual(["brand new"]); // only the unproven one is bought
    const proven = r.results.find((x) => x.keyword === "proven demand")!;
    expect(proven).toMatchObject({ status: "site_demand", searchVolume: null, label: null });
    expect(proven.siteSignals[0]!.impressions).toBe(200);
    expect(r.summary).toMatchObject({ siteDemand: 1, fetched: 1, costUsd: 0.09 });
    const ledger = await db.query<any>("SELECT outcome, units, cost_usd FROM ledger WHERE outcome = 'site_demand'");
    expect(ledger[0]).toMatchObject({ units: 1 });
    expect(Number(ledger[0].cost_usd)).toBe(0);
  });

  it("skip_if_site_demand honours the impressions threshold", async () => {
    const r = await svc.keywordMetrics("alpha-app", ["tiny demand"], { ...OPTS, mode: "skip_if_site_demand", minSiteImpressions: 10 });
    expect(provider.calls).toHaveLength(1); // 1 impression is below the threshold, so it is bought
    expect(r.results[0]!.status).toBe("measured");
  });

  it("skip_if_site_demand: a cached volume wins over the skip (we already own the answer)", async () => {
    await svc.keywordMetrics("alpha-app", ["proven demand"], OPTS); // buys and caches
    provider.calls.length = 0;
    const r = await svc.keywordMetrics("alpha-app", ["proven demand"], { ...OPTS, mode: "skip_if_site_demand" });
    expect(r.results[0]).toMatchObject({ status: "measured", cached: true, searchVolume: 500 });
    expect(r.summary.siteDemand).toBe(0);
  });

  it("free_only: never calls the provider, costs nothing, and says so", async () => {
    const r = await svc.keywordMetrics("alpha-app", ["proven demand", "brand new"], { ...OPTS, mode: "free_only" });
    expect(provider.calls).toHaveLength(0);
    expect(r.results.map((x) => x.status)).toEqual(["not_looked_up", "not_looked_up"]);
    expect(r.results[0]!.siteSignals).toHaveLength(1); // free info still attached
    expect(r.summary).toMatchObject({ notLookedUp: 2, fetched: 0, costUsd: 0 });
  });

  it("free_only still serves cached volumes", async () => {
    await svc.keywordMetrics("alpha-app", ["brand new"], OPTS);
    provider.calls.length = 0;
    const r = await svc.keywordMetrics("alpha-app", ["brand new", "another"], { ...OPTS, mode: "free_only" });
    expect(r.results.map((x) => x.status)).toEqual(["measured", "not_looked_up"]);
    expect(provider.calls).toHaveLength(0);
  });
});
