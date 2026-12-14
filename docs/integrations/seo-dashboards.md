<!--
SPDX-FileCopyrightText: 2026 Groundvolume contributors
SPDX-License-Identifier: CC-BY-4.0
-->
# Connecting an SEO dashboard or CMS to Groundvolume

This is a recipe for whoever builds the other side: an SEO dashboard, a CMS plugin, a content planner, a script. Groundvolume never needs write access to your tool. Your tool **pulls** from Groundvolume's read-only data API, on a schedule or when a webhook says new data arrived.

The reference is `/docs` on your Groundvolume server (readable) and `/docs/openapi.json` (OpenAPI 3.1).

## What you can do

| Need | How |
|---|---|
| Show volume and your own ranking beside a post's focus keyword, inside a WordPress editor | The `groundvolume-connect` plugin adds an optional editor panel. It reads the focus keyword saved by your SEO plugin and calls `GET /editor/insights?keyword=` with a one-site `gve_` token. Nothing to build. |
| Fill your own keyword table with measured volumes and your own ranking | A server-side job calls the data API with a `gvk_` key. See below. |
| Put page-one and page-two opportunities into a content queue | `GET /v1/sites/{id}/quick-wins`, explained by `GET /v1/sites/{id}/suggestions`. |
| Get real keyword supply (phrases people type, with measured volume) | `GET /v1/seeds` and `GET /v1/seeds/{id}/phrases`. See "Supply of real keywords". |
| Be told when new data arrives | The `site.synced` webhook, then read what changed. |

## Setup

1. In Groundvolume (dashboard, AI connect, Data API keys) create a key with only the scopes the job needs, for example `keywords:read` (and `search:read` for site data). A key limited to one site or project cannot read discovery seeds, which belong to the whole account.
2. Store the key as a server-side secret in your tool (an environment variable or a secrets manager). Never put it in a browser, a repository or a log.
3. Send `Authorization: Bearer gvk_...` to `https://YOUR-HOST/v1/...`. Limits: 60 requests a minute per key; send `If-None-Match` with the previous `ETag` for a cheap `304`; on `429` wait for `Retry-After`.

## Fill a keyword table with measured volume and own ranking

A scheduled job, per website:

1. Read the keywords you already hold in batches of 50 (the API accepts up to 100 `keyword` parameters).
2. Call `GET /v1/keywords?keyword=a&keyword=b&...`. It is free by construction: it reads the cache and your own site data and never buys a volume. A blank or unusable keyword comes back with status `invalid`; it does not fail the batch.
3. For each result:

| Groundvolume result field | Your keyword table |
|---|---|
| `searchVolume` (only when `status` is `measured`) | monthly search volume |
| `keywordDifficulty` (often null) | difficulty (keep the existing value when null) |
| `cpc` | cost per click |
| `label`, `source`, `fetchedAt`, `status` | keep them beside the number, for example in a JSON column, so the number stays labelled |
| the `siteSignals[]` entry whose `siteUrl` matches your site | current rank = the rounded average `position`, plus impressions, clicks and the period |

Rules to keep:

- Only overwrite a volume when Groundvolume's `fetchedAt` is later than the date of the volume you hold; keep an undated volume.
- The rank is an **average position over a period** reported by Search Console or Bing, not a live single result. Say so wherever it is shown.
- A result whose `status` is `not_looked_up`, `no_data`, `site_demand` or `invalid` has no volume. Do not write a zero. `not_looked_up` means unknown; `no_data` means Google reports none.
- Impressions are demand evidence for your site, never search volume.
- Keep the label (`measured`, `modelled`, `estimated`) next to every number.

## Intent

Groundvolume's discovery uses six intents; most keyword tables use four. A reasonable mapping:

| Groundvolume `intent` | Four-class intent |
|---|---|
| `comparison` | commercial |
| `buyer` | transactional |
| `resource`, `how-to`, `definition`, `other` | informational |
| `career` | informational (or skip it: usually off-topic for a product site) |

## Supply of real keywords

Invented long-tail questions have no search volume anywhere, so scoring them returns nothing. Groundvolume can supply real ones:

1. In the Groundvolume dashboard (Discovery tab) add topics. Discovery is free: it finds what people type near a topic. Measuring the phrases that have no volume yet costs a few cents for up to a thousand phrases and happens only when the account owner confirms in the dashboard. The data API never spends.
2. Read them with a `keywords:read` key that has no site limit. `GET /v1/seeds` lists topics with `discovered` and `measured` counts. `GET /v1/seeds/{id}/phrases?min_volume=50&min_overlap=0.6` returns phrases sorted by measured volume. Each phrase has `phrase`, `volume`, `volumeLabel`, `volumeSource`, `volumeAsOf`, `phraseLabel`, `overlap`, `sightings`; there is no intent field, derive it. Page with `cursor`; add `include_unmeasured=true` for phrases not measured yet, `format=csv` for a file.
3. `overlap` is the share of the seed's own words the phrase contains: a cheap filter, not a relevance guarantee. Autocomplete returns off-topic neighbours, so also require a core term from your own topic list and cap how many new rows a job adds per run.
4. Volumes are Google Ads data: low values are rounded. Phrases are labelled `estimated` (what people type), volumes `measured`.
5. Results vary by topic: a broad consumer topic can give hundreds of phrases with volume; a narrow business topic can give a dozen. Give a narrow niche 6 to 10 seeds.

## Keywords that have no volume yet

`GET /v1/keywords` only reads what Groundvolume already holds, so a keyword that was never measured comes back `not_looked_up`. The data API never spends, so your tool cannot trigger a measurement. The account owner measures a list in the Groundvolume dashboard (Keywords tab, "Measure a list"): paste up to 1,000 keywords, see the cost first (about $0.09), and confirm. The next run of your job then reads the volumes.

## Webhook

Register an HTTPS address in Groundvolume (AI connect, Webhooks) so your tool does not have to poll. Your endpoint must verify `X-Groundvolume-Signature` fail-closed before doing anything: read the raw body, check that `t=<unix seconds>,v1=<hex>` is the HMAC-SHA256 of `t + "." + body` with the signing secret, reject timestamps older than five minutes, and answer `2xx` quickly. The notice says only which site synced and how; your job then reads what it needs. The official clients include a `verifyWebhook` helper.

## What Groundvolume will not do

It never writes to your tool or to any site. Applying a suggestion (changing a title, merging two pages) is your tool's job or the user's. Suggestions describe what to look at, with the evidence behind them.
