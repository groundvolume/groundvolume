// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { Hono } from "hono";
import { z } from "zod";
import { buildQueries, PLAN_PRESETS, type Technique } from "../d0/expand";
import type { Politeness } from "./politeness";
import { DEFAULT_SOURCES, SOURCES } from "./sources";
import type { DiscoveryStore } from "./store";

export interface DiscoveryDeps {
  store: DiscoveryStore;
  politeness: Politeness;
}

const TECHNIQUES = ["direct", "alpha", "digits", "questions", "questions_extended", "questions_intl", "modifiers", "prepositions"] as const;
/** Upper bound on the default per-run request budget, so an unattended run cannot be enormous. */
const MAX_DEFAULT_RUN_REQUESTS = 20_000;
const MAX_SEEDS_PER_CALLER = 5000;

const seedsBody = z.object({
  phrases: z.array(z.string().min(1).max(200)).min(1).max(500),
  language: z.string().min(2).max(10).default("en"),
  country: z.string().min(2).max(10).default("us"),
});

const runBody = z
  .object({
    seed_ids: z.array(z.number().int().positive()).max(1000).optional(),
    sources: z.array(z.string()).min(1).max(10).default(DEFAULT_SOURCES),
    plan: z.enum(["pilot", "full"]).default("pilot"),
    techniques: z.array(z.enum(TECHNIQUES)).min(1).optional(),
    max_requests: z.number().int().min(1).max(100_000).optional(),
    max_candidates_per_seed: z.number().int().min(10).max(20_000).default(2000),
    include_site_questions: z.boolean().default(false),
    blocklist: z.array(z.string().min(1).max(100)).max(500).default([]),
  })
  .refine((b) => (b.seed_ids && b.seed_ids.length > 0) || b.include_site_questions, { message: "give seed_ids, or set include_site_questions" });

const candidatesQuery = z.object({
  is_question: z.enum(["true", "false"]).optional(),
  language: z.string().min(2).max(10).optional(),
  min_sources: z.coerce.number().int().min(1).max(10).optional(),
  seed_id: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

async function sourceHealth(d: DiscoveryDeps) {
  const out = [];
  for (const s of Object.values(SOURCES)) {
    const a = await d.politeness.availability(s);
    const stats = await d.store.recentSourceStats(s.id, 60);
    out.push({
      id: s.id,
      host: s.host,
      tier: s.tier,
      licence_class: s.licenceClass,
      available: a.available,
      reason: a.available ? null : a.reason,
      enabled_by_default: s.enabledByDefault,
      last_hour: stats,
    });
  }
  return out;
}

/** Registers /v1/discovery/* (caller auth already applied by the app) and /admin/discovery/* (admin auth applied by the app). */
export function registerDiscoveryRoutes(app: Hono<{ Variables: { caller: string } }>, d: DiscoveryDeps): void {
  const { store } = d;

  app.post("/v1/discovery/seeds", async (c) => {
    const parsed = seedsBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    const caller = c.get("caller");
    if ((await store.listSeeds(caller)).length + parsed.data.phrases.length > MAX_SEEDS_PER_CALLER) {
      return c.json({ error: "seed_limit", message: `at most ${MAX_SEEDS_PER_CALLER} seeds per app; delete old seeds first` }, 409);
    }
    const seeds = await store.addSeeds(caller, parsed.data.phrases, parsed.data.language, parsed.data.country);
    return c.json({ seeds }, 201);
  });

  app.get("/v1/discovery/seeds", async (c) => c.json({ seeds: await store.listSeeds(c.get("caller")) }));

  /** Removes the seed and every sighting it produced. */
  app.delete("/v1/discovery/seeds/:id", async (c) => {
    const ok = await store.deleteSeed(c.get("caller"), Number(c.req.param("id")));
    return ok ? c.json({ deleted: true }) : c.json({ error: "not_found" }, 404);
  });

  app.post("/v1/discovery/runs", async (c) => {
    const parsed = runBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    const b = parsed.data;
    const caller = c.get("caller");

    const unknown = b.sources.filter((s) => !SOURCES[s]);
    if (unknown.length > 0) return c.json({ error: "unknown_source", sources: unknown, available: Object.keys(SOURCES) }, 400);

    const seedIds = b.seed_ids ?? [];
    const seeds = await store.getSeeds(caller, seedIds);
    if (seeds.length !== new Set(seedIds).size) return c.json({ error: "unknown_seed", message: "some seed_ids do not exist or belong to another app" }, 400);

    const techniques = (b.techniques ?? PLAN_PRESETS[b.plan]) as Technique[];
    const perSource = seeds.reduce((n, s) => n + buildQueries(s.phrase, techniques, s.language).length, 0);
    const estimate = perSource * b.sources.length;
    const maxRequests = b.max_requests ?? Math.min(Math.max(estimate, 1), MAX_DEFAULT_RUN_REQUESTS);

    const unavailable: { source: string; reason: string }[] = [];
    for (const id of b.sources) {
      const a = await d.politeness.availability(SOURCES[id]!);
      if (!a.available) unavailable.push({ source: id, reason: a.reason });
    }
    const cap = (await store.dailyCap(caller)) ?? 0;
    const used = await store.fetchRequestsToday(caller);

    const run = await store.createRun(caller, {
      seedIds: seeds.map((s) => s.id),
      sources: b.sources,
      techniques,
      maxRequests,
      maxCandidatesPerSeed: b.max_candidates_per_seed,
      includeSiteQuestions: b.include_site_questions,
      blocklist: b.blocklist,
    });
    return c.json(
      {
        run,
        estimated_requests: estimate,
        daily_cap: cap,
        daily_requests_used: used,
        warnings: [
          ...unavailable.map((u) => `${u.source} is currently unavailable and will be skipped: ${u.reason}`),
          ...(estimate > cap - used ? [`estimated ${estimate} requests exceeds today's remaining cap (${Math.max(cap - used, 0)}); cached queries do not count, but the run may stop early`] : []),
        ],
      },
      202,
    );
  });

  app.get("/v1/discovery/runs", async (c) => c.json({ runs: await store.listRuns(c.get("caller")) }));

  app.get("/v1/discovery/runs/:id", async (c) => {
    const run = await store.getRun(c.get("caller"), Number(c.req.param("id")));
    return run ? c.json({ run }) : c.json({ error: "not_found" }, 404);
  });

  app.post("/v1/discovery/runs/:id/cancel", async (c) => {
    const ok = await store.cancelRun(c.get("caller"), Number(c.req.param("id")));
    return ok ? c.json({ cancelled: true }) : c.json({ error: "not_cancellable", message: "run not found, or already finished" }, 409);
  });

  app.get("/v1/discovery/candidates", async (c) => {
    const parsed = candidatesQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    const q = parsed.data;
    const candidates = await store.listCandidates(c.get("caller"), {
      limit: q.limit,
      offset: q.offset,
      ...(q.is_question !== undefined ? { isQuestion: q.is_question === "true" } : {}),
      ...(q.language ? { language: q.language } : {}),
      ...(q.min_sources ? { minSources: q.min_sources } : {}),
      ...(q.seed_id ? { seedId: q.seed_id } : {}),
    });
    return c.json({ candidates, label: "estimated", note: "Candidates are discovery hints, not search volume. Look volumes up with /v1/keywords/metrics." });
  });

  app.get("/v1/discovery/sources", async (c) => c.json({ sources: await sourceHealth(d) }));

  // ── admin (the app has already applied admin auth to /admin/*) ──────────────
  app.get("/admin/discovery/sources", async (c) => c.json({ sources: await sourceHealth(d) }));

  app.put("/admin/discovery/sources/:id", async (c) => {
    const id = c.req.param("id");
    if (!SOURCES[id]) return c.json({ error: "unknown_source" }, 404);
    const body = z.object({ enabled: z.boolean(), reason: z.string().max(300).optional() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    await store.setSourceState(id, body.data.enabled, body.data.enabled ? null : (body.data.reason ?? "disabled by operator"));
    return c.json({ id, enabled: body.data.enabled });
  });

  app.put("/admin/callers/:id/discovery-cap", async (c) => {
    const body = z.object({ daily_request_cap: z.number().int().min(0).max(1_000_000) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    const ok = await store.setDailyCap(c.req.param("id"), body.data.daily_request_cap);
    return ok ? c.json({ id: c.req.param("id"), daily_request_cap: body.data.daily_request_cap }) : c.json({ error: "not_found" }, 404);
  });
}
