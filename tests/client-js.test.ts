// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { Groundvolume, GroundvolumeError } from "../packages/client-js/src/index";
import { AccountService } from "../src/accounts";
import { createApp } from "../src/app";
import { ConnectionService } from "../src/connections";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { PropertyService } from "../src/properties";
import { KeywordService } from "../src/service";
import { Vault } from "../src/vault";
import { signPayload } from "../src/webhooks";
import { createTestDb } from "./helpers/db";

const PW = "correct horse battery";
let db: Db;

async function world() {
  const accounts = new AccountService(db, { allowSignup: true });
  const properties = new PropertyService(db, {});
  const app = createApp({
    db, service: new KeywordService(db, null, { cacheTtlDays: 30, signals: properties.signals }), properties, adminKey: "admin-key-0123456789",
    accountsApi: { accounts, connections: new ConnectionService(db, new Vault(randomBytes(32))) },
  });
  const user = await accounts.register("me@example.com", PW);
  const session = (await accounts.login("me@example.com", PW))!.token;
  const calls: string[] = [];
  const viaApp = ((url: string, init?: RequestInit) => {
    calls.push(url);
    const u = new URL(url);
    return Promise.resolve(app.request(u.pathname + u.search, init));
  }) as unknown as typeof fetch;
  const key = (
    (await (await app.request("/app/api/data-keys", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` }, body: JSON.stringify({ label: "client test", scopes: ["sites:read", "search:read", "keywords:read", "reports:read"] }) })).json()) as { key: string }
  ).key;
  const prop = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'sc-domain:a.example.com',true) RETURNING id", [user.caller]);
  for (let i = 0; i < 7; i++) {
    await db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc',$2,$3,0,12,'2026-07-01','2026-09-28')", [prop[0]!.id, `query number ${i}`, 100 + i]);
  }
  await db.query("INSERT INTO site_query_pages (property_id, source, query, page, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc','query number 6','https://a.example.com/p/',106,0,12,'2026-07-01','2026-09-28')", [prop[0]!.id]);
  return { gv: new Groundvolume({ apiKey: key, baseUrl: "https://gv.test", fetch: viaApp }), calls, siteId: Number(prop[0]!.id), key, viaApp };
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
});

describe("JavaScript client", () => {
  it("lists sites, queries, pages, quick wins, report and suggestions", async () => {
    const w = await world();
    const sites = await w.gv.sites.list();
    expect(sites.map((s) => s.site)).toEqual(["sc-domain:a.example.com"]);
    const page = await w.gv.sites.queries(w.siteId, { limit: 3, sort: "impressions" });
    expect(page.queries.map((q) => q.query)).toEqual(["query number 6", "query number 5", "query number 4"]);
    expect(page.queries[0]!.page).toBe("https://a.example.com/p/");
    expect(page.next_cursor).toBeTruthy();
    expect((await w.gv.sites.pages(w.siteId)).pages[0]!.page).toBe("https://a.example.com/p/");
    expect((await w.gv.sites.quickWins(w.siteId))[0]!.query).toBe("query number 6");
    expect((await w.gv.sites.report(w.siteId)).summary.queries).toBe(7);
    expect(await w.gv.sites.reportMarkdown(w.siteId)).toContain("# Search report");
    expect((await w.gv.sites.suggestions(w.siteId)).length).toBeGreaterThan(0);
    expect(await w.gv.sites.queriesCsv(w.siteId, { limit: 2 })).toContain("query,source,impressions");
    expect((await w.gv.keywords.get(["crm software"])).results).toHaveLength(1);
  });

  it("walks every page with allQueries", async () => {
    const w = await world();
    const seen: string[] = [];
    for await (const q of w.gv.sites.allQueries(w.siteId, { limit: 3 })) seen.push(q.query);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it("sends If-None-Match on repeat calls and serves the 304 from memory", async () => {
    const w = await world();
    const first = await w.gv.sites.list();
    const second = await w.gv.sites.list();
    expect(second).toEqual(first);
    expect(w.calls.filter((c) => c.endsWith("/v1/sites"))).toHaveLength(2);
  });

  it("turns API errors into GroundvolumeError with the code and status", async () => {
    const w = await world();
    const bad = new Groundvolume({ apiKey: "gvk_wrong", baseUrl: "https://gv.test", fetch: w.viaApp });
    const e = (await bad.sites.list().catch((x) => x)) as GroundvolumeError;
    expect(e).toBeInstanceOf(GroundvolumeError);
    expect(e).toMatchObject({ status: 401, code: "invalid_api_key" });
    const denied = (await w.gv.projects.aiVisibility(1).catch((x) => x)) as GroundvolumeError;
    expect(denied).toMatchObject({ status: 403, code: "insufficient_scope" });
    const down = new Groundvolume({ apiKey: "gvk_x", baseUrl: "https://gv.test", fetch: (async () => { throw new Error("offline"); }) as typeof fetch });
    expect(await down.sites.list().catch((x) => x)).toMatchObject({ status: 0, code: "network_error" });
  });

  it("retries a 429 after Retry-After", async () => {
    let n = 0;
    const fake = (async () => (n++ === 0 ? new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Retry-After": "1" } }) : new Response(JSON.stringify({ sites: [] }), { status: 200 }))) as unknown as typeof fetch;
    const gv = new Groundvolume({ apiKey: "gvk_x", baseUrl: "https://gv.test", fetch: fake });
    expect(await gv.sites.list()).toEqual([]);
    expect(n).toBe(2);
    const noRetry = new Groundvolume({ apiKey: "gvk_x", baseUrl: "https://gv.test", fetch: (async () => new Response("{}", { status: 429, headers: { "Retry-After": "7" } })) as unknown as typeof fetch, maxRetries: 0 });
    expect(await noRetry.sites.list().catch((x) => x)).toMatchObject({ status: 429, retryAfterSeconds: 7 });
  }, 10_000);

  it("verifies webhook signatures: right secret passes, wrong secret, tampered body and old timestamp fail", async () => {
    const body = JSON.stringify({ id: "evt_1", event: "site.synced" });
    const secret = "whsec_test";
    const t = Math.floor(Date.now() / 1000);
    const sig = `t=${t},v1=${signPayload(secret, t, body)}`;
    expect(await Groundvolume.verifyWebhook({ secret, body, signature: sig })).toBe(true);
    expect(await Groundvolume.verifyWebhook({ secret: "whsec_other", body, signature: sig })).toBe(false);
    expect(await Groundvolume.verifyWebhook({ secret, body: body + " ", signature: sig })).toBe(false);
    const old = t - 3600;
    expect(await Groundvolume.verifyWebhook({ secret, body, signature: `t=${old},v1=${signPayload(secret, old, body)}` })).toBe(false);
    expect(await Groundvolume.verifyWebhook({ secret, body, signature: "garbage" })).toBe(false);
    expect(await Groundvolume.verifyWebhook({ secret, body, signature: null })).toBe(false);
  });
});
