// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import { createApp, sha256 } from "../src/app";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { PropertyService } from "../src/properties";
import { KeywordService } from "../src/service";
import { TOOLS } from "../src/tools";
import { createTestDb } from "./helpers/db";

const KEY = "gv_testkey0123456789";
let db: Db;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
  await db.query("INSERT INTO callers (id, key_hash) VALUES ($1,$2)", ["tester", sha256(KEY)]);
  // No provider: nothing can be bought, so these tests also prove the AI connector cannot spend.
  app = createApp({ db, service: new KeywordService(db, null), properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789" });
});

const rpc = (body: unknown, opts: { key?: string | null; query?: string; headers?: Record<string, string> } = {}) =>
  app.request(`/mcp${opts.query ?? ""}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(opts.key === null ? {} : { Authorization: `Bearer ${opts.key ?? KEY}` }), ...opts.headers },
    body: JSON.stringify(body),
  });
const call = async (body: unknown, opts?: Parameters<typeof rpc>[1]) => (await rpc(body, opts)).json() as Promise<any>;

describe("MCP endpoint", () => {
  it("requires a valid API key", async () => {
    const none = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key: null });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("Bearer");
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { key: "gv_wrong" })).status).toBe(401);
  });

  it("initialises, negotiating the protocol version", async () => {
    const r = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } } });
    expect(r.result.protocolVersion).toBe("2025-03-26");
    expect(r.result.capabilities.tools).toBeDefined();
    expect(r.result.serverInfo.name).toBe("groundvolume");
    const unknown = await call({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    expect(unknown.result.protocolVersion).toBe("2025-06-18");
  });

  it("answers notifications with 202 and no body, and ping with an empty result", async () => {
    const n = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(n.status).toBe(202);
    expect(await n.text()).toBe("");
    expect((await call({ jsonrpc: "2.0", id: 3, method: "ping" })).result).toEqual({});
  });

  it("lists every tool with a schema, read-only hints, and Chinese descriptions on request", async () => {
    const en = await call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(en.result.tools.map((t: any) => t.name)).toEqual(TOOLS.map((t) => t.name));
    const km = en.result.tools.find((t: any) => t.name === "keyword_metrics");
    expect(km.inputSchema.type).toBe("object");
    expect(km.inputSchema.required).toEqual(["keywords"]);
    expect(km.annotations.readOnlyHint).toBe(true);
    expect(en.result.tools.find((t: any) => t.name === "add_discovery_seeds").annotations.readOnlyHint).toBe(false);
    const zh = await call({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { query: "?lang=zh" });
    expect(zh.result.tools[0].description).toMatch(/[一-鿿]/);
    expect(en.result.tools[0].description).not.toMatch(/[一-鿿]/);
    const viaHeader = await call({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { headers: { "Accept-Language": "zh-CN,zh;q=0.9" } });
    expect(viaHeader.result.tools[0].description).toMatch(/[一-鿿]/);
  });

  it("runs keyword_metrics with no provider: nothing is bought and the result says so", async () => {
    const r = await call({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "keyword_metrics", arguments: { keywords: ["crm software"] } } });
    expect(r.result.isError).toBe(false);
    const payload = JSON.parse(r.result.content[0].text);
    expect(JSON.stringify(payload)).toContain("not_looked_up");
    expect(r.result.structuredContent).toEqual(payload);
  });

  it("returns bad arguments as a tool error the model can read, and unknown tools as a protocol error", async () => {
    const bad = await call({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "keyword_metrics", arguments: { keywords: [] } } });
    expect(bad.result.isError).toBe(true);
    expect(bad.result.content[0].text).toContain("bad_arguments");
    const unknown = await call({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "drop_tables", arguments: {} } });
    expect(unknown.error.code).toBe(-32602);
    expect((await call({ jsonrpc: "2.0", id: 7, method: "resources/list" })).error.code).toBe(-32601);
  });

  it("handles batches and rejects malformed bodies", async () => {
    const out = await call([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]);
    expect(out.map((o: any) => o.id)).toEqual([1, 2]);
    const bad = await app.request("/mcp", { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: "not json" });
    expect(bad.status).toBe(400);
    expect((await app.request("/mcp", { method: "GET" })).status).toBe(405);
  });

  it("scopes data to the caller behind the key", async () => {
    await db.query("INSERT INTO callers (id, key_hash) VALUES ($1,$2)", ["other", sha256("gv_otherkey0123456789")]);
    await db.query("INSERT INTO properties (caller, site_url, use_gsc) VALUES ('other', 'https://secret.example/', true)");
    const mine = await call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sites", arguments: {} } });
    expect(mine.result.content[0].text).not.toContain("secret.example");
    const theirs = await call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sites", arguments: {} } }, { key: "gv_otherkey0123456789" });
    expect(theirs.result.content[0].text).toContain("secret.example");
  });
});

describe("quick_wins tool", () => {
  it("returns the caller's own page-one/two queries with the ranking page, and never another caller's", async () => {
    await db.query("INSERT INTO callers (id, key_hash) VALUES ($1,$2)", ["other", sha256("gv_otherkey0123456789")]);
    const mine = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ('tester','https://blog.example.com/',true) RETURNING id");
    const theirs = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ('other','https://secret.example/',true) RETURNING id");
    const q = (prop: string, query: string, impressions: number, position: number) =>
      db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc',$2,$3,2,$4,'2026-07-01','2026-09-28')", [prop, query, impressions, position]);
    await q(mine[0]!.id, "price analysis software", 800, 13.6);
    await q(mine[0]!.id, "brand name", 500, 1.2);
    await q(theirs[0]!.id, "secret query", 900, 9);
    await db.query("INSERT INTO site_query_pages (property_id, source, query, page, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc','price analysis software','https://blog.example.com/price-analysis-software/',800,2,13.6,'2026-07-01','2026-09-28')", [mine[0]!.id]);

    const r = await call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "quick_wins", arguments: {} } });
    expect(r.result.isError).toBe(false);
    const out = JSON.parse(r.result.content[0].text);
    expect(out.label).toBe("measured");
    expect(out.sites).toHaveLength(1);
    expect(out.sites[0].quickWins).toEqual([{ query: "price analysis software", page: "https://blog.example.com/price-analysis-software/", impressions: 800, clicks: 2, position: 13.6, upside: 78 }]);
    expect(r.result.content[0].text).not.toContain("secret");
    const none = await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "quick_wins", arguments: { site_url: "https://nope.example/" } } });
    expect(JSON.parse(none.result.content[0].text).sites).toEqual([]);
  });
});

describe("function definitions and OpenAPI", () => {
  it("serves OpenAI-compatible function definitions publicly, with Chinese on request", async () => {
    const r = await app.request("/tools.json");
    const body = (await r.json()) as { tools: { type: string; function: { name: string; description: string; parameters: { type: string } } }[] };
    expect(r.status).toBe(200);
    expect(body.tools).toHaveLength(TOOLS.length);
    expect(body.tools[0]).toMatchObject({ type: "function", function: { name: "keyword_metrics", parameters: { type: "object" } } });
    const zh = (await (await app.request("/tools.json?lang=zh")).json()) as typeof body;
    expect(zh.tools[0]!.function.description).toMatch(/[一-鿿]/);
    const mcp = (await (await app.request("/tools.json?format=mcp")).json()) as { tools: { inputSchema: unknown }[] };
    expect(mcp.tools[0]!.inputSchema).toBeDefined();
  });

  it("serves an OpenAPI 3.1 document with one operation per tool and bearer auth", async () => {
    const doc = (await (await app.request("http://gv.example.com/openapi.json")).json()) as any;
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers[0].url).toBe("http://gv.example.com");
    expect(Object.keys(doc.paths)).toEqual(TOOLS.map((t) => `/v1/tools/${t.name}`));
    expect(doc.paths["/v1/tools/keyword_metrics"].post.operationId).toBe("keyword_metrics");
    expect(doc.paths["/v1/tools/add_discovery_seeds"].post["x-openai-isConsequential"]).toBe(true);
    expect(doc.paths["/v1/tools/keyword_metrics"].post["x-openai-isConsequential"]).toBe(false);
    expect(doc.components.securitySchemes.bearerAuth.scheme).toBe("bearer");
  });

  it("runs a tool over plain HTTP for function-calling loops, and enforces the key", async () => {
    const url = "/v1/tools/keyword_metrics";
    expect((await app.request(url, { method: "POST", body: "{}" })).status).toBe(401);
    const ok = await app.request(url, { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ keywords: ["a b"] }) });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { result: unknown }).result).toBeDefined();
    const bad = await app.request(url, { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ keywords: [] }) });
    expect(bad.status).toBe(400);
    const missing = await app.request("/v1/tools/nope", { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: "{}" });
    expect(missing.status).toBe(404);
  });
});
