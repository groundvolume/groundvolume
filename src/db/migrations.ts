// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
export interface Migration {
  id: string;
  statements: string[];
}

export const MIGRATIONS: Migration[] = [
  {
    id: "001_init",
    statements: [
      `CREATE TABLE callers (
         id text PRIMARY KEY,
         key_hash text NOT NULL UNIQUE,
         daily_cap_usd numeric NOT NULL DEFAULT 2,
         monthly_cap_usd numeric NOT NULL DEFAULT 30,
         created_at timestamptz NOT NULL DEFAULT now()
       )`,
      // One row per provider call attempt or cache hit. Never updated, never deleted.
      `CREATE TABLE ledger (
         id bigserial PRIMARY KEY,
         ts timestamptz NOT NULL DEFAULT now(),
         caller text NOT NULL,
         provider text NOT NULL,
         endpoint text NOT NULL,
         cost_usd numeric NOT NULL DEFAULT 0,
         units integer NOT NULL DEFAULT 0,
         cache_hit boolean NOT NULL DEFAULT false,
         outcome text NOT NULL,
         detail text
       )`,
      `CREATE INDEX ledger_caller_ts ON ledger (caller, ts)`,
      // search_volume NULL is a cached "no data" answer, not a miss.
      `CREATE TABLE keyword_cache (
         cache_key text PRIMARY KEY,
         keyword text NOT NULL,
         location_code integer NOT NULL,
         language_code text NOT NULL,
         search_volume integer,
         cpc numeric,
         competition numeric,
         monthly jsonb,
         source text NOT NULL,
         licence_class text NOT NULL,
         fetched_at timestamptz NOT NULL DEFAULT now(),
         ttl_days integer NOT NULL DEFAULT 30
       )`,
      `CREATE TABLE provider_health (
         provider text PRIMARY KEY,
         status text NOT NULL,
         message text,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`,
    ],
  },
  {
    id: "002_properties",
    statements: [
      // A site a caller owns and has connected. Data from it is visible only to that caller.
      `CREATE TABLE properties (
         id bigserial PRIMARY KEY,
         caller text NOT NULL REFERENCES callers(id) ON DELETE CASCADE,
         site_url text NOT NULL,
         use_gsc boolean NOT NULL DEFAULT false,
         use_bing boolean NOT NULL DEFAULT false,
         created_at timestamptz NOT NULL DEFAULT now(),
         UNIQUE (caller, site_url)
       )`,
      // Aggregated query performance for one property and source over a stated window.
      // Impressions are demand evidence for the site, NOT search volume.
      `CREATE TABLE site_queries (
         property_id bigint NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
         source text NOT NULL,
         query text NOT NULL,
         impressions integer NOT NULL,
         clicks integer NOT NULL,
         position numeric,
         period_start date NOT NULL,
         period_end date NOT NULL,
         synced_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (property_id, source, query)
       )`,
      `CREATE INDEX site_queries_query ON site_queries (query)`,
      // Last sync attempt per property and source, so a broken connection is visible, not silent.
      `CREATE TABLE property_sync (
         property_id bigint NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
         source text NOT NULL,
         status text NOT NULL,
         message text,
         rows integer NOT NULL DEFAULT 0,
         synced_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (property_id, source)
       )`,
    ],
  },
  {
    id: "003_discovery",
    statements: [
      // Free-source requests per caller per day are capped so one app cannot hammer a public endpoint.
      `ALTER TABLE callers ADD COLUMN discovery_daily_request_cap integer NOT NULL DEFAULT 3000`,
      `CREATE TABLE discovery_seeds (
         id bigserial PRIMARY KEY,
         caller text NOT NULL REFERENCES callers(id) ON DELETE CASCADE,
         phrase text NOT NULL,
         language text NOT NULL DEFAULT 'en',
         country text NOT NULL DEFAULT 'us',
         created_at timestamptz NOT NULL DEFAULT now(),
         UNIQUE (caller, phrase, language, country)
       )`,
      // A run is the unit of work in the queue. cursor makes it resumable after a crash.
      `CREATE TABLE discovery_runs (
         id bigserial PRIMARY KEY,
         caller text NOT NULL REFERENCES callers(id) ON DELETE CASCADE,
         status text NOT NULL DEFAULT 'queued',
         seed_ids bigint[] NOT NULL,
         sources text[] NOT NULL,
         techniques text[] NOT NULL,
         max_requests integer NOT NULL,
         max_candidates_per_seed integer NOT NULL DEFAULT 2000,
         include_site_questions boolean NOT NULL DEFAULT false,
         blocklist text[] NOT NULL DEFAULT '{}',
         cursor jsonb NOT NULL DEFAULT '{}'::jsonb,
         stats jsonb NOT NULL DEFAULT '{}'::jsonb,
         error text,
         created_at timestamptz NOT NULL DEFAULT now(),
         started_at timestamptz,
         finished_at timestamptz,
         locked_at timestamptz,
         locked_by text
       )`,
      `CREATE INDEX discovery_runs_status ON discovery_runs (status, created_at)`,
      // Every request to a public endpoint, with its outcome. Powers health, blocking detection and daily caps.
      `CREATE TABLE source_requests (
         id bigserial PRIMARY KEY,
         ts timestamptz NOT NULL DEFAULT now(),
         run_id bigint,
         caller text,
         source text NOT NULL,
         host text NOT NULL,
         purpose text NOT NULL,
         query text,
         http_status integer,
         outcome text NOT NULL,
         latency_ms integer,
         items integer
       )`,
      `CREATE INDEX source_requests_source_ts ON source_requests (source, ts)`,
      `CREATE INDEX source_requests_caller_ts ON source_requests (caller, ts)`,
      // Operator kill switch and automatic breaker state, per source.
      `CREATE TABLE source_state (
         source text PRIMARY KEY,
         enabled boolean NOT NULL,
         disabled_reason text,
         disabled_until timestamptz,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`,
      // Suggestions for a query are public facts, so the cache is shared across callers: a repeated
      // query costs zero requests. Never holds anything derived from a caller's own site data.
      `CREATE TABLE suggestion_cache (
         source text NOT NULL,
         language text NOT NULL,
         country text NOT NULL,
         query text NOT NULL,
         items jsonb NOT NULL,
         fetched_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (source, language, country, query)
       )`,
      // owner_caller IS NULL means the shared pool (public-source phrases); otherwise private to that caller.
      `CREATE TABLE candidates (
         id bigserial PRIMARY KEY,
         canonical_key text NOT NULL,
         phrase text NOT NULL,
         language text NOT NULL,
         country text NOT NULL,
         is_question boolean NOT NULL DEFAULT false,
         visibility text NOT NULL CHECK (visibility IN ('shared','private')),
         owner_caller text REFERENCES callers(id) ON DELETE CASCADE,
         first_seen timestamptz NOT NULL,
         last_seen timestamptz NOT NULL,
         sighting_count integer NOT NULL DEFAULT 0,
         source_count integer NOT NULL DEFAULT 0,
         state text NOT NULL DEFAULT 'new',
         filter_reason text,
         CHECK ((visibility = 'shared' AND owner_caller IS NULL) OR (visibility = 'private' AND owner_caller IS NOT NULL))
       )`,
      `CREATE UNIQUE INDEX candidates_identity ON candidates (COALESCE(owner_caller, ''), language, country, canonical_key)`,
      // seed_id NULL means "no seed" (for example a question mined from the caller's own site data).
      // Deleting a seed removes its sightings, so a caller's seed phrases do not outlive the seed.
      `CREATE TABLE candidate_sightings (
         id bigserial PRIMARY KEY,
         candidate_id bigint NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
         source text NOT NULL,
         seed_id bigint REFERENCES discovery_seeds(id) ON DELETE CASCADE,
         depth integer NOT NULL DEFAULT 1,
         best_rank integer,
         max_relevance integer,
         count integer NOT NULL DEFAULT 1,
         first_seen timestamptz NOT NULL,
         last_seen timestamptz NOT NULL
       )`,
      `CREATE UNIQUE INDEX candidate_sightings_identity ON candidate_sightings (candidate_id, source, COALESCE(seed_id, 0))`,
      `CREATE INDEX candidate_sightings_seed ON candidate_sightings (seed_id)`,
    ],
  },
  {
    id: "004_accounts_connections",
    statements: [
      // A person who signs in to the dashboard. Each user owns one caller (tenant); the caller owns all their data.
      `CREATE TABLE users (
         id bigserial PRIMARY KEY,
         email text NOT NULL UNIQUE,
         password_hash text NOT NULL,
         caller text NOT NULL UNIQUE REFERENCES callers(id) ON DELETE CASCADE,
         created_at timestamptz NOT NULL DEFAULT now()
       )`,
      `CREATE TABLE sessions (
         token_hash text PRIMARY KEY,
         user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         expires_at timestamptz NOT NULL,
         created_at timestamptz NOT NULL DEFAULT now()
       )`,
      // A source the user connected (WordPress site, Search Console, an app, an AI assistant ...). Credentials are stored
      // encrypted. Deleting a connection deletes everything collected through it.
      `CREATE TABLE connections (
         id bigserial PRIMARY KEY,
         caller text NOT NULL REFERENCES callers(id) ON DELETE CASCADE,
         kind text NOT NULL,
         label text NOT NULL,
         site_url text,
         status text NOT NULL DEFAULT 'pending',
         secret_enc text,
         scopes text[] NOT NULL DEFAULT '{}',
         consent_text text NOT NULL,
         consented_at timestamptz NOT NULL DEFAULT now(),
         last_sync_at timestamptz,
         last_status text,
         last_message text,
         created_at timestamptz NOT NULL DEFAULT now()
       )`,
      `CREATE INDEX connections_caller ON connections (caller)`,
      // What the user agreed to and when. Append-only: it stays after a connection is removed.
      `CREATE TABLE connection_events (
         id bigserial PRIMARY KEY,
         caller text NOT NULL,
         connection_id bigint,
         event text NOT NULL,
         detail text,
         at timestamptz NOT NULL DEFAULT now()
       )`,
    ],
  },
  {
    id: "005_wordpress",
    statements: [
      // One-time state that ties the browser redirect from WordPress back to the connection that started it.
      `ALTER TABLE connections ADD COLUMN pair_state_hash text`,
      `ALTER TABLE connections ADD COLUMN pair_expires_at timestamptz`,
      `CREATE UNIQUE INDEX connections_pair_state ON connections (pair_state_hash) WHERE pair_state_hash IS NOT NULL`,
      // Content and SEO fields read from a connected WordPress site. Deleted with the connection.
      `CREATE TABLE site_pages (
         connection_id bigint NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
         caller text NOT NULL REFERENCES callers(id) ON DELETE CASCADE,
         wp_id bigint NOT NULL,
         url text NOT NULL,
         title text NOT NULL DEFAULT '',
         post_type text NOT NULL DEFAULT 'post',
         status text NOT NULL DEFAULT 'publish',
         modified_at timestamptz,
         word_count integer NOT NULL DEFAULT 0,
         seo_plugin text,
         focus_keyword text,
         seo_title text,
         seo_description text,
         seo_score integer,
         sync_token text,
         synced_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (connection_id, wp_id)
       )`,
      `CREATE INDEX site_pages_caller ON site_pages (caller)`,
    ],
  },
  {
    id: "006_project_profiles",
    statements: [
      // What Groundvolume has learned about a connected project. A draft until the owner confirms it. Deleted with the connection.
      `CREATE TABLE project_profiles (
         connection_id bigint PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
         caller text NOT NULL REFERENCES callers(id) ON DELETE CASCADE,
         name text NOT NULL,
         summary text NOT NULL DEFAULT '',
         audience jsonb NOT NULL DEFAULT '[]',
         topics jsonb NOT NULL DEFAULT '[]',
         competitors jsonb NOT NULL DEFAULT '[]',
         status text NOT NULL DEFAULT 'draft',
         pages_read integer NOT NULL DEFAULT 0,
         generated_at timestamptz NOT NULL DEFAULT now(),
         confirmed_at timestamptz
       )`,
      `CREATE INDEX project_profiles_caller ON project_profiles (caller)`,
    ],
  },
  {
    id: "007_keyword_difficulty",
    statements: [
      // Keyword difficulty (0-100, on the scale of whoever measured it) next to the volume it was measured with. NULL means unknown.
      `ALTER TABLE keyword_cache ADD COLUMN difficulty integer`,
    ],
  },
  {
    id: "008_ai_runs",
    statements: [
      // One answer from one AI engine to one question, with the sources it cited and which tracked brands it named. Deleted with the project.
      `CREATE TABLE ai_runs (
         id bigserial PRIMARY KEY,
         caller text NOT NULL REFERENCES callers(id) ON DELETE CASCADE,
         connection_id bigint NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
         engine text NOT NULL,
         model text NOT NULL,
         surface text NOT NULL DEFAULT 'api',
         prompt text NOT NULL,
         answer text,
         citations jsonb NOT NULL DEFAULT '[]',
         mentions jsonb NOT NULL DEFAULT '{}',
         searches integer,
         cost_usd numeric NOT NULL DEFAULT 0,
         error text,
         created_at timestamptz NOT NULL DEFAULT now()
       )`,
      `CREATE INDEX ai_runs_project ON ai_runs (connection_id, created_at)`,
    ],
  },
  {
    id: "009_site_query_pages",
    statements: [
      // Which page of the owner's own site ranked for a query, with that page's impressions and average position. Deleted with the property.
      `CREATE TABLE site_query_pages (
         property_id bigint NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
         source text NOT NULL,
         query text NOT NULL,
         page text NOT NULL,
         impressions integer NOT NULL,
         clicks integer NOT NULL,
         position numeric,
         period_start date NOT NULL,
         period_end date NOT NULL,
         synced_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (property_id, source, query, page)
       )`,
      `CREATE INDEX site_query_pages_query ON site_query_pages (property_id, query)`,
      `CREATE INDEX site_query_pages_page ON site_query_pages (property_id, page)`,
    ],
  },
  {
    id: "010_editor_tokens",
    statements: [
      // Weak, revocable tokens for the editor panel in the WordPress plugin. Only the hash is stored.
      `CREATE TABLE editor_tokens (
         id bigserial PRIMARY KEY,
         caller text NOT NULL REFERENCES callers(id) ON DELETE CASCADE,
         label text NOT NULL,
         token_hash text NOT NULL UNIQUE,
         created_at timestamptz NOT NULL DEFAULT now(),
         last_used_at timestamptz,
         revoked_at timestamptz
       )`,
    ],
  },
  {
    id: "011_editor_token_property",
    statements: [
      // A token can be limited to one property, so a token on one site cannot read another site's search data.
      `ALTER TABLE editor_tokens ADD COLUMN property_id bigint REFERENCES properties(id) ON DELETE CASCADE`,
    ],
  },
  {
    id: "012_api_keys",
    statements: [
      // Read-only keys for other tools: limited scopes, optionally one site or project, revocable, hashed at rest.
      `CREATE TABLE api_keys (
         id bigserial PRIMARY KEY,
         caller text NOT NULL REFERENCES callers(id) ON DELETE CASCADE,
         label text NOT NULL,
         token_hash text NOT NULL UNIQUE,
         scopes text[] NOT NULL,
         property_id bigint REFERENCES properties(id) ON DELETE CASCADE,
         connection_id bigint REFERENCES connections(id) ON DELETE CASCADE,
         expires_at timestamptz,
         created_at timestamptz NOT NULL DEFAULT now(),
         last_used_at timestamptz,
         revoked_at timestamptz
       )`,
    ],
  },
  {
    id: "013_webhooks",
    statements: [
      // Where to tell the owner's tools that something happened. The signing secret is stored encrypted.
      `CREATE TABLE webhooks (
         id bigserial PRIMARY KEY,
         caller text NOT NULL REFERENCES callers(id) ON DELETE CASCADE,
         label text NOT NULL,
         url text NOT NULL,
         events text[] NOT NULL,
         property_id bigint REFERENCES properties(id) ON DELETE CASCADE,
         secret_enc text NOT NULL,
         active boolean NOT NULL DEFAULT true,
         created_at timestamptz NOT NULL DEFAULT now(),
         last_status text,
         last_delivery_at timestamptz,
         consecutive_failures integer NOT NULL DEFAULT 0
       )`,
      `CREATE TABLE webhook_deliveries (
         id bigserial PRIMARY KEY,
         webhook_id bigint NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
         event text NOT NULL,
         event_id text NOT NULL,
         payload jsonb NOT NULL,
         status text NOT NULL DEFAULT 'pending',
         attempts integer NOT NULL DEFAULT 0,
         last_error text,
         last_http_status integer,
         next_attempt_at timestamptz NOT NULL,
         created_at timestamptz NOT NULL DEFAULT now(),
         delivered_at timestamptz
       )`,
      `CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status = 'pending'`,
    ],
  },
];
