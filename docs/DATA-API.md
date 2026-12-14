<!--
SPDX-FileCopyrightText: 2026 Groundvolume contributors
SPDX-License-Identifier: AGPL-3.0-only
-->
# Data API: design (all phases built, 2026-10-23)

Goal: any SEO tool, app or assistant can read what Groundvolume collects, with one stable contract. Groundvolume reports and suggests. It never changes a site.

## Principles
- **Read-only, always.** No endpoint writes to a connected site. Suggestions are text and numbers for a person or another tool to act on.
- **Every figure is labelled** `measured | modelled | estimated`, with its source and `as_of` date. Impressions are never presented as search volume.
- **Nothing here spends money.** Paid lookups stay a separate, capped, opt-in step in the dashboard.
- **An account only ever sees its own data**, and a key can be narrowed further to one site.
- **Stable and versioned.** `/v1/...` does not change shape. New fields may be added; nothing is removed or renamed within v1.

## Scoped keys
Prefix `gvk_`. Created in the dashboard (AI connect > Data API keys), shown once, stored hashed, revocable, with a label and last-used date. Each key has:
- **scopes**: `sites:read`, `search:read`, `keywords:read`, `ai:read`, `reports:read`
- **site limit** (optional): one site (property or project). A limited key cannot see other sites.
- **expiry** (optional)
The existing full-access `gv_` key keeps working unchanged.

## Endpoints (all GET, JSON, `Authorization: Bearer gvk_...`)
| Endpoint | Scope | Returns |
|---|---|---|
| `/v1/sites` | sites:read | connected sites with source and last sync |
| `/v1/sites/{id}/queries` | search:read | queries with impressions, clicks, position, ranking page. Filters: `min_impressions`, `position_min`, `position_max`, `q`, sort, cursor pagination |
| `/v1/sites/{id}/pages` | search:read | pages with total impressions, clicks, query count, top queries |
| `/v1/sites/{id}/quick-wins` | search:read | page one/two queries with ranking page and rough upside |
| `/v1/projects` | sites:read | projects with profile (topics, competitors) |
| `/v1/projects/{id}/opportunities` | keywords:read | ranked phrases with volume, difficulty, intent, coverage, own ranking |
| `/v1/projects/{id}/ai-visibility` | ai:read | mention rate, share of voice, cited domains, with sample size |
| `/v1/keywords?keyword=a&keyword=b` | keywords:read | cached measured volumes with source and date (never buys) |
| `/v1/sites/{id}/report` | reports:read | one structured report (below). `?format=md` or `csv` |
| `/v1/sites/{id}/suggestions` | reports:read | evidence-backed suggestions (below) |

Common: cursor pagination (`limit`, `cursor`), `as_of` on every response, ETag support, `format=csv` on list endpoints, clear error bodies, per-key rate limit (default 60 requests a minute).

## Report
`GET /v1/sites/{id}/report` returns, for the last sync window:
- **summary**: queries, impressions, clicks, click rate, average position, with the period and sources
- **visibility without clicks**: pages with high impressions and near-zero click rate
- **quick wins**: top page one/two queries
- **cannibalisation**: queries where two or more of the site's pages rank
- **content gaps**: relevant discovered phrases the site does not cover, with measured volume where known
- **AI visibility**: latest named and cited rates against competitors, with sample size
Markdown and CSV renderings of the same data.

## Suggestions
`GET /v1/sites/{id}/suggestions` returns a list, each item:
```
{ "type": "low_click_rate | cannibalisation | quick_win | content_gap | ai_gap",
  "priority": 1-5,
  "target": { "page": "...", "query": "..." },
  "evidence": { "impressions": 821, "clicks": 0, "position": 13.6, "label": "measured", "period": "..." },
  "suggestion": "Plain-language description of what to look at and why",
  "as_of": "..." }
```
- **Rule-based and deterministic**: no AI model, no cost, same input gives the same output. Every suggestion shows the numbers behind it.
- Suggestions describe the problem and a direction ("two pages rank for this query; pick one as the main page and link the other to it"). They do not edit anything.
- Draft titles or copy would need an AI model and are **not in v1**.

## Phases
Status: all four phases are implemented. Phases 1 and 2: `src/dataApi.ts`, `src/apiKeys.ts`, `src/report.ts`. Phase 3: `src/webhooks.ts`, `src/dataApiSpec.ts` (OpenAPI at `/docs/openapi.json`, readable page at `/docs`). Phase 4: `packages/client-js`, `packages/client-python`, `packages/connectors/google-sheets`, `docs/integrations/`. Not yet run in a live Google Sheet; the clients are not published to npm or PyPI.

1. Scoped keys, `/v1/sites`, `/queries`, `/pages`, `/quick-wins`, `/projects`, `/opportunities`, `/ai-visibility`, `/keywords`.
2. `/report` and `/suggestions`, CSV and Markdown output, rate limits.
3. Webhooks (new data synced) and a published OpenAPI document and developer docs.
4. Small JavaScript and Python clients; connectors (an SEO dashboard, Google Sheets, n8n).

## Out of scope
Writing to any site; paid lookups through this API; draft copy generation; editing suggestions.
