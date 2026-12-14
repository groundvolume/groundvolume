// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "./db";
import { ProviderAuthError, ProviderError } from "./providers/types";
import { registerAiRoutes } from "./aiRoutes";
import { registerDashboard } from "./dashboard";
import { registerAccountRoutes, type AccountDeps } from "./accountRoutes";
import { registerDiscoveryRoutes, type DiscoveryDeps } from "./discovery/routes";
import { InvalidSiteUrlError, type PropertyService, SourceNotConfiguredError } from "./properties";
import { BudgetExceededError, KeywordService, UnknownCallerError } from "./service";
import { EditorService } from "./editor";
import { ApiKeyService, SCOPED_KEY_PREFIX } from "./apiKeys";
import { DATA_API_PATH, registerDataApi } from "./dataApi";
import { registerDocs } from "./dataApiSpec";
import { ReportService } from "./report";
import { SeedService } from "./seeds";

export interface AppDeps {
  db: Db;
  service: KeywordService;
  properties: PropertyService;
  /** Keyword discovery. Optional: without it the /v1/discovery routes are not served. */
  discovery?: DiscoveryDeps;
  /** Dashboard sign-in and connections. Optional: without it the /app/api routes are not served. */
  accountsApi?: AccountDeps;
  /** What is configured for Search Console and Bing (for the dashboard's setup hints). */
  searchSources?: { gscClientEmail: string | null; bing: boolean };
  /** AI visibility. Optional. */
  ai?: import("./ai/observatory").AiObservatory;
  /** Project profiles and opportunities. Optional. */
  profiles?: import("./profile/service").ProfileService;
  adminKey: string;
  /** Whether a paid volume provider is configured. Reported by /health so it is obvious nothing can be bought. */
  paidLookups?: boolean;
  /** Optional: lets /admin/provider report the prepaid balance. */
  balance?: () => Promise<{ balanceUsd: number | null }>;
  /** Names of secrets that were damaged in the environment and had to be cleaned. */
  damagedSecrets?: string[];
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

const metricsBody = z.object({
  keywords: z.array(z.string()).min(1).max(5000),
  location_code: z.number().int().positive().default(2840), // United States
  language_code: z.string().min(2).max(10).default("en"),
  /** auto (buy misses) | skip_if_site_demand (do not buy what your own sites already rank/impress for) | free_only (never buy). */
  mode: z.enum(["auto", "skip_if_site_demand", "free_only"]).default("auto"),
  min_site_impressions: z.number().int().positive().default(1),
});

const propertyBody = z.object({
  site_url: z.string().min(4).max(300),
  gsc: z.boolean().default(false),
  bing: z.boolean().default(false),
});

const callerBody = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/, "lowercase letters, digits, dashes"),
  daily_cap_usd: z.number().positive().max(10_000).default(2),
  monthly_cap_usd: z.number().positive().max(100_000).default(30),
});

export function createApp(deps: AppDeps) {
  const { db, service, properties } = deps;
  const app = new Hono<{ Variables: { caller: string } }>();

  // ── public ────────────────────────────────────────────────────────────────
  app.get("/health", async (c) => {
    const rows = await db.query<{ provider: string; status: string; message: string | null; updated_at: string }>(
      "SELECT provider, status, message, updated_at FROM provider_health",
    );
    const bad = rows.filter((r) => r.status !== "ok");
    return c.json({
      status: bad.length === 0 ? "ok" : "degraded",
      providers: rows,
      paid_lookups: deps.paidLookups ?? false,
      damaged_secrets: deps.damagedSecrets ?? [],
      site_sources: properties.availableSources(),
    });
  });

  // ── caller auth ───────────────────────────────────────────────────────────
  app.use("/v1/*", async (c, next) => {
    const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return c.json({ error: "missing_api_key" }, 401);
    // Read-only scoped keys reach the data API and nothing else; the data API checks the key itself.
    if (token.startsWith(SCOPED_KEY_PREFIX)) {
      if (c.req.method === "GET" && DATA_API_PATH.test(c.req.path)) return next();
      return c.json({ error: "forbidden", message: "scoped keys can only read the data API (/v1/sites, /v1/projects, /v1/keywords)" }, 403);
    }
    const rows = await db.query<{ id: string }>("SELECT id FROM callers WHERE key_hash = $1", [sha256(token)]);
    if (!rows[0]) return c.json({ error: "invalid_api_key" }, 401);
    c.set("caller", rows[0].id);
    await next();
  });

  app.post("/v1/keywords/metrics", async (c) => {
    const parsed = metricsBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    try {
      const out = await service.keywordMetrics(c.get("caller"), parsed.data.keywords, {
        locationCode: parsed.data.location_code,
        languageCode: parsed.data.language_code,
        mode: parsed.data.mode,
        minSiteImpressions: parsed.data.min_site_impressions,
      });
      return c.json(out);
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        return c.json({ error: "budget_exceeded", period: e.period, cap_usd: e.capUsd, spent_usd: e.spentUsd, message: e.message }, 402);
      }
      if (e instanceof ProviderAuthError) return c.json({ error: "provider_auth_failed", message: e.message }, 502);
      if (e instanceof ProviderError) return c.json({ error: "provider_error", message: e.message }, 502);
      if (e instanceof UnknownCallerError) return c.json({ error: "invalid_api_key" }, 401);
      throw e;
    }
  });

  // ── your own sites (Search Console, Bing own-site) ─────────────────────────
  app.post("/v1/properties", async (c) => {
    const parsed = propertyBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    if (!parsed.data.gsc && !parsed.data.bing) return c.json({ error: "bad_request", message: "enable at least one of gsc, bing" }, 400);
    try {
      const p = await properties.register(c.get("caller"), parsed.data.site_url, { gsc: parsed.data.gsc, bing: parsed.data.bing });
      return c.json(p, 201);
    } catch (e) {
      if (e instanceof InvalidSiteUrlError) return c.json({ error: "invalid_site_url", message: e.message }, 400);
      if (e instanceof SourceNotConfiguredError) return c.json({ error: "source_not_configured", source: e.source, message: e.message }, 409);
      throw e;
    }
  });

  app.get("/v1/properties", async (c) => c.json({ properties: await properties.list(c.get("caller")) }));

  app.post("/v1/properties/:id/sync", async (c) => {
    const body = z.object({ days: z.number().int().min(1).max(480).default(90) }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    const results = await properties.sync(c.get("caller"), Number(c.req.param("id")), body.data.days);
    if (!results) return c.json({ error: "not_found" }, 404);
    // 200 even when a source failed: each result carries its own status, and health reflects it.
    return c.json({ results });
  });

  app.delete("/v1/properties/:id", async (c) => {
    const ok = await properties.remove(c.get("caller"), Number(c.req.param("id")));
    // Questions mined from the property's data are private candidates; they must not outlive it.
    if (ok && deps.discovery) await deps.discovery.store.pruneOrphanPrivateCandidates(c.get("caller"));
    return ok ? c.json({ deleted: true }) : c.json({ error: "not_found" }, 404);
  });

  /** A caller sees only its own spend. */
  app.get("/v1/ledger", async (c) => {
    const days = Math.min(Math.max(Number(c.req.query("days") ?? 30) || 30, 1), 366);
    return c.json(await spendReport(db, c.get("caller"), days));
  });

  // ── admin ─────────────────────────────────────────────────────────────────
  app.use("/admin/*", async (c, next) => {
    const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!deps.adminKey || !token || !safeEqual(token, deps.adminKey)) return c.json({ error: "forbidden" }, 403);
    await next();
  });

  /** Creates a caller and returns its API key ONCE. Only the hash is stored. */
  app.post("/admin/callers", async (c) => {
    const parsed = callerBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    const { id, daily_cap_usd, monthly_cap_usd } = parsed.data;
    const existing = await db.query("SELECT 1 FROM callers WHERE id = $1", [id]);
    if (existing.length > 0) return c.json({ error: "caller_exists" }, 409);
    const key = `gv_${randomBytes(24).toString("hex")}`;
    await db.query("INSERT INTO callers (id, key_hash, daily_cap_usd, monthly_cap_usd) VALUES ($1,$2,$3,$4)", [id, sha256(key), daily_cap_usd, monthly_cap_usd]);
    return c.json({ id, api_key: key, daily_cap_usd, monthly_cap_usd, note: "Store this key now. It cannot be shown again." }, 201);
  });

  app.get("/admin/callers", async (c) => {
    const rows = await db.query("SELECT id, daily_cap_usd, monthly_cap_usd, created_at FROM callers ORDER BY id");
    return c.json({ callers: rows });
  });

  app.put("/admin/callers/:id/budget", async (c) => {
    const body = z.object({ daily_cap_usd: z.number().positive().max(10_000), monthly_cap_usd: z.number().positive().max(100_000) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    const rows = await db.query("UPDATE callers SET daily_cap_usd = $2, monthly_cap_usd = $3 WHERE id = $1 RETURNING id", [c.req.param("id"), body.data.daily_cap_usd, body.data.monthly_cap_usd]);
    if (rows.length === 0) return c.json({ error: "not_found" }, 404);
    return c.json({ id: c.req.param("id"), ...body.data });
  });

  app.get("/admin/ledger", async (c) => {
    const days = Math.min(Math.max(Number(c.req.query("days") ?? 30) || 30, 1), 366);
    return c.json(await spendReport(db, null, days));
  });

  app.get("/admin/provider", async (c) => {
    if (!deps.balance) return c.json({ error: "not_configured" }, 501);
    try {
      return c.json(await deps.balance());
    } catch (e) {
      if (e instanceof ProviderAuthError) return c.json({ error: "provider_auth_failed", message: e.message }, 502);
      return c.json({ error: "provider_error", message: e instanceof Error ? e.message : String(e) }, 502);
    }
  });

  /**
   * Operator-only: load volumes that were measured or bought elsewhere into the cache, so they never cost again.
   * Stored as internal-only and tagged `import:<label>`; served to every app on this instance.
   */
  app.post("/admin/keywords/import", async (c) => {
    const body = z
      .object({
        label: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,60}$/i, "letters, digits, dot, dash or underscore"),
        /**
         * Imported volumes are stored and served as `measured`. You must state that they really were measured by a
         * provider (not estimated, guessed or generated by a model), because the label is the whole point of the project.
         */
        attest_measured: z.literal(true, { message: "set attest_measured to true to confirm these volumes were measured by a data provider, not estimated or model-generated" }),
        location_code: z.number().int().positive().default(2840),
        language_code: z.string().min(2).max(10).default("en"),
        ttl_days: z.number().int().min(1).max(1825).default(365),
        include_no_data: z.boolean().default(false),
        rows: z
          .array(
            z.object({
              keyword: z.string().min(1).max(200),
              search_volume: z.number().int().min(0).nullable(),
              cpc: z.number().min(0).nullable().optional(),
              competition_index: z.number().min(0).max(100).nullable().optional(),
              keyword_difficulty: z.number().int().min(0).max(100).nullable().optional(),
              location_code: z.number().int().positive().optional(),
              language_code: z.string().min(2).max(10).optional(),
              measured_at: z.string().optional(),
            }),
          )
          .min(1)
          .max(10_000),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    const b = body.data;
    const result = await service.importVolumes(
      b.rows.map((r) => ({
        keyword: r.keyword,
        searchVolume: r.search_volume,
        cpc: r.cpc ?? null,
        competitionIndex: r.competition_index ?? null,
        keywordDifficulty: r.keyword_difficulty ?? null,
        ...(r.location_code ? { locationCode: r.location_code } : {}),
        ...(r.language_code ? { languageCode: r.language_code } : {}),
        ...(r.measured_at ? { measuredAt: r.measured_at } : {}),
      })),
      { label: b.label, locationCode: b.location_code, languageCode: b.language_code, ttlDays: b.ttl_days, includeNoData: b.include_no_data },
    );
    return c.json(result);
  });

  // Data API for other tools: stable read-only resources, reports and suggestions. Never changes a site, never spends money.
  const apiKeys = new ApiKeyService(db);
  const reports = new ReportService(db, properties, deps.profiles, deps.ai);
  const seedService = deps.discovery ? new SeedService(db, deps.discovery.store, service) : undefined;
  registerDataApi(app, { service, properties, apiKeys, report: reports, ...(seedService ? { seeds: seedService } : {}), ...(deps.profiles ? { profiles: deps.profiles } : {}), ...(deps.ai ? { ai: deps.ai } : {}) });

  registerDocs(app, deps.accountsApi?.publicUrl ?? null);

  // Editor panel for the WordPress plugin: a weak token (one keyword in, insights out), not an API key, so it lives outside /v1.
  const editor = new EditorService(db);
  app.get("/editor/insights", async (c) => {
    const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const who = token ? await editor.verify(token) : null;
    if (!who) return c.json({ error: "invalid_token" }, 401);
    const keyword = (c.req.query("keyword") ?? "").trim();
    if (!keyword || keyword.length > 100) return c.json({ error: "bad_request", message: "keyword is required (100 characters at most)" }, 400);
    c.header("Cache-Control", "private, max-age=300");
    return c.json(await editor.insights(who.caller, keyword, who.propertyId));
  });

  // Registered last so the caller-auth and admin-auth middleware above apply to these routes.
  if (deps.discovery) registerDiscoveryRoutes(app, deps.discovery);
  const toolDeps = { service, properties, db, ...(deps.discovery ? { discovery: { store: deps.discovery.store } } : {}), ...(deps.accountsApi ? { connections: deps.accountsApi.connections } : {}), ...(deps.profiles ? { projects: deps.profiles } : {}), ...(deps.ai ? { ai: deps.ai } : {}) };
  if (deps.accountsApi) {
    registerAccountRoutes(app, { ...deps.accountsApi, editor, apiKeys, ...(seedService ? { seeds: seedService } : {}), tools: toolDeps, properties, ...(deps.ai ? { ai: deps.ai } : {}), ...(deps.profiles ? { profiles: deps.profiles } : {}), ...(deps.searchSources ? { searchSources: deps.searchSources } : {}) });
    registerDashboard(app);
  }
  // Universal AI connector: MCP, OpenAPI and function definitions, all generated from one tool list (src/tools.ts).
  registerAiRoutes(app, { db, tools: toolDeps });

  return app;
}

/** Spend by endpoint and day plus cache effectiveness. caller = null means all callers. */
export async function spendReport(db: Db, caller: string | null, days: number) {
  const since = `now() - ($2::int * interval '1 day')`;
  const filter = caller ? "caller = $1" : "$1::text IS NULL";
  const params = [caller, days];
  const totals = await db.query<any>(
    `SELECT COALESCE(SUM(cost_usd),0) AS cost_usd,
            COALESCE(SUM(units) FILTER (WHERE cache_hit),0) AS cache_hit_units,
            COALESCE(SUM(units) FILTER (WHERE NOT cache_hit AND outcome = 'ok'),0) AS fetched_units,
            COALESCE(SUM(units) FILTER (WHERE outcome = 'site_demand'),0) AS avoided_units,
            COUNT(*) FILTER (WHERE outcome IN ('error','auth_error')) AS failures
     FROM ledger WHERE ${filter} AND ts >= ${since}`,
    params,
  );
  const byEndpoint = await db.query<any>(
    `SELECT provider, endpoint, COALESCE(SUM(cost_usd),0) AS cost_usd, COALESCE(SUM(units),0) AS units, COUNT(*) AS rows
     FROM ledger WHERE ${filter} AND ts >= ${since} GROUP BY provider, endpoint ORDER BY cost_usd DESC`,
    params,
  );
  const byDay = await db.query<any>(
    `SELECT to_char(date_trunc('day', ts), 'YYYY-MM-DD') AS day, COALESCE(SUM(cost_usd),0) AS cost_usd
     FROM ledger WHERE ${filter} AND ts >= ${since} GROUP BY 1 ORDER BY 1`,
    params,
  );
  const byCaller = caller
    ? []
    : await db.query<any>(
        `SELECT caller, COALESCE(SUM(cost_usd),0) AS cost_usd FROM ledger WHERE ts >= now() - ($1::int * interval '1 day') GROUP BY caller ORDER BY cost_usd DESC`,
        [days],
      );
  const t = totals[0] ?? {};
  const cacheUnits = Number(t.cache_hit_units ?? 0);
  const fetchedUnits = Number(t.fetched_units ?? 0);
  return {
    days,
    caller,
    total_cost_usd: Number(t.cost_usd ?? 0),
    cache_hit_rate: cacheUnits + fetchedUnits === 0 ? null : cacheUnits / (cacheUnits + fetchedUnits),
    /** Keywords not bought because your own site data already proved demand. */
    avoided_lookups: Number(t.avoided_units ?? 0),
    failures: Number(t.failures ?? 0),
    by_endpoint: byEndpoint.map((r) => ({ provider: r.provider, endpoint: r.endpoint, cost_usd: Number(r.cost_usd), units: Number(r.units), rows: Number(r.rows) })),
    by_day: byDay.map((r) => ({ day: r.day, cost_usd: Number(r.cost_usd) })),
    by_caller: byCaller.map((r) => ({ caller: r.caller, cost_usd: Number(r.cost_usd) })),
  };
}
