// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync } from "node:fs";
import { serve } from "@hono/node-server";
import { AccountService } from "./accounts";
import { createApp } from "./app";
import { ConnectionService } from "./connections";
import { WordPressConnector } from "./connectors/wordpress";
import { createSafeGet, createSafePost } from "./net";
import { WebhookService, siteSyncedData } from "./webhooks";
import { AiObservatory } from "./ai/observatory";
import { openAiEngine, perplexityEngine, type AiEngine } from "./ai/engines";
import { ProfileService } from "./profile/service";
import { SyncService } from "./sync";
import { loadConfig } from "./config";
import { createPgliteDb, createPostgresDb, migrate, type Db } from "./db";
import { DEFAULT_POLITENESS, Politeness } from "./discovery/politeness";
import { DEFAULT_RUNNER, DiscoveryRunner } from "./discovery/runner";
import { DiscoveryStore } from "./discovery/store";
import { DiscoveryWorker } from "./discovery/worker";
import { PropertyService } from "./properties";
import { DataForSeoProvider } from "./providers/dataforseo";
import { KeywordService } from "./service";
import { Vault, parseEncryptionKey } from "./vault";
import { BingOwnSiteSource } from "./sources/bing";
import { SearchConsoleSource } from "./sources/searchconsole";

async function main() {
  const cfg = loadConfig();
  if (cfg.damagedSecrets.length > 0) {
    console.warn(`[groundvolume] cleaned damaged secret(s): ${cfg.damagedSecrets.join(", ")}. Fix the stored value.`);
  }

  let db: Db;
  if (cfg.databaseUrl) {
    db = createPostgresDb(cfg.databaseUrl);
  } else {
    mkdirSync(".data", { recursive: true });
    db = await createPgliteDb(".data/pgdata");
  }
  await migrate(db);

  const properties = new PropertyService(db, {
    gsc: cfg.googleServiceAccount ? new SearchConsoleSource({ key: cfg.googleServiceAccount }) : undefined,
    bing_own: cfg.bingApiKey ? new BingOwnSiteSource({ apiKey: cfg.bingApiKey }) : undefined,
  });
  console.log(`[groundvolume] site sources configured: ${properties.availableSources().join(", ") || "none"}`);

  // Keyword discovery: the API is always served; the worker that makes outbound requests starts only with a contact.
  const discoveryStore = new DiscoveryStore(db);
  const politeness = new Politeness(
    discoveryStore,
    { ...DEFAULT_POLITENESS, spacingMs: cfg.discoverySpacingMs, userAgent: `Groundvolume/0.1 (+keyword discovery; contact: ${cfg.discoveryContact || "unset"})` },
    { fetchImpl: fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), rng: Math.random, now: () => Date.now() },
  );
  const runner = new DiscoveryRunner(discoveryStore, politeness, db, DEFAULT_RUNNER, (l) => console.log(l));
  const worker = new DiscoveryWorker(discoveryStore, runner, `worker-${process.pid}`, 2000, (l) => console.log(l));
  if (cfg.discoveryContact) {
    worker.start();
    console.log(`[groundvolume] discovery worker started (spacing ${cfg.discoverySpacingMs} ms per host)`);
  } else {
    console.warn("[groundvolume] discovery worker NOT started: set DISCOVERY_CONTACT so outbound requests identify who is making them. Runs stay queued until then.");
  }

  // Paid volume lookups exist only when explicitly enabled. With them off, nothing is ever bought: the service serves the
  // cache, imported volumes and your own site data, and discovery runs on free sources.
  const provider = cfg.dataforseoEnabled ? new DataForSeoProvider({ login: cfg.dataforseoLogin, password: cfg.dataforseoPassword }) : null;
  console.log(`[groundvolume] paid keyword-volume lookups: ${provider ? "ENABLED (DataForSEO)" : "disabled (no spend possible)"}`);
  const service = new KeywordService(db, provider, { cacheTtlDays: cfg.cacheTtlDays, signals: properties.signals });
  const safeGet = createSafeGet({ allowPrivate: cfg.allowPrivateSites });
  const profiles = new ProfileService(db, safeGet, discoveryStore, service);
  const aiEngines: AiEngine[] = [
    ...(cfg.perplexityApiKey ? [perplexityEngine({ apiKey: cfg.perplexityApiKey, ...(cfg.perplexityModel ? { model: cfg.perplexityModel } : {}) })] : []),
    ...(cfg.openaiApiKey ? [openAiEngine({ apiKey: cfg.openaiApiKey, ...(cfg.openaiModel ? { model: cfg.openaiModel } : {}) })] : []),
  ];
  const ai = new AiObservatory(db, aiEngines, profiles);
  console.log(`[groundvolume] AI visibility engines: ${aiEngines.map((e) => e.id).join(", ") || "none configured (set PERPLEXITY_API_KEY and/or OPENAI_API_KEY)"}`);
  const vault = cfg.encryptionKey ? new Vault(parseEncryptionKey(cfg.encryptionKey)) : null;
  console.log(`[groundvolume] dashboard sign-up: ${cfg.allowSignup ? "open" : "first account only"}; credential encryption: ${vault ? "on" : "OFF (set ENCRYPTION_KEY to store connection credentials)"}`);
  const connections = new ConnectionService(db, vault);
  const webhooks = new WebhookService(db, vault, createSafePost({ allowPrivate: cfg.allowPrivateSites, timeoutMs: 10_000, totalTimeoutMs: 15_000, maxBytes: 64 * 1024 }), { allowPrivate: cfg.allowPrivateSites }, () => new Date(), (l) => console.log(l));
  properties.onSynced = (caller, site, results) => void webhooks.emit(caller, "site.synced", site.id, siteSyncedData(site, results));
  setInterval(() => void webhooks.processDue().catch((e) => console.log(`[webhooks] delivery run failed: ${e instanceof Error ? e.message : String(e)}`)), 30_000).unref();
  const sync = new SyncService(connections, new WordPressConnector(db, safeGet), (l) => console.log(l), properties);
  if (vault) sync.start(cfg.syncIntervalHours * 3_600_000);
  if (properties.availableSources().length > 0) {
    sync.startSearch(cfg.searchSyncIntervalHours * 3_600_000);
    console.log(`[groundvolume] search data re-syncs automatically every ${cfg.searchSyncIntervalHours} h`);
  }
  const app = createApp({
    db,
    profiles,
    ai,
    searchSources: { gscClientEmail: cfg.googleServiceAccount?.client_email ?? null, bing: Boolean(cfg.bingApiKey) },
    accountsApi: { accounts: new AccountService(db, { allowSignup: cfg.allowSignup }), connections, sync, webhooks, publicUrl: cfg.publicUrl, allowPrivateSites: cfg.allowPrivateSites },
    service,
    properties,
    discovery: { store: discoveryStore, politeness },
    adminKey: cfg.adminKey,
    ...(provider ? { balance: () => provider.balance() } : {}),
    paidLookups: provider !== null,
    damagedSecrets: cfg.damagedSecrets,
  });

  serve({ fetch: app.fetch, port: cfg.port }, (info) => {
    console.log(`[groundvolume] listening on http://localhost:${info.port}`);
  });
}

main().catch((e) => {
  console.error("[groundvolume] fatal:", e instanceof Error ? e.message : e);
  process.exit(1);
});
