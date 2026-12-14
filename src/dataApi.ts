// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AiObservatory } from "./ai/observatory";
import { ApiKeyService, SCOPED_KEY_PREFIX, fullAccess, type Principal, type Scope } from "./apiKeys";
import type { ProfileService } from "./profile/service";
import type { SeedService } from "./seeds";
import type { PropertyService } from "./properties";
import { ReportService, reportMarkdown, toCsv } from "./report";
import type { KeywordService } from "./service";

/** Paths a scoped key may reach. Everything else under /v1 needs the full account key. */
export const DATA_API_PATH = /^\/v1\/(sites|projects|keywords|seeds)(\/|$)/;

export interface DataApiDeps {
  service: KeywordService;
  properties: PropertyService;
  apiKeys: ApiKeyService;
  report: ReportService;
  profiles?: ProfileService;
  ai?: AiObservatory;
  seeds?: SeedService;
  ratePerMinute?: number;
}

const cursorOf = (offset: number) => Buffer.from(JSON.stringify({ o: offset })).toString("base64url");
function offsetOf(cursor: string | undefined): number | null {
  if (!cursor) return 0;
  try {
    const o = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))?.o;
    return Number.isInteger(o) && o >= 0 && o <= 1_000_000 ? o : null;
  } catch {
    return null;
  }
}

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().max(200).optional(),
  format: z.enum(["json", "csv"]).default("json"),
});

const num = (name: string) => z.preprocess((v) => (v === "" || v === undefined ? undefined : v), z.coerce.number().optional()).describe(name);

export function registerDataApi(app: Hono<{ Variables: { caller: string } }>, deps: DataApiDeps) {
  const { properties, apiKeys, report, profiles, ai, service, seeds } = deps;
  const rate = deps.ratePerMinute ?? 60;
  const hits = new Map<string, number[]>();

  /** Resolves who is calling and checks scope and rate. Returns a Response to send when the call is not allowed. */
  async function principal(c: Context, scope: Scope): Promise<Principal | Response> {
    const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    let p: Principal | null;
    if (token.startsWith(SCOPED_KEY_PREFIX)) p = await apiKeys.verify(token);
    else {
      const caller = (c as unknown as { get(k: string): string | undefined }).get("caller");
      p = caller ? fullAccess(caller) : null;
    }
    if (!p) return c.json({ error: "invalid_api_key" }, 401);
    if (!p.scopes.has(scope)) return c.json({ error: "insufficient_scope", message: `this key does not have the ${scope} scope`, required: scope }, 403);
    const nowMs = Date.now();
    const recent = (hits.get(p.rateKey) ?? []).filter((t) => nowMs - t < 60_000);
    if (recent.length >= rate) {
      const retry = Math.max(1, Math.ceil((60_000 - (nowMs - recent[0]!)) / 1000));
      c.header("Retry-After", String(retry));
      return c.json({ error: "rate_limited", message: `at most ${rate} requests a minute per key`, retry_after_seconds: retry }, 429);
    }
    recent.push(nowMs);
    hits.set(p.rateKey, recent);
    return p;
  }

  /** JSON with an ETag, so a tool that polls can send If-None-Match and get a cheap 304. */
  function json(c: Context, body: unknown) {
    const text = JSON.stringify(body);
    const etag = `"${createHash("sha1").update(text).digest("hex").slice(0, 20)}"`;
    c.header("ETag", etag);
    c.header("Cache-Control", "private, no-cache");
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    return c.body(text, 200, { "Content-Type": "application/json; charset=UTF-8" });
  }
  const csv = (c: Context, rows: object[], columns: string[], name: string) =>
    c.body(toCsv(rows, columns), 200, { "Content-Type": "text/csv; charset=UTF-8", "Content-Disposition": `attachment; filename="${name}.csv"` });

  const siteId = (c: Context, p: Principal): number | Response => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "bad_request", message: "site id must be a number" }, 400);
    // a key limited to a project cannot read site data, and a key limited to one site can only read that site
    if (p.connectionId !== null || (p.propertyId !== null && p.propertyId !== id)) return c.json({ error: "forbidden", message: "this key is limited to a different site or project" }, 403);
    return id;
  };
  const projectId = (c: Context, p: Principal): number | Response => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "bad_request", message: "project id must be a number" }, 400);
    if (p.propertyId !== null || (p.connectionId !== null && p.connectionId !== id)) return c.json({ error: "forbidden", message: "this key is limited to a different site or project" }, 403);
    return id;
  };
  /** Project sections need an unlimited key AND the matching scope: gaps are keyword data, AI visibility is AI data. */
  const reportAccess = (p: Principal) => {
    const unlimited = p.propertyId === null && p.connectionId === null;
    return { includeProjects: unlimited, contentGaps: unlimited && p.scopes.has("keywords:read"), aiVisibility: unlimited && p.scopes.has("ai:read") };
  };
  const bad = (c: Context, issues: unknown) => c.json({ error: "bad_request", issues }, 400);
  const notFound = (c: Context) => c.json({ error: "not_found" }, 404);

  app.get("/v1/sites", async (c) => {
    const p = await principal(c, "sites:read");
    if (p instanceof Response) return p;
    if (p.connectionId !== null) return c.json({ error: "forbidden", message: "this key is limited to a project, not to sites" }, 403);
    const list = (await properties.list(p.caller)).filter((s) => p.propertyId === null || s.id === p.propertyId);
    return json(c, { sites: list.map((s) => ({ id: s.id, site: s.siteUrl, sources: [s.useGsc ? "gsc" : null, s.useBing ? "bing_own" : null].filter(Boolean), sync: s.sync })) });
  });

  app.get("/v1/sites/:id/queries", async (c) => {
    const p = await principal(c, "search:read");
    if (p instanceof Response) return p;
    const id = siteId(c, p);
    if (typeof id !== "number") return id;
    const q = listQuery.extend({ min_impressions: num("min_impressions"), position_min: num("position_min"), position_max: num("position_max"), q: z.string().max(100).optional(), sort: z.enum(["impressions", "clicks", "position"]).default("impressions"), order: z.enum(["asc", "desc"]).optional() }).safeParse(c.req.query());
    if (!q.success) return bad(c, q.error.issues);
    const offset = offsetOf(q.data.cursor);
    if (offset === null) return c.json({ error: "bad_request", message: "invalid cursor" }, 400);
    const r = await properties.queryRows(p.caller, id, {
      ...(q.data.min_impressions !== undefined ? { minImpressions: q.data.min_impressions } : {}),
      ...(q.data.position_min !== undefined ? { positionMin: q.data.position_min } : {}),
      ...(q.data.position_max !== undefined ? { positionMax: q.data.position_max } : {}),
      ...(q.data.q ? { q: q.data.q } : {}),
      sort: q.data.sort,
      descending: (q.data.order ?? (q.data.sort === "position" ? "asc" : "desc")) === "desc",
      limit: q.data.limit,
      offset,
    });
    if (!r) return notFound(c);
    if (q.data.format === "csv") return csv(c, r.rows, ["query", "source", "impressions", "clicks", "ctr", "position", "page", "periodStart", "periodEnd"], "queries");
    return json(c, { label: "measured", note: "Impressions are demand evidence for this site, not search volume.", queries: r.rows, next_cursor: r.hasMore ? cursorOf(offset + r.rows.length) : null });
  });

  app.get("/v1/sites/:id/pages", async (c) => {
    const p = await principal(c, "search:read");
    if (p instanceof Response) return p;
    const id = siteId(c, p);
    if (typeof id !== "number") return id;
    const q = listQuery.extend({ min_impressions: num("min_impressions"), q: z.string().max(100).optional(), sort: z.enum(["impressions", "clicks", "queries"]).default("impressions") }).safeParse(c.req.query());
    if (!q.success) return bad(c, q.error.issues);
    const offset = offsetOf(q.data.cursor);
    if (offset === null) return c.json({ error: "bad_request", message: "invalid cursor" }, 400);
    const r = await properties.pageRows(p.caller, id, { ...(q.data.min_impressions !== undefined ? { minImpressions: q.data.min_impressions } : {}), ...(q.data.q ? { q: q.data.q } : {}), sort: q.data.sort, limit: q.data.limit, offset });
    if (!r) return notFound(c);
    if (q.data.format === "csv") return csv(c, r.rows.map((x) => ({ ...x, topQueries: x.topQueries.map((t) => t.query).join("; ") })), ["page", "impressions", "clicks", "ctr", "position", "queries", "topQueries"], "pages");
    return json(c, { label: "measured", pages: r.rows, next_cursor: r.hasMore ? cursorOf(offset + r.rows.length) : null });
  });

  app.get("/v1/sites/:id/quick-wins", async (c) => {
    const p = await principal(c, "search:read");
    if (p instanceof Response) return p;
    const id = siteId(c, p);
    if (typeof id !== "number") return id;
    const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), min_impressions: z.coerce.number().int().min(1).max(100000).default(10), format: z.enum(["json", "csv"]).default("json") }).safeParse(c.req.query());
    if (!q.success) return bad(c, q.error.issues);
    const rows = await properties.quickWins(p.caller, id, q.data.limit, q.data.min_impressions);
    if (!rows) return notFound(c);
    if (q.data.format === "csv") return csv(c, rows, ["query", "page", "impressions", "clicks", "position", "upside"], "quick-wins");
    return json(c, { label: "measured", note: "upside is a rough count of extra clicks if the query reached the top three (about a 10% click rate), a guide and not a forecast.", quick_wins: rows });
  });

  app.get("/v1/sites/:id/report", async (c) => {
    const p = await principal(c, "reports:read");
    if (p instanceof Response) return p;
    const id = siteId(c, p);
    if (typeof id !== "number") return id;
    const q = z.object({ format: z.enum(["json", "md"]).default("json") }).safeParse(c.req.query());
    if (!q.success) return bad(c, q.error.issues);
    const r = await report.build(p.caller, id, reportAccess(p));
    if (!r) return notFound(c);
    if (q.data.format === "md") return c.body(reportMarkdown(r), 200, { "Content-Type": "text/markdown; charset=UTF-8" });
    return json(c, r);
  });

  app.get("/v1/sites/:id/suggestions", async (c) => {
    const p = await principal(c, "reports:read");
    if (p instanceof Response) return p;
    const id = siteId(c, p);
    if (typeof id !== "number") return id;
    const q = z.object({ format: z.enum(["json", "csv"]).default("json"), min_priority: z.coerce.number().int().min(1).max(5).default(1) }).safeParse(c.req.query());
    if (!q.success) return bad(c, q.error.issues);
    const r = await report.build(p.caller, id, reportAccess(p));
    if (!r) return notFound(c);
    const list = report.suggestions(r).filter((s) => s.priority >= q.data.min_priority);
    if (q.data.format === "csv") return csv(c, list.map((s) => ({ id: s.id, type: s.type, priority: s.priority, page: s.target.page, query: s.target.query, suggestion: s.suggestion })), ["id", "type", "priority", "page", "query", "suggestion"], "suggestions");
    return json(c, { as_of: r.asOf, note: "Suggestions describe what to look at and why, with the numbers behind them. Groundvolume never changes a site.", suggestions: list, not_included: r.notes });
  });

  app.get("/v1/projects", async (c) => {
    const p = await principal(c, "sites:read");
    if (p instanceof Response) return p;
    if (p.propertyId !== null) return c.json({ error: "forbidden", message: "this key is limited to a site, not to projects" }, 403);
    const list = (await (profiles?.list(p.caller) ?? Promise.resolve([]))).filter((x) => p.connectionId === null || x.connectionId === p.connectionId);
    return json(c, { label: "estimated", note: "A draft profile is a guess; a confirmed one is what the owner says the project is.", projects: list.map((x) => ({ id: x.connectionId, name: x.name, site: x.siteUrl, summary: x.summary, topics: x.topics, competitors: x.competitors, status: x.status, pages_read: x.pagesRead })) });
  });

  app.get("/v1/projects/:id/opportunities", async (c) => {
    const p = await principal(c, "keywords:read");
    if (p instanceof Response) return p;
    const id = projectId(c, p);
    if (typeof id !== "number") return id;
    if (!profiles) return c.json({ error: "unavailable", message: "projects are not enabled on this server" }, 503);
    const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), min_relevance: z.coerce.number().min(0).max(1).default(0.3), intent: z.enum(["comparison", "buyer", "resource", "how-to", "definition", "career", "other"]).optional(), format: z.enum(["json", "csv"]).default("json") }).safeParse(c.req.query());
    if (!q.success) return bad(c, q.error.issues);
    const r = await profiles.opportunities(p.caller, id, { limit: q.data.limit, minRelevance: q.data.min_relevance, ...(q.data.intent ? { intent: q.data.intent } : {}) });
    if (!r) return notFound(c);
    if (q.data.format === "csv") return csv(c, r.items as unknown as Record<string, unknown>[], ["phrase", "intent", "gap", "volume", "difficulty", "volumeSource", "volumeAsOf", "siteImpressions", "siteClicks", "sitePosition", "sitePage", "score"], "opportunities");
    return json(c, { label: "estimated", note: "Phrases are estimated (what people type). Volumes, where present, are measured, with source and date.", project: r.profile.name, profile_status: r.profile.status, considered: r.considered, with_volume: r.withVolume, opportunities: r.items });
  });

  app.get("/v1/projects/:id/ai-visibility", async (c) => {
    const p = await principal(c, "ai:read");
    if (p instanceof Response) return p;
    const id = projectId(c, p);
    if (typeof id !== "number") return id;
    if (!ai) return c.json({ error: "unavailable", message: "AI visibility is not enabled on this server" }, 503);
    const q = z.object({ days: z.coerce.number().int().min(1).max(365).default(90) }).safeParse(c.req.query());
    if (!q.success) return bad(c, q.error.issues);
    const v = await ai.visibility(p.caller, id, { days: q.data.days });
    if (!v) return notFound(c);
    return json(c, { note: "Reads stored results; it never runs new AI queries or spends money. Small samples are anecdotes: check answered.", ...v });
  });

  // Discovery seeds belong to the account, not to one site or project, so a limited key cannot read them.
  app.get("/v1/seeds", async (c) => {
    const p = await principal(c, "keywords:read");
    if (p instanceof Response) return p;
    if (p.propertyId !== null || p.connectionId !== null) return c.json({ error: "forbidden", message: "this key is limited to one site or project, and discovery seeds belong to the whole account" }, 403);
    if (!seeds) return c.json({ error: "unavailable", message: "discovery is not enabled on this server" }, 503);
    return json(c, { seeds: await seeds.list(p.caller) });
  });

  app.get("/v1/seeds/:id/phrases", async (c) => {
    const p = await principal(c, "keywords:read");
    if (p instanceof Response) return p;
    if (p.propertyId !== null || p.connectionId !== null) return c.json({ error: "forbidden", message: "this key is limited to one site or project, and discovery seeds belong to the whole account" }, 403);
    if (!seeds) return c.json({ error: "unavailable", message: "discovery is not enabled on this server" }, 503);
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "bad_request", message: "seed id must be a number" }, 400);
    const q = listQuery
      .extend({ min_volume: num("min_volume"), include_unmeasured: z.enum(["true", "false"]).default("false"), q: z.string().max(100).optional(), min_overlap: z.preprocess((v) => (v === "" || v === undefined ? undefined : v), z.coerce.number().min(0).max(1).optional()), sort: z.enum(["volume", "sightings"]).default("volume") })
      .safeParse(c.req.query());
    if (!q.success) return bad(c, q.error.issues);
    const offset = offsetOf(q.data.cursor);
    if (offset === null) return c.json({ error: "bad_request", message: "invalid cursor" }, 400);
    const r = await seeds.phrases(p.caller, id, {
      ...(q.data.min_volume !== undefined ? { minVolume: q.data.min_volume } : {}),
      includeUnmeasured: q.data.include_unmeasured === "true",
      ...(q.data.q ? { q: q.data.q } : {}),
      ...(q.data.min_overlap !== undefined ? { minOverlap: q.data.min_overlap } : {}),
      sort: q.data.sort,
      limit: q.data.limit,
      offset,
    });
    if (!r) return notFound(c);
    if (q.data.format === "csv") return csv(c, r.rows, ["phrase", "volume", "difficulty", "overlap", "sightings", "sources", "isQuestion", "volumeSource", "volumeAsOf"], "seed-phrases");
    return json(c, {
      note: "Phrases are what people type near the seed (estimated). Volumes are measured monthly searches (Google Ads data, low values rounded), with source and date. A phrase without a volume has not been measured, or Google has no data for it.",
      seed: r.seed,
      phrases: r.rows.map((x) => ({ ...x, phraseLabel: "estimated", volumeLabel: x.volume === null ? null : "measured" })),
      next_cursor: r.hasMore ? cursorOf(offset + r.rows.length) : null,
    });
  });

  app.get("/v1/keywords", async (c) => {
    const p = await principal(c, "keywords:read");
    if (p instanceof Response) return p;
    // One unusable keyword must never refuse the whole batch: blanks are ignored, and an over-long or odd keyword comes back
    // with status "invalid" (never sent anywhere, never billed). Only an empty request, too many keywords, or an absurd length is a 400.
    const keywords = (c.req.queries("keyword") ?? []).map((k) => k.trim()).filter((k) => k.length > 0);
    if (keywords.length === 0 || keywords.length > 100 || keywords.some((k) => k.length > 1000)) return c.json({ error: "bad_request", message: "pass between 1 and 100 non-empty `keyword` parameters, each up to 1000 characters; a keyword the service cannot measure comes back with status invalid" }, 400);
    const q = z.object({ location_code: z.coerce.number().int().positive().default(2840), language_code: z.string().min(2).max(10).default("en") }).safeParse(c.req.query());
    if (!q.success) return bad(c, q.error.issues);
    // always free: this endpoint can read the cache and the caller's own site data, never buy a volume
    const out = await service.keywordMetrics(p.caller, keywords, { locationCode: q.data.location_code, languageCode: q.data.language_code, mode: "free_only", minSiteImpressions: 1 });
    if (p.propertyId === null && p.connectionId === null) return json(c, out);
    // A limited key may only see its own site's numbers: other sites' impressions are filtered out (all of them for a project-limited key).
    const own = p.propertyId === null ? null : (await properties.get(p.caller, p.propertyId))?.siteUrl ?? null;
    const results = out.results.map((m) => ({ ...m, siteSignals: own === null ? [] : m.siteSignals.filter((s) => s.siteUrl === own) }));
    return json(c, { ...out, results, summary: { ...out.summary, withSiteSignals: results.filter((m) => m.siteSignals.length > 0).length } });
  });
}
