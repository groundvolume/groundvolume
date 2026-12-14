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
import { KeywordService } from "../src/service";
import { Vault } from "../src/vault";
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
  const other = await accounts.register("o@example.com", PW);
  const session = (await accounts.login("me@example.com", PW))!.token;
  const fullKey = await accounts.rotateApiKey(user);
  const dash = (path: string, init: { method?: string; body?: unknown } = {}) =>
    app.request(`/app/api${path}`, { method: init.method ?? (init.body ? "POST" : "GET"), headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) });
  const get = (path: string, key: string, headers: Record<string, string> = {}) => app.request(`/v1${path}`, { headers: { Authorization: `Bearer ${key}`, ...headers } });
  const makeKey = async (body: Record<string, unknown>) => {
    const r = await dash("/data-keys", { body: { label: "test", scopes: ["sites:read", "search:read", "keywords:read", "ai:read", "reports:read"], ...body } });
    return { status: r.status, ...((await r.json()) as { id: number; key: string }) };
  };

  // property A with data; property B with other data
  const a = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'sc-domain:a.example.com',true) RETURNING id", [user.caller]);
  const b = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'https://b.example.com/',true) RETURNING id", [user.caller]);
  const c = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'https://c.example.com/',true) RETURNING id", [other.caller]);
  const q = (prop: string, query: string, impressions: number, clicks: number, position: number) =>
    db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc',$2,$3,$4,$5,'2026-07-01','2026-09-28')", [prop, query, impressions, clicks, position]);
  const pg = (prop: string, query: string, page: string, impressions: number, clicks: number, position: number) =>
    db.query("INSERT INTO site_query_pages (property_id, source, query, page, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc',$2,$3,$4,$5,$6,'2026-07-01','2026-09-28')", [prop, query, page, impressions, clicks, position]);
  const A = a[0]!.id;
  await q(A, "price analysis software", 800, 0, 13.6);
  await q(A, "competitor pricing", 300, 1, 9);
  await q(A, "brand name", 500, 400, 1.1);
  await q(A, "=cmd|' /C calc'!A0", 60, 0, 30);
  await pg(A, "price analysis software", "https://a.example.com/price/", 700, 0, 13);
  await pg(A, "price analysis software", "https://a.example.com/guide/", 100, 0, 15);
  await pg(A, "price analysis software", "https://a.example.com/far/", 50, 0, 70);
  await pg(A, "competitor pricing", "https://a.example.com/price/", 300, 1, 9);
  await pg(A, "brand name", "https://a.example.com/", 500, 400, 1.1);
  await q(b[0]!.id, "other site phrase", 900, 9, 5);
  await q(c[0]!.id, "secret phrase", 999, 9, 5);
  return { app, dash, get, makeKey, fullKey, user, other, A: Number(A), B: Number(b[0]!.id), C: Number(c[0]!.id) };
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
});

describe("scoped keys", () => {
  it("are created once, stored hashed, listed without the secret, and revocable", async () => {
    const w = await world();
    const k = await w.makeKey({});
    expect(k.status).toBe(201);
    expect(k.key.startsWith("gvk_")).toBe(true);
    const listed = JSON.stringify(await (await w.dash("/data-keys")).json());
    expect(listed).not.toContain(k.key);
    expect((await w.get("/sites", k.key)).status).toBe(200);
    expect((await w.dash(`/data-keys/${k.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await w.get("/sites", k.key)).status).toBe(401);
  });

  it("only reach the data API: no tools, no spending, no writes, no other routes", async () => {
    const w = await world();
    const k = await w.makeKey({});
    expect((await w.app.request("/v1/tools/keyword_metrics", { method: "POST", headers: { Authorization: `Bearer ${k.key}`, "Content-Type": "application/json" }, body: JSON.stringify({ keywords: ["x"] }) })).status).toBe(403);
    expect((await w.app.request("/v1/keywords/metrics", { method: "POST", headers: { Authorization: `Bearer ${k.key}`, "Content-Type": "application/json" }, body: "{}" })).status).toBe(403);
    expect((await w.app.request("/v1/properties", { headers: { Authorization: `Bearer ${k.key}` } })).status).toBe(403);
    expect((await w.app.request("/v1/sites", { method: "POST", headers: { Authorization: `Bearer ${k.key}` } })).status).toBe(403);
    expect((await w.get("/sites", "gvk_" + "x".repeat(30))).status).toBe(401);
  });

  it("enforce scopes, and expire", async () => {
    const w = await world();
    const narrow = await w.makeKey({ scopes: ["sites:read"] });
    expect((await w.get("/sites", narrow.key)).status).toBe(200);
    const denied = await w.get(`/sites/${w.A}/queries`, narrow.key);
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as any).required).toBe("search:read");
    const short = await w.makeKey({ expires_in_days: 1 });
    expect((await w.get("/sites", short.key)).status).toBe(200);
    await db.query("UPDATE api_keys SET expires_at = now() - interval '1 minute' WHERE id = $1", [short.id]);
    expect((await w.get("/sites", short.key)).status).toBe(401);
  });

  it("limited to one site cannot read another site, projects, or someone else's property", async () => {
    const w = await world();
    const k = await w.makeKey({ property_id: w.A });
    const sites = (await (await w.get("/sites", k.key)).json()) as { sites: { id: number }[] };
    expect(sites.sites.map((s) => s.id)).toEqual([w.A]);
    expect((await w.get(`/sites/${w.A}/queries`, k.key)).status).toBe(200);
    expect((await w.get(`/sites/${w.B}/queries`, k.key)).status).toBe(403);
    expect((await w.get("/projects", k.key)).status).toBe(403);
    expect((await w.makeKey({ property_id: w.C })).status).toBe(400);
    expect((await w.makeKey({ property_id: w.A, connection_id: 1 })).status).toBe(400);
  });

  it("are rate limited per key", async () => {
    const w = await world();
    const k = await w.makeKey({});
    let last = 200;
    for (let i = 0; i < 61; i++) last = (await w.get("/sites", k.key)).status;
    expect(last).toBe(429);
    const other = await w.makeKey({});
    expect((await w.get("/sites", other.key)).status).toBe(200);
  });
});

describe("data endpoints", () => {
  it("work with the full account key too, and never show another account's data", async () => {
    const w = await world();
    const sites = (await (await w.get("/sites", w.fullKey)).json()) as { sites: { id: number }[] };
    expect(sites.sites.map((s) => s.id)).toEqual([w.A, w.B]);
    expect((await w.get(`/sites/${w.C}/queries`, w.fullKey)).status).toBe(404);
    expect(JSON.stringify(await (await w.get(`/sites/${w.A}/queries`, w.fullKey)).json())).not.toContain("secret phrase");
  });

  it("lists queries with the ranking page, filters, sorts and paginates", async () => {
    const w = await world();
    const r = (await (await w.get(`/sites/${w.A}/queries?limit=2`, w.fullKey)).json()) as any;
    expect(r.label).toBe("measured");
    expect(r.queries.map((x: any) => x.query)).toEqual(["price analysis software", "brand name"]);
    expect(r.queries[0]).toMatchObject({ page: "https://a.example.com/price/", impressions: 800, clicks: 0, ctr: 0, position: 13.6, periodStart: "2026-07-01", periodEnd: "2026-09-28" });
    expect(r.next_cursor).toBeTruthy();
    const next = (await (await w.get(`/sites/${w.A}/queries?limit=2&cursor=${r.next_cursor}`, w.fullKey)).json()) as any;
    expect(next.queries).toHaveLength(2);
    const range = (await (await w.get(`/sites/${w.A}/queries?position_min=4&position_max=20&min_impressions=100`, w.fullKey)).json()) as any;
    expect(range.queries.map((x: any) => x.query)).toEqual(["price analysis software", "competitor pricing"]);
    const search = (await (await w.get(`/sites/${w.A}/queries?q=pric&sort=position`, w.fullKey)).json()) as any;
    expect(search.queries.map((x: any) => x.query)).toEqual(["competitor pricing", "price analysis software"]);
    expect((await w.get(`/sites/${w.A}/queries?cursor=garbage`, w.fullKey)).status).toBe(400);
    expect((await w.get(`/sites/${w.A}/queries?sort=drop_table`, w.fullKey)).status).toBe(400);
  });

  it("exports CSV with formula-like cells kept as text", async () => {
    const w = await world();
    const res = await w.get(`/sites/${w.A}/queries?format=csv`, w.fullKey);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const text = await res.text();
    expect(text.split("\r\n")[0]).toBe("query,source,impressions,clicks,ctr,position,page,periodStart,periodEnd");
    expect(text).toContain("'=cmd");
    expect(text).not.toMatch(/(^|\r\n)=cmd/);
  });

  it("lists pages with query counts and top queries, and quick wins", async () => {
    const w = await world();
    const pages = (await (await w.get(`/sites/${w.A}/pages`, w.fullKey)).json()) as any;
    const price = pages.pages.find((p: any) => p.page === "https://a.example.com/price/");
    expect(price).toMatchObject({ impressions: 1000, queries: 2 });
    expect(price.topQueries[0].query).toBe("price analysis software");
    const wins = (await (await w.get(`/sites/${w.A}/quick-wins`, w.fullKey)).json()) as any;
    expect(wins.quick_wins.map((x: any) => x.query)).toEqual(["price analysis software", "competitor pricing"]);
  });

  it("answers repeat calls with a 304 when nothing changed", async () => {
    const w = await world();
    const first = await w.get("/sites", w.fullKey);
    const etag = first.headers.get("etag")!;
    expect(etag).toBeTruthy();
    expect((await w.get("/sites", w.fullKey, { "If-None-Match": etag })).status).toBe(304);
  });

  it("reads keywords for free: cached volumes only, never a purchase", async () => {
    const w = await world();
    const r = await w.get("/keywords?keyword=crm%20software", w.fullKey);
    expect(r.status).toBe(200);
    expect(JSON.stringify(await r.json())).toContain("not_looked_up");
    expect((await w.get("/keywords", w.fullKey)).status).toBe(400);
  });

  it("one unusable keyword never refuses the whole batch: blanks are ignored, bad ones come back as invalid", async () => {
    const w = await world();
    const long = "x".repeat(300);
    const r = await w.get(`/keywords?keyword=crm%20software&keyword=&keyword=%20%20&keyword=${long}&keyword=bad%3Cscript%3E`, w.fullKey);
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    const by = new Map(body.results.map((m: any) => [m.keyword, m.status]));
    expect(by.get("crm software")).toBe("not_looked_up");
    expect(by.get(long)).toBe("invalid");
    expect(by.get("bad<script>")).toBe("invalid");
    expect(body.results).toHaveLength(3);
    expect((await w.get(`/keywords?keyword=${"y".repeat(1001)}`, w.fullKey)).status).toBe(400);
    expect((await w.get("/keywords?keyword=&keyword=", w.fullKey)).status).toBe(400);
  });
});

describe("limited keys and keyword signals", () => {
  it("a site-limited key sees only its own site's numbers through /v1/keywords", async () => {
    const w = await world();
    await db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc','shared phrase',400,2,8,'2026-07-01','2026-09-28')", [w.A]);
    await db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc','shared phrase',900,9,5,'2026-07-01','2026-09-28')", [w.B]);
    const sites = async (key: string) => ((await (await w.get("/keywords?keyword=shared%20phrase", key)).json()) as any).results[0].siteSignals.map((s: any) => s.siteUrl).sort();
    expect(await sites(w.fullKey)).toEqual(["https://b.example.com/", "sc-domain:a.example.com"]);
    const onlyA = await w.makeKey({ property_id: w.A });
    expect(await sites(onlyA.key)).toEqual(["sc-domain:a.example.com"]);
  });

  it("report project sections need the matching scope", async () => {
    const w = await world();
    const noAi = await w.makeKey({ scopes: ["reports:read", "search:read"] });
    const r = (await (await w.get(`/sites/${w.A}/report`, noAi.key)).json()) as any;
    expect(r.aiVisibility).toBeNull();
    expect(r.contentGaps).toBeNull();
  });
});

describe("report and suggestions", () => {
  it("builds a report from the site's search data and says what it left out", async () => {
    const w = await world();
    const r = (await (await w.get(`/sites/${w.A}/report`, w.fullKey)).json()) as any;
    expect(r.summary).toMatchObject({ site: "sc-domain:a.example.com", queries: 4, impressions: 1660, clicks: 401, label: "measured" });
    expect(r.summary).toMatchObject({ periodStart: "2026-07-01", periodEnd: "2026-09-28" });
    expect(r.visibilityWithoutClicks.map((p: any) => p.page)).toEqual(["https://a.example.com/price/", "https://a.example.com/guide/"]);
    expect(r.cannibalisation[0]).toMatchObject({ query: "price analysis software", impressions: 800 });
    expect(r.cannibalisation[0].pages).toHaveLength(2);
    // a third page at position 70 is not competing and is left out
    expect(r.cannibalisation[0].pages.map((p: any) => p.page)).not.toContain("https://a.example.com/far/");
    expect(r.quickWins.length).toBeGreaterThan(0);
    expect(r.contentGaps).toBeNull();
    expect(r.notes.join(" ")).toContain("No connected project");
    const md = await (await w.get(`/sites/${w.A}/report?format=md`, w.fullKey)).text();
    expect(md).toContain("# Search report: sc-domain:a.example.com");
    expect(md).toContain("Pages competing for the same query");
  });

  it("turns it into evidence-backed suggestions, most worth looking at first, and changes nothing", async () => {
    const w = await world();
    const r = (await (await w.get(`/sites/${w.A}/suggestions`, w.fullKey)).json()) as any;
    const types = r.suggestions.map((s: any) => s.type);
    expect(types).toContain("low_click_rate");
    expect(types).toContain("cannibalisation");
    expect(types).toContain("quick_win");
    const priorities = r.suggestions.map((s: any) => s.priority);
    expect(priorities).toEqual([...priorities].sort((a: number, b: number) => b - a));
    const low = r.suggestions.find((s: any) => s.type === "low_click_rate");
    expect(low.evidence).toMatchObject({ impressions: 1000, clicks: 1, label: "measured" });
    expect(low.suggestion).toContain("price analysis software");
    expect(low.id).toMatch(/^[0-9a-f]{12}$/);
    expect(r.note).toContain("never changes a site");
    const csv = await (await w.get(`/sites/${w.A}/suggestions?format=csv&min_priority=1`, w.fullKey)).text();
    expect(csv.split("\r\n")[0]).toBe("id,type,priority,page,query,suggestion");
    const before = await db.query("SELECT count(*) FROM site_queries");
    await w.get(`/sites/${w.A}/suggestions`, w.fullKey);
    expect(await db.query("SELECT count(*) FROM site_queries")).toEqual(before);
  });

  it("a key limited to one site gets the search-data report without project sections", async () => {
    const w = await world();
    const k = await w.makeKey({ property_id: w.A });
    const r = (await (await w.get(`/sites/${w.A}/report`, k.key)).json()) as any;
    expect(r.notes.join(" ")).toContain("limited to one site");
    expect(r.summary.queries).toBe(4);
  });
});
