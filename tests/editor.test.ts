// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountService } from "../src/accounts";
import { createApp } from "../src/app";
import { ConnectionService } from "../src/connections";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { PropertyService } from "../src/properties";
import { KeywordService, volumeCacheKey } from "../src/service";
import { Vault } from "../src/vault";
import { createTestDb } from "./helpers/db";

const PW = "correct horse battery";
let db: Db;

async function world() {
  const accounts = new AccountService(db, { allowSignup: true });
  const app = createApp({
    db, service: new KeywordService(db, null), properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789",
    accountsApi: { accounts, connections: new ConnectionService(db, new Vault(randomBytes(32))) },
  });
  const user = await accounts.register("me@example.com", PW);
  const other = await accounts.register("o@example.com", PW);
  const session = (await accounts.login("me@example.com", PW))!.token;
  const api = (path: string, init: { method?: string; body?: unknown } = {}) =>
    app.request(`/app/api${path}`, { method: init.method ?? (init.body ? "POST" : "GET"), headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) });
  const insights = (token: string | null, keyword: string) =>
    app.request(`/editor/insights?keyword=${encodeURIComponent(keyword)}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { api, insights, user, other };
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
});

describe("editor panel tokens and insights", () => {
  it("creates a token shown once, lists it without the secret, and revokes it", async () => {
    const w = await world();
    const made = (await (await w.api("/editor-tokens", { body: { label: "acme blog" } })).json()) as { id: number; token: string };
    expect(made.token.startsWith("gve_")).toBe(true);
    const listed = JSON.stringify(await (await w.api("/editor-tokens")).json());
    expect(listed).toContain("acme blog");
    expect(listed).not.toContain(made.token);
    expect((await w.insights(made.token, "klue alternatives")).status).toBe(200);
    expect((await w.api(`/editor-tokens/${made.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await w.insights(made.token, "klue alternatives")).status).toBe(401);
  });

  it("rejects missing, wrong, and API-key style tokens", async () => {
    const w = await world();
    expect((await w.insights(null, "x")).status).toBe(401);
    expect((await w.insights("gve_nonsense", "x")).status).toBe(401);
    expect((await w.insights("gv_" + "a".repeat(30), "x")).status).toBe(401);
  });

  it("returns cached measured volume, the caller's own site data and ranking pages, and flags a quick win", async () => {
    const w = await world();
    const made = (await (await w.api("/editor-tokens", { body: {} })).json()) as { token: string };
    const prop = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'https://blog.example.com/',true) RETURNING id", [w.user.caller]);
    await db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc','klue alternatives',300,3,12.5,'2026-07-01','2026-09-28')", [prop[0]!.id]);
    await db.query("INSERT INTO site_query_pages (property_id, source, query, page, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc','klue alternatives','https://blog.example.com/ci/',300,3,12.5,'2026-07-01','2026-09-28')", [prop[0]!.id]);
    await db.query(
      `INSERT INTO keyword_cache (cache_key, keyword, location_code, language_code, search_volume, source, licence_class, fetched_at, ttl_days)
       VALUES ($1,'klue alternatives',2840,'en',10,'dataforseo:google_ads:live','x',now(),30)`,
      [volumeCacheKey(2840, "en", "klue alternatives")],
    );

    const body = (await (await w.insights(made.token, "  Klue  Alternatives ")).json()) as any;
    expect(body.keyword).toBe("klue alternatives");
    expect(body.volume).toMatchObject({ value: 10, label: "measured", source: "dataforseo:google_ads:live" });
    expect(body.site).toMatchObject({ impressions: 300, clicks: 3, position: 12.5, pages: [{ page: "https://blog.example.com/ci/", impressions: 300 }] });
    expect(body.quickWin).toBe(true);
  });

  it("a token limited to one property never sees another property's data, and cannot be limited to someone else's property", async () => {
    const w = await world();
    const p1 = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'https://a.example.com/',true) RETURNING id", [w.user.caller]);
    const p2 = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'https://b.example.com/',true) RETURNING id", [w.user.caller]);
    const foreign = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'https://c.example.com/',true) RETURNING id", [w.other.caller]);
    for (const [id, imp] of [[p1[0]!.id, 100], [p2[0]!.id, 700]] as const) {
      await db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc','shared phrase',$2,1,9,'2026-07-01','2026-09-28')", [id, imp]);
    }
    const scoped = (await (await w.api("/editor-tokens", { body: { property_id: Number(p1[0]!.id) } })).json()) as { token: string };
    const wide = (await (await w.api("/editor-tokens", { body: {} })).json()) as { token: string };
    expect(((await (await w.insights(scoped.token, "shared phrase")).json()) as any).site.impressions).toBe(100);
    expect(((await (await w.insights(wide.token, "shared phrase")).json()) as any).site.impressions).toBe(800);
    expect((await w.api("/editor-tokens", { body: { property_id: Number(foreign[0]!.id) } })).status).toBe(404);
  });

  it("never shows another account's site data and returns empty insights for unknown keywords", async () => {
    const w = await world();
    const made = (await (await w.api("/editor-tokens", { body: {} })).json()) as { token: string };
    const theirs = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'https://secret.example/',true) RETURNING id", [w.other.caller]);
    await db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc','secret phrase',999,9,5,'2026-07-01','2026-09-28')", [theirs[0]!.id]);
    const body = (await (await w.insights(made.token, "secret phrase")).json()) as any;
    expect(body).toEqual({ keyword: "secret phrase", volume: null, site: null, quickWin: false });
    expect((await w.insights(made.token, "")).status).toBe(400);
    expect((await w.insights(made.token, "x".repeat(101))).status).toBe(400);
  });
});
