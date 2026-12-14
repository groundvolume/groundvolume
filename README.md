# Groundvolume

> **Pre-release software.** Groundvolume is early, has had limited real-world use, and comes with **no warranty and no support commitment** (see the [AGPL-3.0](LICENSE), sections 15 and 16). It is not a hosted service: you run it yourself, with your own provider keys. The name is provisional and has not been cleared at any trademark registry.
>
> **You are responsible for how you use it.** Some data sources it can call are unofficial public endpoints (search-engine autocomplete) whose terms may restrict automated access. It checks robots.txt, rate-limits itself and backs off when blocked, but compliance with each source's terms, and with data-protection law for any data you process, is the operator's responsibility.

A standalone service your apps call for keyword and search-demand data. It sits between your apps and the data providers and gives you:

- **One place for credentials.** Your apps never hold a DataForSEO login. They hold a Groundvolume API key.
- **A cache.** A keyword is bought once per location and language, then served from cache for 30 days. "No data" answers are cached too, so obscure keywords are not re-bought forever.
- **Batching.** DataForSEO charges a flat fee per request whatever it carries (up to 1,000 keywords), so Groundvolume always sends full batches.
- **A ledger.** Every call, cache hit and failure is recorded with cost, caller and outcome.
- **Per-app budgets.** Each app has a daily and a monthly cap. Over the cap you get an explicit `402`, never a silent skip.
- **Honest labelling.** Every number says where it came from and whether it was `measured`. "No data" is never reported as zero.
- **Loud failures.** A rejected credential is a `502 provider_auth_failed` and `/health` turns `degraded`. It is never returned as "no data".

Status: early software that its author runs for their own sites. It covers keyword volumes (cached and optionally bought), Search Console and Bing data for sites you own, free keyword discovery, AI-answer visibility, a dashboard, a read-only data API with reports and suggestions, webhooks, an MCP server, clients and a WordPress plugin.

## Your own server, your own keys, your own AI

**There is no shared or hosted service.** You run Groundvolume yourself and nothing in this repository points at anyone else's server.

- **Your server.** Clients, the Google Sheets script and the WordPress plugin ask for the address of *your* Groundvolume. There is no default.
- **Your provider keys.** Search Console, Bing, DataForSEO, Perplexity and OpenAI each use credentials *you* create and put in your own `.env`. Every provider bills you, under its own terms, and nothing paid runs until you add a key and switch it on.
- **Your AI.** Connect the assistant *you* already use (Claude, Cursor, Antigravity, ChatGPT actions, or any MCP or OpenAPI client) to your own server with a key you mint there. See "Connect AI assistants" below.

## Quick start (Docker)

You need Docker with Compose, and a machine you control. Nothing here spends money until you add provider credentials and switch paid lookups on.

```bash
git clone https://github.com/groundvolume/groundvolume && cd groundvolume
cp .env.example .env
# edit .env: set ADMIN_KEY (16+ random characters), POSTGRES_PASSWORD and ENCRYPTION_KEY (openssl rand -hex 32)
docker compose up -d --build
curl http://127.0.0.1:8787/health      # {"status":"ok", ...}
```

Then open `http://127.0.0.1:8787/app` and create the first account (further sign-ups stay closed unless you set `ALLOW_SIGNUP=true`). The app listens on loopback only; put a TLS reverse proxy in front before exposing it (see [docs/HOSTING.md](docs/HOSTING.md)). Optional integrations are switched on by their keys in `.env`; each is explained in `.env.example`.

## Run it (without Docker)

```bash
npm install
cp .env.example .env     # fill in ADMIN_KEY and the DataForSEO login/password
npx tsx --env-file=.env src/server.ts
```

With no `DATABASE_URL` it stores data in `./.data/pgdata` (embedded Postgres). Set `DATABASE_URL` to use Supabase or any Postgres.

Tests: `npm test`. Typecheck: `npm run typecheck`.

## Link an app

1. Create a key for the app (shown once, only its hash is stored):

```bash
curl -X POST http://localhost:8787/admin/callers \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"id":"my-app","daily_cap_usd":2,"monthly_cap_usd":30}'
```

2. In that app, call Groundvolume with the key:

```bash
curl -X POST http://localhost:8787/v1/keywords/metrics \
  -H "Authorization: Bearer gv_..." -H "Content-Type: application/json" \
  -d '{"keywords":["crm tools","best crm for startups"],"location_code":2840,"language_code":"en"}'
```

Response (per keyword):

```json
{
  "keyword": "crm tools",
  "status": "measured",
  "searchVolume": 5400,
  "cpc": 12.3,
  "competitionIndex": 61,
  "label": "measured",
  "source": "dataforseo:google_ads:live",
  "licenceClass": "commercial-ok",
  "cached": false,
  "fetchedAt": "2026-10-01T10:00:00.000Z"
}
```

`status` is `measured`, `no_data` (the provider was asked and has nothing) or `invalid` (over 80 characters or 10 words; never sent, never billed). Send up to 5,000 keywords per call.

## Paid lookups are opt-in, and bought volumes can be reused

Nothing is bought unless you set `DATAFORSEO_ENABLED=true`. By default, keywords not in the cache come back as `not_looked_up`, and free sources (your own Search Console / Bing data, discovery) still work.

Already have volumes from a provider export? Load them so they are never bought again:

```bash
npx tsx scripts/import-volumes.ts export.csv --label my-export --dry-run
ADMIN_KEY=... npx tsx scripts/import-volumes.ts export.csv --label my-export --attest-measured
```

Imported rows are served as `measured`, so `--attest-measured` is required: import only numbers a provider really measured, never estimated or model-generated ones. Newer cached data is never overwritten by older imports.

## Connect AI assistants (MCP, OpenAPI, function calling)

One tool list (`src/tools.ts`) drives every connector, so they always agree. Sign in to the dashboard API, mint an API key (`POST /app/api/api-key`), then:

| Client | How |
|---|---|
| Claude, Antigravity, Cursor, any MCP client | MCP server URL `https://YOUR-HOST/mcp` with header `Authorization: Bearer gv_...` (Streamable HTTP) |
| OpenAI custom actions, anything OpenAPI | import `https://YOUR-HOST/openapi.json`, auth type Bearer |
| Qwen, DeepSeek, Kimi, GLM, Doubao and other OpenAI-compatible APIs | fetch `GET /tools.json` (OpenAI function format), pass it as `tools`, run each call with `POST /v1/tools/{name}` |

Tools: `keyword_metrics`, `list_sites`, `list_connections`, `site_content`, `project_profile`, `project_opportunities`, `quick_wins` (your own queries on page one or two, with the page that ranks), `ai_visibility`, `list_discovery_seeds`, `add_discovery_seeds`, `discovery_candidates`.

Add `?lang=zh` (or send `Accept-Language: zh`) to `/mcp`, `/openapi.json` or `/tools.json` for Chinese tool descriptions. Tools only read your data (plus registering discovery seeds), and `keyword_metrics` defaults to `free_only`, so an assistant cannot spend money.

## Data API for other tools

Read-only keys (`gvk_...`, created in the dashboard under AI connect > Data API keys) let any SEO tool, app or script read what Groundvolume collects. Each key has scopes (`sites:read`, `search:read`, `keywords:read`, `ai:read`, `reports:read`), can be limited to one site or project, can expire, and can be revoked on its own. A scoped key reaches only the endpoints below: not the tools, not discovery, not anything that spends money or writes. Rate limit: 60 requests a minute per key. Every figure is labelled; impressions are never search volume. Design: [docs/DATA-API.md](docs/DATA-API.md).

```
GET /v1/sites
GET /v1/sites/{id}/queries?min_impressions=50&position_min=4&position_max=20&q=pricing&sort=impressions&limit=100&cursor=...
GET /v1/sites/{id}/pages
GET /v1/sites/{id}/quick-wins
GET /v1/sites/{id}/report            (add ?format=md)
GET /v1/sites/{id}/suggestions       (add ?min_priority=3)
GET /v1/projects
GET /v1/projects/{id}/opportunities
GET /v1/projects/{id}/ai-visibility
GET /v1/keywords?keyword=a&keyword=b   (cached volumes only; never buys)
GET /v1/seeds                          (discovery topics and how many phrases each found)
GET /v1/seeds/{id}/phrases             (real related phrases with measured volume: min_volume, min_overlap, q, sort)
```

Reference: `/docs` on any Groundvolume server (readable page) and `/docs/openapi.json` (OpenAPI 3.1), both public. **Webhooks:** register an HTTPS address in the dashboard (AI connect > Webhooks) and get a signed `site.synced` notification after each sync, with retries. **Clients (Apache-2.0):** [JavaScript](packages/client-js), [Python](packages/client-python). **Connectors:** [Google Sheets](packages/connectors/google-sheets), [SEO dashboards and CMS plugins](docs/integrations/seo-dashboards.md), [n8n and other no-code tools](docs/integrations/n8n-and-no-code.md).

List endpoints take `format=csv`. Responses carry an `ETag`, so a tool that polls can send `If-None-Match` and get a cheap 304. Reports and suggestions are built from your own data by fixed rules: no AI model, no cost, and they describe what to look at and why, with the numbers behind it. Groundvolume never changes a site.

## Dashboard

Open `http://localhost:8787/app`. The first account can always be created; set `ALLOW_SIGNUP=true` to let others register. From there you can connect a WordPress site, see its pages and SEO fields, look up keywords (free sources only), create the API key your assistants use, and review the log of what you connected. It is a static page with no build step and a strict content security policy (no inline scripts, nothing loaded from other origins).

## Projects, search data, measured volumes and AI visibility

- **Projects** (dashboard tab): Groundvolume reads what a connected site says about itself and drafts a profile (what it is, topics, competitors). You correct and confirm it. Discovery searches and the ranking then follow the confirmed profile: relevance to your topics and competitors, search intent, whether your own pages already cover the phrase, plus measured volume and difficulty when known.
- **Search data**: connect Search Console (a Google service account added as a read-only user) and/or Bing Webmaster (an API key) for your own sites. Impressions and positions are shown next to each opportunity. They are demand evidence for your site, not search volume.
- **Measured volumes**: import a keyword export you already own (`scripts/import-volumes.ts`, with `--attest-measured`), or use "Check what measuring would cost" on a project. That previews the price and spends nothing; buying needs `DATAFORSEO_ENABLED` and a second, explicit click. Results are cached, so a phrase is never bought twice.
- **AI visibility**: asks AI assistants that search the web (Perplexity, OpenAI) the project's questions and records which brands they name and which sites they cite. It needs an API key per engine, a confirmation and a maximum cost, and stops when the budget is reached. It reports how answers look, not how many people ask: real AI prompt volumes are not observable.

## Connect a WordPress site

1. Install `packages/wordpress-plugin/groundvolume-connect` on the site (read-only; it works with Yoast, Rank Math, All in One SEO and MSH SEO).
2. Set `PUBLIC_URL` and `ENCRYPTION_KEY` on the Groundvolume server.
3. `POST /app/api/connections/wordpress/start` with `{ "site_url": "...", "consent": true }` and open the returned `authorize_url` while signed in to the site. WordPress's own approval screen appears; no password is copied by hand.
4. Groundvolume then reads the site every `SYNC_INTERVAL_HOURS` hours. `POST /app/api/connections/:id/sync` syncs now, and assistants can read the result with the `site_content` tool.

Connection addresses typed by users are fetched through a guarded client: https only, private and internal addresses refused (checked when the socket opens), redirects not followed, responses size-capped. Disconnecting deletes the credential and everything collected from the site.

## Endpoints

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | none | Provider status; lists any secret that was damaged in the environment |
| `POST /v1/keywords/metrics` | app key | Keyword volume, CPC, competition, monthly history |
| `GET /v1/ledger?days=30` | app key | That app's own spend, cache hit rate, avoided lookups, failures |
| `POST /v1/properties` | app key | Register a site you own (`gsc` and/or `bing`) |
| `GET /v1/properties` | app key | Your sites, with last sync status per source |
| `POST /v1/properties/:id/sync` | app key | Pull query data (`days`, default 90) |
| `DELETE /v1/properties/:id` | app key | Remove a site and all its synced data |
| `POST /admin/callers` | admin key | Create an app and its key |
| `GET /admin/callers` | admin key | List apps and caps |
| `PUT /admin/callers/:id/budget` | admin key | Change daily/monthly caps |
| `GET /admin/ledger?days=30` | admin key | All spend, by endpoint, day and app |
| `GET /admin/provider` | admin key | DataForSEO prepaid balance (free call) |

Error codes: `401` bad or missing key, `402 budget_exceeded`, `400` bad body, `502 provider_auth_failed` / `provider_error`.

## Use your own sites' data to skip paid lookups

Connect the sites you own, and Groundvolume reads what Search Console and Bing already report for them. That data is free, and it is real demand evidence.

```bash
# 1. register a site (enable the sources you have configured)
curl -X POST http://localhost:8787/v1/properties -H "Authorization: Bearer gv_..." -H "Content-Type: application/json" \
  -d '{"site_url":"sc-domain:example.com","gsc":true,"bing":false}'

# 2. pull its query data (default: last 90 days, ending 3 days ago because the sources lag)
curl -X POST http://localhost:8787/v1/properties/1/sync -H "Authorization: Bearer gv_..." -d '{"days":90}'
```

Then choose how keyword lookups behave with `mode`:

| `mode` | Behaviour | Cost |
|---|---|---|
| `auto` (default) | Cache, then buy what is missing. Site data is attached to each result. | Paid for misses |
| `skip_if_site_demand` | Do not buy keywords your own site already gets impressions for (`min_site_impressions`, default 1). They return `status: "site_demand"` with no volume figure. | Cheaper. `GET /v1/ledger` reports `avoided_lookups` |
| `free_only` | Never buy. Anything not cached returns `not_looked_up`. | $0 |

Important: **impressions are not search volume.** A keyword with 200 impressions on your site proves people search for it, but not how many. That is why `site_demand` never carries a volume number. Use `skip_if_site_demand` for gating ("is there any demand?") and `auto` when you need the figure.

Site data is private to the app that registered it. `DELETE /v1/properties/:id` removes the property and every row synced from it. If a sync fails (for example the service account was not added as a user on the property), the last good data is kept and the failure and its fix are shown in `GET /v1/properties`.

### Setting up Search Console access

Create a Google service account, download its JSON key, set `GOOGLE_SERVICE_ACCOUNT_JSON`, then in Search Console > Settings > Users and permissions add the service account's `client_email` on each property. No OAuth consent screen or app verification is needed for sites you own.

### Why Bing keyword research is not here

Only Bing **own-site** query stats are implemented. Bing's Bing-wide keyword endpoints (`GetKeyword`, `GetKeywordStats`, `GetRelatedKeywords`) take no site, so they likely return Bing-wide data, and Microsoft's terms on storing and pooling them are unresolved. They stay off until that is settled (spec launch gate G-Q9).

## D0: measure autocomplete before building discovery

`scripts/d0.ts` is a standalone measurement script, separate from the service. It measures how many suggestions Google, Bing and YouTube autocomplete give per request, how much is duplicate, how fast results saturate, and whether and when your machine gets blocked.

```bash
# 1. dry run (default): prints the plan and estimated time, sends nothing
npx tsx scripts/d0.ts --limit 20 --label home

# 2. real run: needs a contact address so requests identify themselves honestly
npx tsx scripts/d0.ts --limit 20 --label home --contact you@example.com --go
```

Safety built in: robots.txt is checked first (a disallow skips that engine; unreadable robots.txt also skips it), a canary query must pass before starting and every 200 requests, it stops an engine at the first HTTP 429 or 403, after 5 consecutive unusable responses (including HTML served with HTTP 200), or when the canary fails. Google and YouTube share one rate lane because they share a host. DuckDuckGo, Amazon and eBay are not available because their robots.txt disallows them.

Options: `--skip N` and `--sample N` (evenly spaced sample after skipping the first N seeds, so every category is covered), `--seeds file` (default `scripts/d0-seeds.txt`, 180 seeds across verticals, sensitive topics and several languages), `--limit N`, `--engines google,bing,youtube`, `--plan pilot|full` (32 or 66 requests per English seed per engine; the weaker English question prefixes and the unreviewed non-English ones are only in `full`), `--spacing-ms 1500`, `--jitter-ms 500`, `--max-requests-per-engine 2000`, `--label home|datacenter|...`.

Suggested order: a 20-seed pilot at 1.5 s (about 46 minutes), read `d0-results/<run>/report.md`, then a larger run. Run it again from the machine that will host Groundvolume, because datacenter IPs are untested and may behave differently. Output per run: `requests.jsonl` (every request), `summary.json`, `report.md`.

## Keyword discovery (D1)

Finds candidate keywords and questions from free public autocomplete endpoints (Google and YouTube; Bing is registered but off), cleans and de-duplicates them, and stores them as candidates. It costs nothing in provider fees. Candidates are **discovery hints, never search volume**: look volumes up afterwards with `/v1/keywords/metrics`.

Set `DISCOVERY_CONTACT` in `.env` (an email, URL or project name). The worker that makes outbound requests **does not start without it**, so requests always identify who is making them. Runs stay queued until it is set.

```bash
# 1. add seeds
curl -X POST http://localhost:8787/v1/discovery/seeds -H "Authorization: Bearer gv_..." -H "Content-Type: application/json" \
  -d '{"phrases":["standing desk","crm software"],"language":"en","country":"us"}'

# 2. queue a run (returns 202 with an estimate and warnings)
curl -X POST http://localhost:8787/v1/discovery/runs -H "Authorization: Bearer gv_..." -H "Content-Type: application/json" \
  -d '{"seed_ids":[1,2],"plan":"pilot","include_site_questions":true,"blocklist":["acme"]}'

# 3. poll the run, then read candidates
curl http://localhost:8787/v1/discovery/runs/1 -H "Authorization: Bearer gv_..."
curl "http://localhost:8787/v1/discovery/candidates?is_question=true&min_sources=2" -H "Authorization: Bearer gv_..."
```

How it behaves:
- **Polite by construction.** Per-host spacing (default 1.5 s), robots.txt checked per RFC 9309 (fails closed when unreachable), a canary query before each source and every 200 requests to detect silent blocks, and a circuit breaker that stops a source at the first HTTP 429 or 403 or after 5 consecutive unusable responses. The breaker is stored in the database, so it survives restarts, and `GET /v1/discovery/sources` shows every source's health.
- **Never a silent success.** If every source is blocked, skipped or fails its canary, the run ends `failed` with the reasons. Hitting the caller's daily request cap ends the run `failed` with an actionable message, keeping partial results.
- **Shared cache.** Suggestions for a query are public facts, so they are cached for all apps (14 days). A repeated query costs zero requests and does not count toward the daily cap. Blocked, malformed and error responses are never cached.
- **Privacy.** An app sees only shared candidates found through **its own** seeds, with counts from its own seeds only. Questions mined from your own Search Console or Bing data (`include_site_questions`) become **private** candidates, never merged into the shared pool, and deleted when the property is deleted. Deleting a seed deletes its sightings.
- **Filters.** Rejected phrases (seed itself, URL-like, no letters, gibberish, over-long, your blocklist) are counted with sample examples in the run's `stats` and are not stored as candidates.
- **Limits.** Per-app daily request cap (default 3,000 real requests; the operator can change it with `PUT /admin/callers/:id/discovery-cap`), per-run request budget, per-seed candidate cap. Operator kill switch per source: `PUT /admin/discovery/sources/:id`.

Known limits of D1: one worker, sources processed one after another; candidate counts are approximate if a run is resumed after a crash; the duplicate key is crude (plural and word-order variants only), with proper lemmatisation, language identification, intent tagging, clustering and scoring planned for D2; verified against the embedded database only, not yet against a real Postgres.

## What it does not do yet

Not yet built: SERP results, difficulty scoring, discovery understanding (clustering, intent, scoring, shortlist; D2), connecting discovery to the paid volume waterfall (D3), calibration, and AI-answer tracking. See the spec's delivery plan.

## Before first real use

- The Search Console request shape follows Google's documented API, and the Bing `GetQueryStats` shape follows Microsoft's JSON samples. Neither has been run against a live account in this project. Run the first sync on one small site and check the row counts against the Search Console and Bing dashboards.

- The DataForSEO response shape and the $0.09-per-request price were written from documentation and a commit message, not from a live call in this project. Run one small live request, compare `GET /admin/provider` balance before and after, and confirm the ledger cost matches.
- Rotate any DataForSEO password that has ever been committed to a repository, then put the new one in `.env`.

## Licence, contributing and hosting

- **Licence:** the core is [AGPL-3.0-only](LICENSE), client libraries and connectors are Apache-2.0, the WordPress plugin is GPL-2.0-or-later, documentation is CC BY 4.0. See [LICENSING.md](LICENSING.md).
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md). Commits are signed off under the [Developer Certificate of Origin](DCO); there is no CLA.
- **Security:** [SECURITY.md](SECURITY.md). **Name and trademark:** [TRADEMARKS.md](TRADEMARKS.md).
- **Hosting:** [docs/HOSTING.md](docs/HOSTING.md) and `docker-compose.yml`. You run your own instance.
