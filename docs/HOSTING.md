# Hosting Groundvolume

A runbook for running your own instance on one small VPS. Each operator runs their own server with their own credentials; there is no shared service.

## Why a VPS, not Vercel

Groundvolume is a long-running process: a background discovery worker on a timer, in-memory per-host rate lanes, and a Postgres connection pool. That does not fit short-lived serverless functions. Vercel would suit a future website or dashboard that calls the API.

## Why one server with a stable outbound IP

Discovery sends requests to public autocomplete endpoints. The D0 measurements (70 seeds, 5,412 requests, no blocks) were all made from one development machine at 1.5–2 s spacing. **How Google and YouTube treat a datacenter IP is unmeasured**, so the first job on a new server is to repeat D0 from it (below). Run **one worker per outbound IP**: the per-host rate lane lives in the process's memory and is not shared between workers.

## What to pick

Prices were not verified; check current rates.
- **Size:** 1–2 vCPU and 2 GB RAM is plenty for the service plus Postgres at this volume (the earlier infrastructure estimate was about $60–150 a month at 100,000 lookups including everything; a small VPS is a fraction of that, but that is my estimate, not a quote).
- **Network:** a fixed public IPv4 address. Region near your users or near the data you call.
- **Software:** Docker and Docker Compose.
- **Database:** the bundled Postgres in `docker-compose.yml` (simplest), or an external Postgres such as your existing Supabase (set `DATABASE_URL`). An external database adds network latency and one more credential to guard.

## Setup

1. Provision the server, create a non-root user, enable automatic security updates, and allow only SSH (22), HTTP (80) and HTTPS (443) through the firewall.
2. Clone the repository and create the configuration:
   ```bash
   cp .env.example .env
   ```
   Fill in `ADMIN_KEY` (random, at least 16 characters), `POSTGRES_PASSWORD`, `ENCRYPTION_KEY`, and only the providers you want (your own DataForSEO login, Google service account, Bing key, AI engine keys), plus `DISCOVERY_CONTACT` (an address or page of yours that describes the bot). Put no spaces, quotes or `\n` in values (the service cleans them and `/health` lists any that needed cleaning, but store them clean).
3. Start it:
   ```bash
   docker compose up -d --build
   curl http://127.0.0.1:8787/health
   ```
4. Put a TLS-terminating reverse proxy in front of `127.0.0.1:8787`. A minimal Caddy configuration (Caddy obtains certificates automatically):
   ```
   groundvolume.example.com {
       reverse_proxy 127.0.0.1:8787
   }
   ```
   Do not expose port 8787 to the internet without TLS: callers send API keys in a header. Restrict `/admin/*` further if you can (for example to your own IP).
5. Create an API key for each app (`POST /admin/callers`), set sensible budgets, and give each app only its own key.

## First job on the new host: repeat D0

The dry run prints the plan and sends nothing; add `--go` and a contact to run it.
```bash
npx tsx scripts/d0.ts --skip 20 --sample 50 --engines google,youtube --label vps-<provider> --contact <your project contact>
```
Look at its `report.md` for any non-zero blocked, malformed or HTTP-error counts and for a rise in empty results. If the host is treated differently, do not raise the request rate; consider a different provider or region.

## Operations

- **Health:** `GET /health` (provider status, damaged secrets, site sources) and `GET /v1/discovery/sources` (per-source availability and recent outcomes). Alert when `/health` is `degraded` or any source's breaker is open.
- **Backups:** Postgres holds the ledger, cache, candidates and consent-relevant data. Dump it on a schedule and store the dumps off the server, for example `docker compose exec db pg_dump -U groundvolume groundvolume | gzip > backup-$(date +%F).sql.gz`. Test a restore before relying on it.
- **Updates:** `git pull && docker compose up -d --build`. Migrations run at startup. There are no down-migrations yet, so back up before upgrading.
- **Secrets rotation:** change `.env`, then `docker compose up -d`. Rotating `ADMIN_KEY` takes effect on restart; app keys are stored only as hashes, so a lost key must be replaced, not recovered.
- **Logs:** `docker compose logs -f app`.

## What has been verified

- The service starts, migrates and serves requests, and the Docker image and compose file have been run on a real server.
- The test suite passes on the embedded database and against real PostgreSQL 16: `docker run -d --name gv-testpg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16`, then `TEST_DATABASE_URL=postgres://postgres:test@localhost:54329/postgres npm test`. Point it only at a throwaway database: each test wipes the `public` schema.

## What has not been verified

- How public autocomplete endpoints treat datacenter IPs in general: only small runs from few hosts have been measured, so measure yours first (above).
- Behaviour under several workers (not supported: one worker per outbound IP).
- Large data volumes: the candidate and request tables have no retention jobs yet, so size grows without bound until those are added.
