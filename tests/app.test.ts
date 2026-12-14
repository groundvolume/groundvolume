// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { migrate, type Db } from "../src/db";
import { createTestDb } from "./helpers/db";
import {
  ProviderAuthError,
  type KeywordVolumeProvider,
  type KeywordVolumeRequest,
  type KeywordVolumeResult,
} from "../src/providers/types";
import { PropertyService } from "../src/properties";
import { KeywordService } from "../src/service";
import type { SiteQueryRow, SiteQuerySource } from "../src/sources/types";

const ADMIN = "admin-key-1234567890";

class FakeProvider implements KeywordVolumeProvider {
  readonly name = "fake";
  readonly source = "fake:test";
  readonly label = "measured" as const;
  readonly licenceClass = "commercial-ok" as const;
  readonly maxKeywordsPerRequest = 1000;
  failAuth = false;
  calls = 0;
  estimateCostUsd() {
    return 0.09;
  }
  async fetchKeywordVolume(req: KeywordVolumeRequest): Promise<KeywordVolumeResult> {
    this.calls++;
    if (this.failAuth) throw new ProviderAuthError("fake", "credentials rejected");
    return { items: req.keywords.map((k) => ({ keyword: k, searchVolume: 100, cpc: 1, competitionIndex: 10, monthly: [] })), costUsd: 0.09 };
  }
}

let db: Db;
let provider: FakeProvider;
let app: ReturnType<typeof createApp>;
let gscRows: SiteQueryRow[] = [];
let gscFail: Error | null = null;
const fakeGsc: SiteQuerySource = {
  name: "gsc",
  async fetchQueries() {
    if (gscFail) throw gscFail;
    return gscRows;
  },
};

const admin = { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" };
const post = (path: string, headers: Record<string, string>, body: unknown) =>
  app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

async function makeCaller(id: string, caps?: { daily_cap_usd: number; monthly_cap_usd: number }): Promise<string> {
  const res = await post("/admin/callers", admin, { id, ...caps });
  expect(res.status).toBe(201);
  return ((await res.json()) as any).api_key;
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
  provider = new FakeProvider();
  gscRows = [];
  gscFail = null;
  const properties = new PropertyService(db, { gsc: fakeGsc });
  app = createApp({ db, service: new KeywordService(db, provider, { signals: properties.signals }), properties, adminKey: ADMIN });
});

describe("auth", () => {
  it("rejects a missing or wrong caller key", async () => {
    expect((await post("/v1/keywords/metrics", {}, { keywords: ["a b"] })).status).toBe(401);
    expect((await post("/v1/keywords/metrics", { Authorization: "Bearer gv_nope" }, { keywords: ["a b"] })).status).toBe(401);
  });

  it("does not accept a caller key on admin routes, or the admin key on caller routes as a caller", async () => {
    const key = await makeCaller("alpha-app");
    const res = await app.request("/admin/callers", { headers: { Authorization: `Bearer ${key}` } });
    expect(res.status).toBe(403);
    expect((await post("/v1/keywords/metrics", { Authorization: `Bearer ${ADMIN}` }, { keywords: ["a b"] })).status).toBe(401);
  });

  it("returns the API key once and stores only its hash", async () => {
    const key = await makeCaller("beta-app");
    expect(key.startsWith("gv_")).toBe(true);
    const rows = await db.query<any>("SELECT key_hash FROM callers WHERE id = 'beta-app'");
    expect(rows[0].key_hash).not.toContain(key);
    expect((await app.request("/admin/callers", { headers: admin })).status).toBe(200);
    const list = JSON.stringify(await (await app.request("/admin/callers", { headers: admin })).json());
    expect(list).not.toContain(key);
    expect(list).not.toContain("key_hash");
  });

  it("rejects duplicate caller ids and invalid ids", async () => {
    await makeCaller("alpha-app");
    expect((await post("/admin/callers", admin, { id: "alpha-app" })).status).toBe(409);
    expect((await post("/admin/callers", admin, { id: "Bad Id!" })).status).toBe(400);
  });
});

describe("POST /v1/keywords/metrics", () => {
  it("returns labelled metrics with cost and cache summary", async () => {
    const key = await makeCaller("alpha-app");
    const res = await post("/v1/keywords/metrics", { Authorization: `Bearer ${key}` }, { keywords: ["crm tools"] });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.results[0]).toMatchObject({ keyword: "crm tools", status: "measured", searchVolume: 100, label: "measured", cached: false });
    expect(body.summary).toMatchObject({ fetched: 1, cacheHits: 0, costUsd: 0.09 });
  });

  it("validates the body", async () => {
    const key = await makeCaller("alpha-app");
    expect((await post("/v1/keywords/metrics", { Authorization: `Bearer ${key}` }, { keywords: [] })).status).toBe(400);
    expect((await post("/v1/keywords/metrics", { Authorization: `Bearer ${key}` }, { nope: 1 })).status).toBe(400);
  });

  it("answers 402 with the cap details when a budget is exceeded, and never calls the provider", async () => {
    const key = await makeCaller("tiny", { daily_cap_usd: 0.05, monthly_cap_usd: 10 });
    const res = await post("/v1/keywords/metrics", { Authorization: `Bearer ${key}` }, { keywords: ["crm tools"] });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: "budget_exceeded", period: "daily" });
    expect(provider.calls).toBe(0);
  });

  it("answers 502 provider_auth_failed (not 200 with empty data) when the provider rejects credentials", async () => {
    const key = await makeCaller("alpha-app");
    provider.failAuth = true;
    const res = await post("/v1/keywords/metrics", { Authorization: `Bearer ${key}` }, { keywords: ["crm tools"] });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "provider_auth_failed" });
    const health: any = await (await app.request("/health")).json();
    expect(health.status).toBe("degraded");
  });
});

describe("ledger reports", () => {
  it("shows a caller only its own spend, and admin all callers", async () => {
    const a = await makeCaller("app-a");
    const b = await makeCaller("app-b");
    await post("/v1/keywords/metrics", { Authorization: `Bearer ${a}` }, { keywords: ["one kw"] });
    await post("/v1/keywords/metrics", { Authorization: `Bearer ${b}` }, { keywords: ["two kw"] });
    await post("/v1/keywords/metrics", { Authorization: `Bearer ${b}` }, { keywords: ["two kw"] }); // cache hit

    const mine: any = await (await app.request("/v1/ledger", { headers: { Authorization: `Bearer ${a}` } })).json();
    expect(mine.caller).toBe("app-a");
    expect(mine.total_cost_usd).toBeCloseTo(0.09);

    const all: any = await (await app.request("/admin/ledger", { headers: admin })).json();
    expect(all.total_cost_usd).toBeCloseTo(0.18);
    expect(all.by_caller.map((c: any) => c.caller).sort()).toEqual(["app-a", "app-b"]);
    expect(all.cache_hit_rate).toBeCloseTo(1 / 3);
  });

  it("lets admin change a caller's budget", async () => {
    await makeCaller("alpha-app");
    const res = await app.request("/admin/callers/alpha-app/budget", { method: "PUT", headers: admin, body: JSON.stringify({ daily_cap_usd: 9, monthly_cap_usd: 90 }) });
    expect(res.status).toBe(200);
    const rows = await db.query<any>("SELECT daily_cap_usd, monthly_cap_usd FROM callers WHERE id = 'alpha-app'");
    expect(Number(rows[0].daily_cap_usd)).toBe(9);
    expect((await app.request("/admin/callers/ghost/budget", { method: "PUT", headers: admin, body: JSON.stringify({ daily_cap_usd: 1, monthly_cap_usd: 2 }) })).status).toBe(404);
  });
});

describe("config", () => {
  it("cleans damaged secrets and reports which ones were damaged", () => {
    const BS = String.fromCharCode(92);
    const cfg = loadConfig({
      ADMIN_KEY: "a-long-enough-admin-key",
      DATAFORSEO_LOGIN: `"me@x.com${BS}n"`,
      DATAFORSEO_PASSWORD: "clean",
    } as NodeJS.ProcessEnv);
    expect(cfg.dataforseoLogin).toBe("me@x.com");
    expect(cfg.damagedSecrets).toEqual(["DATAFORSEO_LOGIN"]);
  });

  it("refuses to start without a strong admin key", () => {
    expect(() => loadConfig({ ADMIN_KEY: "short" } as NodeJS.ProcessEnv)).toThrow(/ADMIN_KEY/);
  });
});

describe("properties and waterfall over HTTP", () => {
  const auth = (key: string) => ({ Authorization: `Bearer ${key}` });

  it("registers a property, syncs it, and reports the sync", async () => {
    const key = await makeCaller("alpha-app");
    gscRows = [{ query: "crm tools", impressions: 50, clicks: 2, position: 6 }];
    const reg = await post("/v1/properties", auth(key), { site_url: "sc-domain:example.com", gsc: true });
    expect(reg.status).toBe(201);
    const prop: any = await reg.json();
    const sync = await post(`/v1/properties/${prop.id}/sync`, auth(key), {});
    expect(sync.status).toBe(200);
    expect(((await sync.json()) as any).results[0]).toMatchObject({ source: "gsc", status: "ok", rows: 1 });
    const list: any = await (await app.request("/v1/properties", { headers: auth(key) })).json();
    expect(list.properties[0].sync[0]).toMatchObject({ source: "gsc", status: "ok" });
  });

  it("rejects bad site URLs (400) and unconfigured sources (409)", async () => {
    const key = await makeCaller("alpha-app");
    expect((await post("/v1/properties", auth(key), { site_url: "example.com", gsc: true })).status).toBe(400);
    expect((await post("/v1/properties", auth(key), { site_url: "https://example.com/", bing: true })).status).toBe(409);
    expect((await post("/v1/properties", auth(key), { site_url: "https://example.com/" })).status).toBe(400); // nothing enabled
  });

  it("surfaces a Search Console auth failure in the sync result instead of hiding it", async () => {
    const key = await makeCaller("alpha-app");
    const prop: any = await (await post("/v1/properties", auth(key), { site_url: "sc-domain:example.com", gsc: true })).json();
    gscFail = new ProviderAuthError("gsc", "add signal@x.iam.gserviceaccount.com as a user");
    const res: any = await (await post(`/v1/properties/${prop.id}/sync`, auth(key), {})).json();
    expect(res.results[0]).toMatchObject({ status: "auth_failed" });
    expect(res.results[0].message).toContain("iam.gserviceaccount.com");
  });

  it("does not let one app read, sync or delete another app's property", async () => {
    const a = await makeCaller("app-a");
    const b = await makeCaller("app-b");
    const prop: any = await (await post("/v1/properties", auth(a), { site_url: "https://a.example/", gsc: true })).json();
    expect((await post(`/v1/properties/${prop.id}/sync`, auth(b), {})).status).toBe(404);
    expect((await app.request(`/v1/properties/${prop.id}`, { method: "DELETE", headers: auth(b) })).status).toBe(404);
    expect(((await (await app.request("/v1/properties", { headers: auth(b) })).json()) as any).properties).toHaveLength(0);
  });

  it("skip_if_site_demand avoids the paid call and the report counts it", async () => {
    const key = await makeCaller("alpha-app");
    gscRows = [{ query: "crm tools", impressions: 50, clicks: 2, position: 6 }];
    const prop: any = await (await post("/v1/properties", auth(key), { site_url: "sc-domain:example.com", gsc: true })).json();
    await post(`/v1/properties/${prop.id}/sync`, auth(key), {});
    const res: any = await (await post("/v1/keywords/metrics", auth(key), { keywords: ["crm tools"], mode: "skip_if_site_demand" })).json();
    expect(res.results[0]).toMatchObject({ status: "site_demand", searchVolume: null });
    expect(res.results[0].siteSignals[0]).toMatchObject({ source: "gsc", impressions: 50 });
    expect(provider.calls).toBe(0);
    const report: any = await (await app.request("/v1/ledger", { headers: auth(key) })).json();
    expect(report.avoided_lookups).toBe(1);
    expect(report.total_cost_usd).toBe(0);
  });

  it("free_only never spends and rejects an unknown mode", async () => {
    const key = await makeCaller("alpha-app");
    const ok: any = await (await post("/v1/keywords/metrics", auth(key), { keywords: ["a b"], mode: "free_only" })).json();
    expect(ok.results[0].status).toBe("not_looked_up");
    expect(provider.calls).toBe(0);
    expect((await post("/v1/keywords/metrics", auth(key), { keywords: ["a b"], mode: "yolo" })).status).toBe(400);
  });
});
