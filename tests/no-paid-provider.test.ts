// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { migrate, type Db } from "../src/db";
import { PropertyService } from "../src/properties";
import type { KeywordVolume, KeywordVolumeProvider, KeywordVolumeRequest, KeywordVolumeResult } from "../src/providers/types";
import { KeywordService } from "../src/service";
import { createTestDb } from "./helpers/db";

const ADMIN = "admin-key-1234567890";
const OPTS = { locationCode: 2840, languageCode: "en" };

class SpyProvider implements KeywordVolumeProvider {
  readonly name = "spy";
  readonly source = "spy:test";
  readonly label = "measured" as const;
  readonly licenceClass = "commercial-ok" as const;
  readonly maxKeywordsPerRequest = 1000;
  calls = 0;
  estimateCostUsd() {
    return 0.09;
  }
  async fetchKeywordVolume(req: KeywordVolumeRequest): Promise<KeywordVolumeResult> {
    this.calls++;
    const items: KeywordVolume[] = req.keywords.map((k) => ({ keyword: k, searchVolume: 700, cpc: 2, competitionIndex: 30, monthly: [] }));
    return { items, costUsd: 0.09 };
  }
}

let db: Db;
let now = new Date("2026-10-02T10:00:00Z");

async function addCaller(id: string) {
  await db.query("INSERT INTO callers (id, key_hash) VALUES ($1,$2)", [id, `h-${id}`]);
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
  now = new Date("2026-10-02T10:00:00Z");
  await addCaller("app-a");
});

describe("paid lookups disabled (no provider)", () => {
  it("stores keyword difficulty next to a measured volume, validates it, and never invents a zero", async () => {
    const service = new KeywordService(db, null, { now: () => now });
    const r = await service.importVolumes(
      [
        { keyword: "has difficulty", searchVolume: 100, keywordDifficulty: 17, measuredAt: "2026-08-22T00:00:00Z" },
        { keyword: "no difficulty", searchVolume: 100, measuredAt: "2026-08-22T00:00:00Z" },
        { keyword: "explicit null", searchVolume: 100, keywordDifficulty: null, measuredAt: "2026-08-22T00:00:00Z" },
        { keyword: "too hard", searchVolume: 100, keywordDifficulty: 101 },
        { keyword: "fractional", searchVolume: 100, keywordDifficulty: 12.5 },
        { keyword: "negative", searchVolume: 100, keywordDifficulty: -1 },
      ],
      { label: "kd-test", locationCode: 2840, languageCode: "en", ttlDays: 365 },
    );
    expect(r).toMatchObject({ imported: 3, skippedInvalid: 3 });
    const out = await service.keywordMetrics("app-a", ["has difficulty", "no difficulty", "explicit null"], { locationCode: 2840, languageCode: "en", mode: "free_only", minSiteImpressions: 1 });
    const by = new Map(out.results.map((x) => [x.keyword, x]));
    expect(by.get("has difficulty")).toMatchObject({ searchVolume: 100, keywordDifficulty: 17, label: "measured" });
    expect(by.get("no difficulty")!.keywordDifficulty).toBeNull();
    expect(by.get("explicit null")!.keywordDifficulty).toBeNull();
    // an older import must not replace a newer one, difficulty included
    await service.importVolumes([{ keyword: "has difficulty", searchVolume: 5, keywordDifficulty: 99, measuredAt: "2026-01-01T00:00:00Z" }], { label: "older", locationCode: 2840, languageCode: "en", ttlDays: 365 });
    const again = await service.keywordMetrics("app-a", ["has difficulty"], { locationCode: 2840, languageCode: "en", mode: "free_only", minSiteImpressions: 1 });
    expect(again.results[0]).toMatchObject({ searchVolume: 100, keywordDifficulty: 17 });
  });

  it("never buys: uncached keywords come back not_looked_up at zero cost, with the summary saying paid lookups are disabled", async () => {
    const svc = new KeywordService(db, null, { now: () => now });
    const r = await svc.keywordMetrics("app-a", ["crm tools", "best crm"], OPTS);
    expect(r.results.map((m) => m.status)).toEqual(["not_looked_up", "not_looked_up"]);
    expect(r.summary).toMatchObject({ fetched: 0, notLookedUp: 2, costUsd: 0, paidLookups: "disabled" });
    expect((await db.query("SELECT 1 FROM ledger WHERE cost_usd > 0")).length).toBe(0);
  });

  it("works in every mode, including auto, without a provider", async () => {
    const svc = new KeywordService(db, null, { now: () => now });
    for (const mode of ["auto", "skip_if_site_demand", "free_only"] as const) {
      const r = await svc.keywordMetrics("app-a", ["some keyword"], { ...OPTS, mode });
      expect(r.summary.costUsd, mode).toBe(0);
      expect(r.results[0]!.status, mode).toBe("not_looked_up");
    }
  });

  it("still serves volumes that are already cached, which were bought earlier", async () => {
    const spy = new SpyProvider();
    await new KeywordService(db, spy, { now: () => now }).keywordMetrics("app-a", ["crm tools"], OPTS); // earlier purchase
    expect(spy.calls).toBe(1);
    const off = new KeywordService(db, null, { now: () => now });
    const r = await off.keywordMetrics("app-a", ["crm tools", "never bought"], OPTS);
    expect(r.results[0]).toMatchObject({ status: "measured", searchVolume: 700, cached: true, label: "measured" });
    expect(r.results[1]!.status).toBe("not_looked_up");
    expect(spy.calls).toBe(1); // nothing new was bought
  });

  it("reports paid lookups as enabled only when a provider is configured", async () => {
    const r = await new KeywordService(db, new SpyProvider(), { now: () => now }).keywordMetrics("app-a", ["x y"], OPTS);
    expect(r.summary.paidLookups).toBe("enabled");
  });
});

describe("importing volumes that were bought elsewhere", () => {
  const svc = () => new KeywordService(db, null, { now: () => now });

  it("makes imported volumes available with their source, original date, and an internal-only licence class", async () => {
    const res = await svc().importVolumes(
      [{ keyword: "CRM  Tools", searchVolume: 5400, cpc: 12.3, competitionIndex: 61, measuredAt: "2026-09-01T00:00:00Z" }],
      { label: "app-export", locationCode: 2840, languageCode: "en", ttlDays: 365 },
    );
    expect(res).toMatchObject({ received: 1, imported: 1, skippedInvalid: 0, keptNewer: 0 });
    const r = await svc().keywordMetrics("app-a", ["crm tools"], OPTS);
    expect(r.results[0]).toMatchObject({
      status: "measured",
      searchVolume: 5400,
      cpc: 12.3,
      label: "measured",
      source: "import:app-export",
      licenceClass: "internal-only",
      cached: true,
      fetchedAt: "2026-09-01T00:00:00.000Z",
    });
    expect(r.summary.costUsd).toBe(0);
  });

  it("an imported volume saves a paid lookup when a provider IS enabled", async () => {
    await svc().importVolumes([{ keyword: "crm tools", searchVolume: 5400, measuredAt: "2026-09-20T00:00:00Z" }], { label: "x-export", locationCode: 2840, languageCode: "en", ttlDays: 365 });
    const spy = new SpyProvider();
    const r = await new KeywordService(db, spy, { now: () => now }).keywordMetrics("app-a", ["crm tools"], OPTS);
    expect(spy.calls).toBe(0);
    expect(r.results[0]).toMatchObject({ searchVolume: 5400, cached: true });
  });

  it("honours the expiry: an old import is treated as stale, not served as fresh", async () => {
    await svc().importVolumes([{ keyword: "old kw", searchVolume: 100, measuredAt: "2025-01-01T00:00:00Z" }], { label: "old", locationCode: 2840, languageCode: "en", ttlDays: 90 });
    const r = await svc().keywordMetrics("app-a", ["old kw"], OPTS);
    expect(r.results[0]!.status).toBe("not_looked_up"); // expired, and with no provider it is not re-bought
  });

  it("never overwrites a newer cached value with an older import, and keeps the newest of duplicates in one batch", async () => {
    const o = { label: "x", locationCode: 2840, languageCode: "en", ttlDays: 365 };
    await svc().importVolumes([{ keyword: "kw one", searchVolume: 900, measuredAt: "2026-09-30T00:00:00Z" }], o);
    const second = await svc().importVolumes(
      [
        { keyword: "kw one", searchVolume: 100, measuredAt: "2026-06-01T00:00:00Z" }, // older than what is cached
        { keyword: "kw two", searchVolume: 5, measuredAt: "2026-05-01T00:00:00Z" },
        { keyword: "KW  two", searchVolume: 50, measuredAt: "2026-08-01T00:00:00Z" }, // same keyword, newer: this one wins
      ],
      o,
    );
    expect(second).toMatchObject({ imported: 1, keptNewer: 1 });
    const r = await svc().keywordMetrics("app-a", ["kw one", "kw two"], OPTS);
    expect(r.results.map((m) => m.searchVolume)).toEqual([900, 50]);
  });

  it("skips invalid rows, future dates and empty volumes unless asked to include them", async () => {
    const o = { label: "x", locationCode: 2840, languageCode: "en", ttlDays: 365 };
    const res = await svc().importVolumes(
      [
        { keyword: "", searchVolume: 10 },
        { keyword: "a".repeat(90), searchVolume: 10 },
        { keyword: "negative", searchVolume: -5 },
        { keyword: "fractional", searchVolume: 1.5 },
        { keyword: "future", searchVolume: 10, measuredAt: "2099-01-01T00:00:00Z" },
        { keyword: "bad date", searchVolume: 10, measuredAt: "not a date" },
        { keyword: "no data", searchVolume: null },
        { keyword: "fine", searchVolume: 10 },
      ],
      o,
    );
    expect(res).toMatchObject({ received: 8, imported: 1, skippedInvalid: 6, skippedNoData: 1 });
    const withNoData = await svc().importVolumes([{ keyword: "no data", searchVolume: null }], { ...o, includeNoData: true });
    expect(withNoData.imported).toBe(1);
    expect((await svc().keywordMetrics("app-a", ["no data"], OPTS)).results[0]).toMatchObject({ status: "no_data", cached: true });
  });

  it("keeps locales apart and uses per-row locale overrides", async () => {
    await svc().importVolumes([{ keyword: "crm", searchVolume: 10 }, { keyword: "crm", searchVolume: 20, locationCode: 2826 }], { label: "x", locationCode: 2840, languageCode: "en", ttlDays: 365 });
    expect((await svc().keywordMetrics("app-a", ["crm"], OPTS)).results[0]!.searchVolume).toBe(10);
    expect((await svc().keywordMetrics("app-a", ["crm"], { locationCode: 2826, languageCode: "en" })).results[0]!.searchVolume).toBe(20);
  });
});

describe("configuration: paid lookups are opt-in", () => {
  const base = { ADMIN_KEY: "a-long-enough-admin-key", DATAFORSEO_LOGIN: "me@example.com", DATAFORSEO_PASSWORD: "secret" } as NodeJS.ProcessEnv;

  it("are OFF by default, even when credentials are present", () => {
    expect(loadConfig(base).dataforseoEnabled).toBe(false);
    expect(loadConfig({ ...base, DATAFORSEO_ENABLED: "false" }).dataforseoEnabled).toBe(false);
    expect(loadConfig({ ...base, DATAFORSEO_ENABLED: "" }).dataforseoEnabled).toBe(false);
    expect(loadConfig({ ADMIN_KEY: base.ADMIN_KEY } as NodeJS.ProcessEnv).dataforseoEnabled).toBe(false); // no credentials at all is fine
  });

  it("turn on only with an explicit yes, and refuse to start enabled without credentials", () => {
    for (const v of ["true", "1", "yes", "ON", " True "]) expect(loadConfig({ ...base, DATAFORSEO_ENABLED: v }).dataforseoEnabled, v).toBe(true);
    expect(() => loadConfig({ ADMIN_KEY: base.ADMIN_KEY, DATAFORSEO_ENABLED: "true" } as NodeJS.ProcessEnv)).toThrow(/DATAFORSEO_ENABLED/);
  });
});

describe("HTTP", () => {
  const mk = (paid: boolean) =>
    createApp({ db, service: new KeywordService(db, paid ? new SpyProvider() : null, { now: () => now }), properties: new PropertyService(db, {}), adminKey: ADMIN, paidLookups: paid });
  const admin = { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" };

  it("/health states whether anything can be bought", async () => {
    expect(((await (await mk(false).request("/health")).json()) as any).paid_lookups).toBe(false);
    expect(((await (await mk(true).request("/health")).json()) as any).paid_lookups).toBe(true);
  });

  it("serves keyword metrics without a provider, and tells the caller nothing was bought", async () => {
    const app = mk(false);
    const key = ((await (await app.request("/admin/callers", { method: "POST", headers: admin, body: JSON.stringify({ id: "app-b" }) })).json()) as any).api_key;
    const res = await app.request("/v1/keywords/metrics", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ keywords: ["crm tools"] }) });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.results[0].status).toBe("not_looked_up");
    expect(body.summary).toMatchObject({ costUsd: 0, paidLookups: "disabled" });
  });

  it("the import route is operator-only, validates its body, and round-trips through the metrics API", async () => {
    const app = mk(false);
    const rows = [{ keyword: "crm tools", search_volume: 5400, measured_at: "2026-09-15T00:00:00Z" }];
    expect((await app.request("/admin/keywords/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: "app-export", attest_measured: true, rows }) })).status).toBe(403);
    const key = ((await (await app.request("/admin/callers", { method: "POST", headers: admin, body: JSON.stringify({ id: "app-c" }) })).json()) as any).api_key;
    const asApp = await app.request("/admin/keywords/import", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ label: "app-export", attest_measured: true, rows }) });
    expect(asApp.status).toBe(403); // an app key must not be able to load data into the shared cache
    expect((await app.request("/admin/keywords/import", { method: "POST", headers: admin, body: JSON.stringify({ label: "bad label!", attest_measured: true, rows }) })).status).toBe(400);
    expect((await app.request("/admin/keywords/import", { method: "POST", headers: admin, body: JSON.stringify({ label: "ok", attest_measured: true, rows: [] }) })).status).toBe(400);
    // the label "measured" is a claim: an import that does not attest to it is refused
    const noAttest = await app.request("/admin/keywords/import", { method: "POST", headers: admin, body: JSON.stringify({ label: "app-export", rows }) });
    expect(noAttest.status).toBe(400);
    expect(JSON.stringify(await noAttest.json())).toContain("attest_measured");
    const falseAttest = await app.request("/admin/keywords/import", { method: "POST", headers: admin, body: JSON.stringify({ label: "app-export", attest_measured: false, rows }) });
    expect(falseAttest.status).toBe(400);
    const ok = await app.request("/admin/keywords/import", { method: "POST", headers: admin, body: JSON.stringify({ label: "app-export", attest_measured: true, rows }) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ received: 1, imported: 1 });
    const m: any = await (await app.request("/v1/keywords/metrics", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ keywords: ["crm tools"] }) })).json();
    expect(m.results[0]).toMatchObject({ status: "measured", searchVolume: 5400, source: "import:app-export", cached: true });
  });
});
