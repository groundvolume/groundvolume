// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { isDamagedSecret, normaliseSecret } from "./secrets";
import { parseServiceAccount, type ServiceAccountKey } from "./sources/searchconsole";

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(8787),
  /** Postgres URL. When unset, an embedded Postgres persists to ./.data/pgdata (fine for one machine). */
  DATABASE_URL: z.string().optional(),
  /**
   * Paid keyword-volume lookups (DataForSEO). OFF by default, even when credentials are present, so nothing is ever
   * bought by accident. Set to true, 1, yes or on to enable. Everything else (discovery, site data, imports, cache) is free.
   */
  DATAFORSEO_ENABLED: z.string().optional(),
  DATAFORSEO_LOGIN: z.string().optional(),
  DATAFORSEO_PASSWORD: z.string().optional(),
  ADMIN_KEY: z.string({ message: "ADMIN_KEY is required: set it to at least 16 random characters" }).min(16, "ADMIN_KEY must be at least 16 characters"),
  /** Service-account JSON (raw or base64). Add its client_email as a user on each Search Console property. */
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  /** Bing Webmaster API key (Bing Webmaster Tools > Settings > API access). Own-site data only. */
  BING_WEBMASTER_API_KEY: z.string().optional(),
  /** AI answer engines for the AI visibility check. Each is optional; the check runs on whichever have a key. Billed by the vendor, per answer. */
  PERPLEXITY_API_KEY: z.string().optional(),
  PERPLEXITY_MODEL: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().optional(),
  CACHE_TTL_DAYS: z.coerce.number().int().positive().default(30),
  /**
   * Contact (an email, URL or project identifier) placed in the User-Agent of discovery requests to public endpoints.
   * The discovery worker does not start without it: requests must identify who is making them.
   */
  DISCOVERY_CONTACT: z.string().optional(),
  /** 32 random bytes as hex or base64. Encrypts connection credentials at rest. Credentials cannot be stored without it. */
  ENCRYPTION_KEY: z.string().optional(),
  /** The first account can always be created; further sign-ups need this on (1, true, yes, on). */
  ALLOW_SIGNUP: z.string().optional(),
  /** Public https address of this server (for example https://api.example.com). Needed for the WordPress approval flow. */
  PUBLIC_URL: z.string().url().optional(),
  /** Local development only: allow http:// and private-network site URLs in connectors. Never enable on a public server. */
  ALLOW_PRIVATE_SITES: z.string().optional(),
  /** How often connected sites are re-read, in hours. */
  SYNC_INTERVAL_HOURS: z.coerce.number().min(1).max(168).default(6),
  SEARCH_SYNC_INTERVAL_HOURS: z.coerce.number().min(6).max(168).default(24),
  DISCOVERY_SPACING_MS: z.coerce.number().int().min(500).default(1500),
});

export interface Config {
  port: number;
  databaseUrl: string | null;
  /** true only when paid lookups were explicitly enabled AND credentials are present. */
  dataforseoEnabled: boolean;
  dataforseoLogin: string;
  dataforseoPassword: string;
  adminKey: string;
  googleServiceAccount: ServiceAccountKey | null;
  bingApiKey: string;
  perplexityApiKey: string;
  perplexityModel: string;
  openaiApiKey: string;
  openaiModel: string;
  cacheTtlDays: number;
  discoveryContact: string;
  discoverySpacingMs: number;
  encryptionKey: string;
  allowSignup: boolean;
  publicUrl: string | null;
  allowPrivateSites: boolean;
  syncIntervalHours: number;
  searchSyncIntervalHours: number;
  /** Env var names whose stored value was damaged (whitespace, quotes, escaped newline) and cleaned. */
  damagedSecrets: string[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // A blank line such as `PUBLIC_URL=` (as in .env.example) means "not set", for every setting.
  const given = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ""));
  const parsed = schema.safeParse(given);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${msg}`);
  }
  const e = parsed.data;
  const dataforseoEnabled = ["1", "true", "yes", "on"].includes((e.DATAFORSEO_ENABLED ?? "").trim().toLowerCase());
  if (dataforseoEnabled && (!normaliseSecret(e.DATAFORSEO_LOGIN) || !normaliseSecret(e.DATAFORSEO_PASSWORD))) {
    throw new Error("Invalid configuration: DATAFORSEO_ENABLED is on but DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD are not set");
  }
  const damaged = (["DATAFORSEO_LOGIN", "DATAFORSEO_PASSWORD", "ADMIN_KEY", "BING_WEBMASTER_API_KEY", "PERPLEXITY_API_KEY", "OPENAI_API_KEY"] as const).filter((k) => isDamagedSecret(env[k]));
  return {
    port: e.PORT,
    databaseUrl: e.DATABASE_URL ? normaliseSecret(e.DATABASE_URL) : null,
    dataforseoEnabled,
    dataforseoLogin: normaliseSecret(e.DATAFORSEO_LOGIN),
    dataforseoPassword: normaliseSecret(e.DATAFORSEO_PASSWORD),
    adminKey: normaliseSecret(e.ADMIN_KEY),
    googleServiceAccount: parseServiceAccount(e.GOOGLE_SERVICE_ACCOUNT_JSON),
    bingApiKey: normaliseSecret(e.BING_WEBMASTER_API_KEY),
    perplexityApiKey: normaliseSecret(e.PERPLEXITY_API_KEY),
    perplexityModel: normaliseSecret(e.PERPLEXITY_MODEL),
    openaiApiKey: normaliseSecret(e.OPENAI_API_KEY),
    openaiModel: normaliseSecret(e.OPENAI_MODEL),
    cacheTtlDays: e.CACHE_TTL_DAYS,
    discoveryContact: normaliseSecret(e.DISCOVERY_CONTACT),
    discoverySpacingMs: e.DISCOVERY_SPACING_MS,
    encryptionKey: normaliseSecret(e.ENCRYPTION_KEY),
    publicUrl: e.PUBLIC_URL ?? null,
    allowPrivateSites: ["1", "true", "yes", "on"].includes((e.ALLOW_PRIVATE_SITES ?? "").trim().toLowerCase()),
    syncIntervalHours: e.SYNC_INTERVAL_HOURS,
    searchSyncIntervalHours: e.SEARCH_SYNC_INTERVAL_HOURS,
    allowSignup: ["1", "true", "yes", "on"].includes((e.ALLOW_SIGNUP ?? "").trim().toLowerCase()),
    damagedSecrets: damaged,
  };
}
