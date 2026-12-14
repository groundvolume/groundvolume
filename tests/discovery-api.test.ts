// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { migrate, type Db } from "../src/db";
import { createTestDb } from "./helpers/db";
import { DEFAULT_POLITENESS, Politeness } from "../src/discovery/politeness";
import { DEFAULT_RUNNER, DiscoveryRunner } from "../src/discovery/runner";
import { DiscoveryStore } from "../src/discovery/store";
import { DiscoveryWorker } from "../src/discovery/worker";
import { PropertyService } from "../src/properties";
import type { KeywordVolumeProvider } from "../src/providers/types";
import { KeywordService } from "../src/service";

const ADMIN = "admin-key-1234567890";
const clock = { t: Date.parse("2026-10-01T10:00:00Z") };

let db: Db;
let store: DiscoveryStore;
let app: ReturnType<typeof createApp>;
let worker: DiscoveryWorker;
let fetchLog: string[];
let handler: (url: string) => { status?: number; body: string };

const queryOf = (url: string) => new URL(url).searchParams.get("q") ?? new URL(url).searchParams.get("query") ?? "";
const suggestions = (q: string, extra: string[] = []) => JSON.stringify([q, [`${q} one`, `${q} two`, `${q} three`, `${q} four`, `${q} five`, `${q} six`, ...extra]]);

const noProvider: KeywordVolumeProvider = {
  name: "none",
  source: "none",
  label: "measured",
  licenceClass: "commercial-ok",
  maxKeywordsPerRequest: 1000,
  estimateCostUsd: () => 0,
  fetchKeywordVolume: async () => ({ items: [], costUsd: 0 }),
};

const admin = { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" };
const auth = (key: string) => ({ Authorization: `Bearer ${key}`, "Content-Type": "application/json" });
const post = (path: string, headers: Record<string, string>, body: unknown) => app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
const get = (path: string, headers: Record<string, string>) => app.request(path, { headers });

async function makeCaller(id: string): Promise<string> {
  const res = await post("/admin/callers", admin, { id });
  return ((await res.json()) as any).api_key;
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
  clock.t = Date.parse("2026-10-01T10:00:00Z");
  fetchLog = [];
  handler = (url) => (url.endsWith("/robots.txt") ? { status: 404, body: "" } : { body: suggestions(queryOf(url)) });
  store = new DiscoveryStore(db, () => new Date(clock.t));
  const politeness = new Politeness(store, { ...DEFAULT_POLITENESS }, {
    fetchImpl: (async (url: string) => {
      clock.t += 10;
      fetchLog.push(url);
      const r = handler(url);
      return new Response(r.body, { status: r.status ?? 200 });
    }) as unknown as typeof fetch,
    sleep: async (ms) => {
      clock.t += ms;
    },
    rng: () => 0,
    now: () => clock.t,
  });
  const runner = new DiscoveryRunner(store, politeness, db, DEFAULT_RUNNER);
  worker = new DiscoveryWorker(store, runner, "test-worker");
  const properties = new PropertyService(db, {});
  app = createApp({ db, service: new KeywordService(db, noProvider), properties, discovery: { store, politeness }, adminKey: ADMIN });
});

describe("auth", () => {
  it("requires an app key on every discovery route", async () => {
    for (const [method, path] of [["GET", "/v1/discovery/seeds"], ["POST", "/v1/discovery/seeds"], ["POST", "/v1/discovery/runs"], ["GET", "/v1/discovery/candidates"], ["GET", "/v1/discovery/sources"]] as const) {
      const res = await app.request(path, { method, headers: { "Content-Type": "application/json" }, body: method === "POST" ? "{}" : undefined });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it("requires the admin key on the discovery admin routes, and rejects an app key there", async () => {
    const key = await makeCaller("alpha-app");
    expect((await get("/admin/discovery/sources", auth(key))).status).toBe(403);
    expect((await app.request("/admin/discovery/sources/google_suggest", { method: "PUT", headers: auth(key), body: JSON.stringify({ enabled: false }) })).status).toBe(403);
    expect((await get("/admin/discovery/sources", admin)).status).toBe(200);
  });
});

describe("seeds", () => {
  it("creates, lists and deletes a caller's own seeds", async () => {
    const key = await makeCaller("alpha-app");
    const res = await post("/v1/discovery/seeds", auth(key), { phrases: ["Standing Desk", "crm"], language: "en", country: "us" });
    expect(res.status).toBe(201);
    const { seeds } = (await res.json()) as any;
    expect(seeds.map((s: any) => s.phrase)).toEqual(["standing desk", "crm"]);
    expect(((await (await get("/v1/discovery/seeds", auth(key))).json()) as any).seeds).toHaveLength(2);
    expect((await app.request(`/v1/discovery/seeds/${seeds[0].id}`, { method: "DELETE", headers: auth(key) })).status).toBe(200);
    expect(((await (await get("/v1/discovery/seeds", auth(key))).json()) as any).seeds).toHaveLength(1);
  });

  it("validates input and keeps seeds private to their app", async () => {
    const a = await makeCaller("app-a");
    const b = await makeCaller("app-b");
    expect((await post("/v1/discovery/seeds", auth(a), { phrases: [] })).status).toBe(400);
    const { seeds } = (await (await post("/v1/discovery/seeds", auth(a), { phrases: ["secret"] })).json()) as any;
    expect((await app.request(`/v1/discovery/seeds/${seeds[0].id}`, { method: "DELETE", headers: auth(b) })).status).toBe(404);
    expect(((await (await get("/v1/discovery/seeds", auth(b))).json()) as any).seeds).toEqual([]);
  });
});

describe("runs", () => {
  async function seedFor(key: string, phrases = ["crm"]) {
    return ((await (await post("/v1/discovery/seeds", auth(key), { phrases })).json()) as any).seeds.map((s: any) => s.id) as number[];
  }

  it("queues a run, returns an estimate, and the worker completes it end to end", async () => {
    const key = await makeCaller("alpha-app");
    const seedIds = await seedFor(key);
    const res = await post("/v1/discovery/runs", auth(key), { seed_ids: seedIds, techniques: ["direct", "questions"] });
    expect(res.status).toBe(202);
    const created: any = await res.json();
    expect(created.run.status).toBe("queued");
    expect(created.estimated_requests).toBe(12); // (1 direct + 5 core question words) x 2 default sources (google, youtube)
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(false); // queue drained
    const done: any = await (await get(`/v1/discovery/runs/${created.run.id}`, auth(key))).json();
    expect(done.run.status).toBe("completed");
    const cands: any = await (await get("/v1/discovery/candidates", auth(key))).json();
    expect(cands.candidates.length).toBeGreaterThan(5);
    expect(cands.label).toBe("estimated");
    expect(cands.note).toContain("not search volume");
  });

  it("estimates requests as seeds x queries x sources and warns when a source is unavailable", async () => {
    const key = await makeCaller("alpha-app");
    const seedIds = await seedFor(key, ["crm", "seo audit"]);
    const res: any = await (await post("/v1/discovery/runs", auth(key), { seed_ids: seedIds, sources: ["google_suggest", "bing_suggest"], techniques: ["direct", "questions"] })).json();
    expect(res.estimated_requests).toBe(2 * 6 * 2);
    expect(res.warnings.join(" ")).toContain("bing_suggest is currently unavailable");
    expect(res.warnings.join(" ")).toContain("Microsoft");
  });

  it("warns when the estimate exceeds the remaining daily cap", async () => {
    const key = await makeCaller("alpha-app");
    await app.request("/admin/callers/alpha-app/discovery-cap", { method: "PUT", headers: admin, body: JSON.stringify({ daily_request_cap: 5 }) });
    const seedIds = await seedFor(key);
    const res: any = await (await post("/v1/discovery/runs", auth(key), { seed_ids: seedIds, techniques: ["alpha"] })).json();
    expect(res.daily_cap).toBe(5);
    expect(res.warnings.join(" ")).toContain("exceeds today's remaining cap");
  });

  it("rejects unknown sources, unknown or foreign seeds, bad bodies, and a run with nothing to do", async () => {
    const a = await makeCaller("app-a");
    const b = await makeCaller("app-b");
    const ids = await seedFor(a);
    expect((await post("/v1/discovery/runs", auth(a), { seed_ids: ids, sources: ["duckduckgo"] })).status).toBe(400);
    expect((await post("/v1/discovery/runs", auth(a), { seed_ids: [999999] })).status).toBe(400);
    expect((await post("/v1/discovery/runs", auth(b), { seed_ids: ids })).status).toBe(400); // another app's seed
    expect((await post("/v1/discovery/runs", auth(a), { sources: ["google_suggest"] })).status).toBe(400); // no seeds, no site questions
    expect((await post("/v1/discovery/runs", auth(a), { seed_ids: ids, techniques: ["nonsense"] })).status).toBe(400);
  });

  it("reports a failed run loudly when every source is blocked, instead of completing with nothing", async () => {
    handler = (url) => (url.endsWith("/robots.txt") ? { status: 404, body: "" } : { status: 429, body: "" });
    const key = await makeCaller("alpha-app");
    const created: any = await (await post("/v1/discovery/runs", auth(key), { seed_ids: await seedFor(key), techniques: ["direct"] })).json();
    await worker.runOnce();
    const done: any = await (await get(`/v1/discovery/runs/${created.run.id}`, auth(key))).json();
    expect(done.run.status).toBe("failed");
    expect(done.run.error).toContain("no source could be used");
    const sources: any = await (await get("/v1/discovery/sources", auth(key))).json();
    const g = sources.sources.find((s: any) => s.id === "google_suggest");
    expect(g.available).toBe(false);
    expect(g.reason).toContain("breaker open");
  });

  it("cancels a queued run so the worker never runs it", async () => {
    const key = await makeCaller("alpha-app");
    const created: any = await (await post("/v1/discovery/runs", auth(key), { seed_ids: await seedFor(key), techniques: ["direct"] })).json();
    expect((await post(`/v1/discovery/runs/${created.run.id}/cancel`, auth(key), {})).status).toBe(200);
    expect(await worker.runOnce()).toBe(false);
    expect((await post(`/v1/discovery/runs/${created.run.id}/cancel`, auth(key), {})).status).toBe(409);
  });

  it("does not let one app read or cancel another app's run", async () => {
    const a = await makeCaller("app-a");
    const b = await makeCaller("app-b");
    const created: any = await (await post("/v1/discovery/runs", auth(a), { seed_ids: await seedFor(a), techniques: ["direct"] })).json();
    expect((await get(`/v1/discovery/runs/${created.run.id}`, auth(b))).status).toBe(404);
    expect((await post(`/v1/discovery/runs/${created.run.id}/cancel`, auth(b), {})).status).toBe(409);
    expect(((await (await get("/v1/discovery/runs", auth(b))).json()) as any).runs).toEqual([]);
  });
});

describe("candidates", () => {
  it("filters by question, minimum sources and seed, and paginates", async () => {
    const key = await makeCaller("alpha-app");
    const seedIds = ((await (await post("/v1/discovery/seeds", auth(key), { phrases: ["crm"] })).json()) as any).seeds.map((s: any) => s.id);
    handler = (url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      const q = queryOf(url);
      return { body: q === "weather" ? suggestions("weather") : JSON.stringify([q, ["how to choose crm software", "crm software", "crm tools"]]) };
    };
    await post("/v1/discovery/runs", auth(key), { seed_ids: seedIds, sources: ["google_suggest", "youtube_suggest"], techniques: ["direct"] });
    await worker.runOnce();
    const q: any = await (await get("/v1/discovery/candidates?is_question=true", auth(key))).json();
    expect(q.candidates.map((c: any) => c.phrase)).toEqual(["how to choose crm software"]);
    const multi: any = await (await get("/v1/discovery/candidates?min_sources=2", auth(key))).json();
    expect(multi.candidates).toHaveLength(3);
    const page: any = await (await get("/v1/discovery/candidates?limit=2&offset=2", auth(key))).json();
    expect(page.candidates).toHaveLength(1);
    expect((await get("/v1/discovery/candidates?limit=99999", auth(key))).status).toBe(400);
    expect((await get(`/v1/discovery/candidates?seed_id=${seedIds[0]}`, auth(key))).status).toBe(200);
  });

  it("shows another app nothing it did not discover itself, though they share the underlying cache", async () => {
    const a = await makeCaller("app-a");
    const b = await makeCaller("app-b");
    const ida = ((await (await post("/v1/discovery/seeds", auth(a), { phrases: ["crm"] })).json()) as any).seeds.map((s: any) => s.id);
    await post("/v1/discovery/runs", auth(a), { seed_ids: ida, techniques: ["direct"] });
    await worker.runOnce();
    expect(((await (await get("/v1/discovery/candidates", auth(b))).json()) as any).candidates).toEqual([]);
    const idb = ((await (await post("/v1/discovery/seeds", auth(b), { phrases: ["crm"] })).json()) as any).seeds.map((s: any) => s.id);
    const before = fetchLog.length;
    await post("/v1/discovery/runs", auth(b), { seed_ids: idb, techniques: ["direct"] });
    await worker.runOnce();
    expect(fetchLog.filter((u) => !u.endsWith("/robots.txt") && queryOf(u) === "crm").length).toBe(2); // one per source, from app-a's run only
    expect(fetchLog.length - before).toBeLessThan(6); // app-b's run reused the shared cache
    expect(((await (await get("/v1/discovery/candidates", auth(b))).json()) as any).candidates.length).toBeGreaterThan(5);
  });
});

describe("source health and operator controls", () => {
  it("lists each source with its licence class, availability and recent outcomes", async () => {
    const key = await makeCaller("alpha-app");
    const body: any = await (await get("/v1/discovery/sources", auth(key))).json();
    const ids = body.sources.map((s: any) => s.id).sort();
    expect(ids).toEqual(["bing_suggest", "google_suggest", "youtube_suggest"]);
    const g = body.sources.find((s: any) => s.id === "google_suggest");
    expect(g).toMatchObject({ licence_class: "internal-only", available: true, tier: "A" });
    expect(body.sources.find((s: any) => s.id === "bing_suggest")).toMatchObject({ available: false, enabled_by_default: false });
    expect(ids).not.toContain("duckduckgo");
  });

  it("lets the operator switch a source off and on, and a run honours it", async () => {
    const key = await makeCaller("alpha-app");
    const off = await app.request("/admin/discovery/sources/google_suggest", { method: "PUT", headers: admin, body: JSON.stringify({ enabled: false, reason: "maintenance" }) });
    expect(off.status).toBe(200);
    const sources: any = await (await get("/v1/discovery/sources", auth(key))).json();
    expect(sources.sources.find((s: any) => s.id === "google_suggest")).toMatchObject({ available: false, reason: "maintenance" });
    const created: any = await (await post("/v1/discovery/runs", auth(key), { seed_ids: ((await (await post("/v1/discovery/seeds", auth(key), { phrases: ["crm"] })).json()) as any).seeds.map((s: any) => s.id), sources: ["google_suggest"], techniques: ["direct"] })).json();
    await worker.runOnce();
    expect(((await (await get(`/v1/discovery/runs/${created.run.id}`, auth(key))).json()) as any).run.status).toBe("failed");
    expect(fetchLog.some((u) => u.includes("suggestqueries.google.com/complete"))).toBe(false);
    await app.request("/admin/discovery/sources/google_suggest", { method: "PUT", headers: admin, body: JSON.stringify({ enabled: true }) });
    expect(((await (await get("/v1/discovery/sources", auth(key))).json()) as any).sources.find((s: any) => s.id === "google_suggest").available).toBe(true);
  });

  it("rejects an unknown source and a bad cap", async () => {
    await makeCaller("alpha-app");
    expect((await app.request("/admin/discovery/sources/nope", { method: "PUT", headers: admin, body: JSON.stringify({ enabled: true }) })).status).toBe(404);
    expect((await app.request("/admin/callers/alpha-app/discovery-cap", { method: "PUT", headers: admin, body: JSON.stringify({ daily_request_cap: -1 }) })).status).toBe(400);
    expect((await app.request("/admin/callers/ghost/discovery-cap", { method: "PUT", headers: admin, body: JSON.stringify({ daily_request_cap: 10 }) })).status).toBe(404);
  });
});

describe("deleting site data removes questions mined from it", () => {
  it("deletes private candidates when their property is deleted, and keeps shared ones", async () => {
    const key = await makeCaller("alpha-app");
    await db.query("INSERT INTO properties (caller, site_url, use_gsc) VALUES ('alpha-app','https://k.example/',true)");
    const prop = (await db.query<any>("SELECT id FROM properties"))[0].id;
    await db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, period_start, period_end) VALUES ($1,'gsc','how do i compare crm tools',10,0,'2026-07-01','2026-09-28')", [prop]);
    const ids = ((await (await post("/v1/discovery/seeds", auth(key), { phrases: ["crm"] })).json()) as any).seeds.map((s: any) => s.id);
    await post("/v1/discovery/runs", auth(key), { seed_ids: ids, techniques: ["direct"], include_site_questions: true });
    await worker.runOnce();
    const before: any = await (await get("/v1/discovery/candidates?is_question=true", auth(key))).json();
    expect(before.candidates.some((c: any) => c.visibility === "private")).toBe(true);
    expect((await app.request(`/v1/properties/${prop}`, { method: "DELETE", headers: auth(key) })).status).toBe(200);
    const after: any = await (await get("/v1/discovery/candidates", auth(key))).json();
    expect(after.candidates.some((c: any) => c.visibility === "private")).toBe(false);
    expect(after.candidates.some((c: any) => c.visibility === "shared")).toBe(true);
  });
});
