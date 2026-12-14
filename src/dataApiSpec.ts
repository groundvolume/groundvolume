// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { Hono } from "hono";

/**
 * The published contract of the data API: an OpenAPI 3.1 document and a plain developer page, both served without a key at
 * /docs/openapi.json and /docs. A test compares the paths here with the routes the server really registers, so this cannot
 * quietly drift from the code.
 */

const str = { type: "string" } as const;
const int = { type: "integer" } as const;
const num = { type: "number" } as const;
const nullable = (t: Record<string, unknown>) => ({ ...t, type: [t.type as string, "null"] });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const arr = (items: unknown) => ({ type: "array", items });
const obj = (properties: Record<string, unknown>, required?: string[]) => ({ type: "object", properties, ...(required ? { required } : {}) });

const idParam = (what: string) => ({ name: "id", in: "path", required: true, schema: int, description: `${what} id, from the list endpoint` });
const q = (name: string, schema: unknown, description: string) => ({ name, in: "query", required: false, schema, description });
const limitParams = [
  q("limit", { type: "integer", minimum: 1, maximum: 500, default: 100 }, "Rows per page"),
  q("cursor", str, "The next_cursor from the previous page"),
  q("format", { type: "string", enum: ["json", "csv"], default: "json" }, "csv downloads the rows as a spreadsheet file"),
];

const ok = (description: string, schema: unknown, extra: Record<string, unknown> = {}) => ({
  responses: {
    "200": { description, content: { "application/json": { schema }, ...extra } },
    "304": { description: "Not modified (you sent a matching If-None-Match)" },
    "400": { description: "Bad request", content: { "application/json": { schema: ref("Error") } } },
    "401": { description: "Missing, wrong, revoked or expired key", content: { "application/json": { schema: ref("Error") } } },
    "403": { description: "The key lacks the scope, or is limited to a different site or project", content: { "application/json": { schema: ref("Error") } } },
    "404": { description: "Not found, or not yours", content: { "application/json": { schema: ref("Error") } } },
    "429": { description: "Rate limited. Retry-After says how many seconds to wait", content: { "application/json": { schema: ref("Error") } } },
  },
});

export function dataApiSpec(serverUrl: string): Record<string, unknown> {
  const label = { type: "string", enum: ["measured", "modelled", "estimated"], description: "How the numbers were obtained. measured: a search engine or data provider measured it. estimated: what people type, not how many." };
  return {
    openapi: "3.1.0",
    info: {
      title: "Groundvolume data API",
      version: "1.0.0",
      description:
        "Read-only access to the search and AI-demand data Groundvolume collects for you: your own Search Console and Bing data, measured keyword volumes, ranked opportunities, AI-answer visibility, and reports and suggestions built from them. Every figure carries a label. Impressions are demand evidence for a site, never search volume. Nothing here changes a site or spends money.",
      license: { name: "AGPL-3.0-only", identifier: "AGPL-3.0-only" },
    },
    servers: [{ url: serverUrl }],
    security: [{ bearer: [] }],
    tags: [{ name: "Sites" }, { name: "Projects" }, { name: "Keywords" }, { name: "Reports" }],
    paths: {
      "/v1/sites": { get: { tags: ["Sites"], summary: "Your connected sites (Search Console and Bing properties)", description: "Scope: sites:read.", ...ok("The sites this key may read", obj({ sites: arr(ref("Site")) })) } },
      "/v1/sites/{id}/queries": {
        get: {
          tags: ["Sites"],
          summary: "Search queries for a site, each with the page that ranks",
          description: "Scope: search:read. Filter, sort and page through every query the search engines reported for the site.",
          parameters: [
            idParam("Site"),
            q("min_impressions", int, "Only queries with at least this many impressions"),
            q("position_min", num, "Best (lowest) average position to include"),
            q("position_max", num, "Worst (highest) average position to include"),
            q("q", str, "Only queries containing this text"),
            q("sort", { type: "string", enum: ["impressions", "clicks", "position"], default: "impressions" }, "Sort field"),
            q("order", { type: "string", enum: ["asc", "desc"] }, "Defaults to desc, or asc when sorting by position"),
            ...limitParams,
          ],
          ...ok("A page of queries", obj({ label, note: str, queries: arr(ref("QueryRow")), next_cursor: nullable(str) }), { "text/csv": { schema: str } }),
        },
      },
      "/v1/sites/{id}/pages": {
        get: {
          tags: ["Sites"],
          summary: "Pages of a site as seen in search",
          description: "Scope: search:read. Impressions, clicks, average position, number of queries and the strongest queries for each page.",
          parameters: [idParam("Site"), q("min_impressions", int, "Only pages with at least this many impressions"), q("q", str, "Only pages whose address contains this text"), q("sort", { type: "string", enum: ["impressions", "clicks", "queries"], default: "impressions" }, "Sort field"), ...limitParams],
          ...ok("A page of pages", obj({ label, pages: arr(ref("PageRow")), next_cursor: nullable(str) }), { "text/csv": { schema: str } }),
        },
      },
      "/v1/sites/{id}/quick-wins": {
        get: {
          tags: ["Sites"],
          summary: "Queries on page one or two, with the page that ranks",
          description: "Scope: search:read. Positions 4 to 20 with real impressions. upside is a rough count of extra clicks if the query reached the top three (about a 10% click rate): a guide, not a forecast.",
          parameters: [idParam("Site"), q("limit", { type: "integer", minimum: 1, maximum: 200, default: 50 }, "Rows"), q("min_impressions", { type: "integer", minimum: 1, default: 10 }, "Minimum impressions"), q("format", { type: "string", enum: ["json", "csv"], default: "json" }, "Output format")],
          ...ok("Quick wins", obj({ label, note: str, quick_wins: arr(ref("QuickWin")) }), { "text/csv": { schema: str } }),
        },
      },
      "/v1/sites/{id}/report": {
        get: {
          tags: ["Reports"],
          summary: "A report built from the site's search data",
          description: "Scope: reports:read. Summary, pages that get views but no clicks, quick wins, pages competing for the same query, content gaps with measured volume, and AI visibility. Content gaps need keywords:read and AI visibility needs ai:read, and neither is included for a key limited to one site. An empty section is explained in notes, never silently dropped.",
          parameters: [idParam("Site"), q("format", { type: "string", enum: ["json", "md"], default: "json" }, "md returns the same report as Markdown")],
          ...ok("The report", ref("Report"), { "text/markdown": { schema: str } }),
        },
      },
      "/v1/sites/{id}/suggestions": {
        get: {
          tags: ["Reports"],
          summary: "Evidence-backed suggestions, most worth looking at first",
          description: "Scope: reports:read. Rule-based and deterministic: no AI model, no cost. Each suggestion shows the numbers behind it and describes what to look at and why. Groundvolume never changes a site.",
          parameters: [idParam("Site"), q("min_priority", { type: "integer", minimum: 1, maximum: 5, default: 1 }, "Only suggestions at or above this priority (5 is highest)"), q("format", { type: "string", enum: ["json", "csv"], default: "json" }, "Output format")],
          ...ok("Suggestions", obj({ as_of: str, note: str, suggestions: arr(ref("Suggestion")), not_included: arr(str) }), { "text/csv": { schema: str } }),
        },
      },
      "/v1/projects": { get: { tags: ["Projects"], summary: "Connected projects and what Groundvolume learned about each", description: "Scope: sites:read. A draft profile is a guess; a confirmed one is what the owner says the project is.", ...ok("Projects", obj({ label, note: str, projects: arr(ref("Project")) })) } },
      "/v1/projects/{id}/opportunities": {
        get: {
          tags: ["Projects"],
          summary: "Phrases ranked by how much they matter to the project",
          description: "Scope: keywords:read. Relevance, search intent and whether the project already covers the phrase. Phrases are estimated; volumes, where present, are measured and carry their source and date.",
          parameters: [idParam("Project"), q("limit", { type: "integer", minimum: 1, maximum: 200, default: 50 }, "Rows"), q("min_relevance", { type: "number", minimum: 0, maximum: 1, default: 0.3 }, "Minimum relevance"), q("intent", { type: "string", enum: ["comparison", "buyer", "resource", "how-to", "definition", "career", "other"] }, "Only this search intent"), q("format", { type: "string", enum: ["json", "csv"], default: "json" }, "Output format")],
          ...ok("Opportunities", obj({ label, note: str, project: str, profile_status: str, considered: int, with_volume: int, opportunities: arr(ref("Opportunity")) }), { "text/csv": { schema: str } }),
        },
      },
      "/v1/projects/{id}/ai-visibility": {
        get: {
          tags: ["Projects"],
          summary: "How often AI answer engines name the project and its competitors",
          description: "Scope: ai:read. Reads stored results: it never runs a new AI query or spends money. Small samples are anecdotes, so check answered.",
          parameters: [idParam("Project"), q("days", { type: "integer", minimum: 1, maximum: 365, default: 90 }, "How far back to look")],
          ...ok("AI visibility", { type: "object", additionalProperties: true, description: "answered, failed, engines, brands (mentionRate, shareOfVoice, avgPosition), ownCitationRate, topCited, prompts" }),
        },
      },
      "/v1/seeds": { get: { tags: ["Keywords"], summary: "Discovery seeds and how many phrases each found", description: "Scope: keywords:read. Not available to a key limited to one site or project, because seeds belong to the whole account.", ...ok("Seeds", obj({ seeds: arr(ref("Seed")) })) } },
      "/v1/seeds/{id}/phrases": {
        get: {
          tags: ["Keywords"],
          summary: "Phrases discovered for a seed, with measured monthly volume",
          description: "Scope: keywords:read. Real related queries: what people type near the seed, each with the measured volume Groundvolume holds for it (Google Ads data, low values rounded; source and date included). Phrases are estimated; volumes are measured. By default only phrases with a measured volume are returned. Reading is free and never buys anything: measuring new phrases is a separate step the account owner confirms in the dashboard.",
          parameters: [
            idParam("Seed"),
            q("min_volume", int, "Only phrases with at least this measured monthly volume"),
            q("include_unmeasured", { type: "string", enum: ["true", "false"], default: "false" }, "Also return phrases that have no measured volume yet"),
            q("min_overlap", { type: "number", minimum: 0, maximum: 1 }, "Only phrases containing at least this share of the seed's own words: a cheap way to drop off-topic phrases"),
            q("q", str, "Only phrases containing this text"),
            q("sort", { type: "string", enum: ["volume", "sightings"], default: "volume" }, "Sort field"),
            ...limitParams,
          ],
          ...ok("A page of phrases", obj({ note: str, seed: ref("Seed"), phrases: arr(ref("SeedPhrase")), next_cursor: nullable(str) }), { "text/csv": { schema: str } }),
        },
      },
      "/v1/keywords": {
        get: {
          tags: ["Keywords"],
          summary: "Cached keyword volumes and your own site's signals",
          description: "Scope: keywords:read. Free by construction: it reads the cache and your own site data and never buys a volume. A key limited to one site only sees that site's numbers.",
          parameters: [{ name: "keyword", in: "query", required: true, schema: arr(str), style: "form", explode: true, description: "Repeat for each keyword, up to 100. Blank values are ignored; a keyword that is too long or contains odd characters comes back with status invalid instead of failing the whole request." }, q("location_code", { type: "integer", default: 2840 }, "Google Ads location code; 2840 is the United States"), q("language_code", { type: "string", default: "en" }, "Language code")],
          ...ok("Keyword metrics", { type: "object", additionalProperties: true, description: "results (volume, source, label, siteSignals) and summary" }),
        },
      },
    },
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "A data key (gvk_...) from the dashboard, or your account key (gv_...)." } },
      schemas: {
        Error: obj({ error: str, message: str }, ["error"]),
        Site: obj({ id: int, site: str, sources: arr({ type: "string", enum: ["gsc", "bing_own"] }), sync: arr(obj({ source: str, status: str, message: nullable(str), rows: int, syncedAt: str })) }),
        QueryRow: obj({ query: str, source: str, impressions: int, clicks: int, ctr: num, position: nullable(num), page: nullable(str), periodStart: str, periodEnd: str }),
        PageRow: obj({ page: str, impressions: int, clicks: int, ctr: num, position: nullable(num), queries: int, topQueries: arr(obj({ query: str, impressions: int })) }),
        QuickWin: obj({ query: str, page: nullable(str), impressions: int, clicks: int, position: num, upside: int }),
        Project: obj({ id: int, name: str, site: nullable(str), summary: str, topics: arr({ type: "object" }), competitors: arr({ type: "object" }), status: { type: "string", enum: ["draft", "confirmed"] }, pages_read: int }),
        Seed: obj({ id: int, phrase: str, language: str, country: str, discovered: int, measured: int }),
        SeedPhrase: obj({ phrase: str, isQuestion: { type: "boolean" }, sightings: int, sources: int, overlap: num, volume: nullable(int), difficulty: nullable(int), volumeSource: nullable(str), volumeAsOf: nullable(str), phraseLabel: { const: "estimated" }, volumeLabel: nullable(str) }),
        Opportunity: obj({ phrase: str, intent: str, gap: { type: "string", enum: ["uncovered", "thin", "covered"] }, volume: nullable(int), difficulty: nullable(int), volumeSource: nullable(str), volumeAsOf: nullable(str), siteImpressions: nullable(int), siteClicks: nullable(int), sitePosition: nullable(num), sitePage: nullable(str), score: num }),
        Suggestion: obj(
          {
            id: { type: "string", description: "Stable for the same type, page and query" },
            type: { type: "string", enum: ["low_click_rate", "cannibalisation", "quick_win", "content_gap", "ai_gap"] },
            priority: { type: "integer", minimum: 1, maximum: 5 },
            target: obj({ page: nullable(str), query: nullable(str) }),
            evidence: { type: "object", additionalProperties: true, description: "The numbers behind the suggestion, with a label" },
            suggestion: str,
            asOf: str,
          },
          ["id", "type", "priority", "target", "evidence", "suggestion"],
        ),
        Report: obj({
          asOf: str,
          summary: obj({ site: str, sources: arr(str), periodStart: nullable(str), periodEnd: nullable(str), queries: int, impressions: int, clicks: int, clickRate: num, averagePosition: nullable(num), label }),
          visibilityWithoutClicks: arr({ type: "object", additionalProperties: true }),
          quickWins: arr(ref("QuickWin")),
          cannibalisation: arr({ type: "object", additionalProperties: true }),
          contentGaps: { type: ["array", "null"], items: { type: "object", additionalProperties: true } },
          aiVisibility: { type: ["object", "null"], additionalProperties: true },
          notes: arr(str),
        }),
      },
    },
    "x-webhooks": {
      "site.synced": {
        description: "Sent after one of your sites finishes syncing. Verify X-Groundvolume-Signature (t=<unix seconds>,v1=<hex HMAC-SHA256 of `${t}.${raw body}` with your signing secret>) and reject a timestamp more than five minutes old.",
        payload: obj({ id: str, event: { const: "site.synced" }, created: str, data: obj({ site: obj({ id: int, site: str }), results: arr(obj({ source: str, status: str, rows: int, message: nullable(str) })) }) }),
      },
    },
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function dataApiDocsHtml(serverUrl: string): string {
  const spec = dataApiSpec(serverUrl) as { paths: Record<string, { get: { summary: string; description: string; parameters?: { name: string; in: string; required: boolean; description: string }[] } }> };
  const endpoints = Object.entries(spec.paths)
    .map(([path, v]) => {
      const params = (v.get.parameters ?? []).map((p) => `<li><code>${esc(p.name)}</code> (${p.in}${p.required ? ", required" : ""}): ${esc(p.description)}</li>`).join("");
      return `<h3><code>GET ${esc(path)}</code></h3><p><strong>${esc(v.get.summary)}.</strong> ${esc(v.get.description)}</p>${params ? `<ul>${params}</ul>` : ""}`;
    })
    .join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Groundvolume data API</title>
<style>body{font:16px/1.55 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}code,pre{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.92em}pre{background:#f4f4f5;padding:.8rem;overflow:auto;border-radius:6px}h1,h2,h3{line-height:1.25}h3{margin-top:2rem}@media (prefers-color-scheme:dark){body{background:#111;color:#eee}pre{background:#1d1d20}a{color:#8ab4ff}}</style></head><body>
<h1>Groundvolume data API</h1>
<p>Read-only access to the search and AI-demand data Groundvolume collects for you, so any SEO tool, app or script can use it. Every figure carries a label (<code>measured</code>, <code>modelled</code>, <code>estimated</code>). Impressions are demand evidence for a site, never search volume. Nothing here changes a site or spends money. Machine-readable contract: <a href="/docs/openapi.json">OpenAPI 3.1</a>.</p>
<h2>Getting a key</h2>
<p>Sign in to the dashboard, open <em>AI connect</em> and create a data key. Choose what it may read, optionally limit it to one site or project, and optionally set an expiry. The key is shown once. Send it as <code>Authorization: Bearer gvk_...</code>.</p>
<pre>curl -H "Authorization: Bearer $GV_KEY" ${esc(serverUrl)}/v1/sites</pre>
<h2>Conventions</h2>
<ul>
<li><strong>Scopes:</strong> <code>sites:read</code>, <code>search:read</code>, <code>keywords:read</code>, <code>ai:read</code>, <code>reports:read</code>. A missing scope answers 403 and names the scope needed.</li>
<li><strong>Pagination:</strong> list endpoints take <code>limit</code> (up to 500) and <code>cursor</code>; pass back the <code>next_cursor</code> of the last page until it is <code>null</code>.</li>
<li><strong>CSV:</strong> add <code>format=csv</code> to list endpoints. Cells that start like a spreadsheet formula are prefixed so they stay text.</li>
<li><strong>Caching:</strong> JSON responses carry an <code>ETag</code>. Send it back as <code>If-None-Match</code> to get a cheap <code>304</code>.</li>
<li><strong>Rate limit:</strong> 60 requests a minute per key. Over the limit you get <code>429</code> and a <code>Retry-After</code> header in seconds.</li>
<li><strong>Errors:</strong> JSON <code>{"error": "code", "message": "..."}</code> with the usual status codes (400, 401, 403, 404, 429).</li>
<li><strong>Stability:</strong> <code>/v1</code> will not change shape. New fields may be added; nothing is removed or renamed within v1.</li>
</ul>
<h2>Endpoints</h2>
${endpoints}
<h2>Webhooks</h2>
<p>Instead of polling, register a webhook in the dashboard (<em>AI connect</em>, <em>Webhooks</em>). Groundvolume sends a signed <code>POST</code> to your HTTPS address after each site sync, then you read what you need through the endpoints above. Failed deliveries are retried after 1, 5 and 30 minutes; a webhook that keeps failing is switched off.</p>
<pre>{
  "id": "evt_...",
  "event": "site.synced",
  "created": "2026-10-23T10:00:00.000Z",
  "data": { "site": { "id": 1, "site": "sc-domain:example.com" },
            "results": [ { "source": "gsc", "status": "ok", "rows": 2479, "message": null } ] }
}</pre>
<p>Check the <code>X-Groundvolume-Signature</code> header: it reads <code>t=&lt;unix seconds&gt;,v1=&lt;hex&gt;</code>, where the value is the HMAC-SHA256 of <code>t + "." + raw request body</code> using your signing secret. Compare in constant time and reject timestamps more than five minutes old. The official clients include a <code>verifyWebhook</code> helper that does this.</p>
<h2>Clients</h2>
<p>JavaScript and Python clients (Apache-2.0) live in the repository under <code>packages/client-js</code> and <code>packages/client-python</code>, with a Google Sheets connector under <code>packages/connectors</code>.</p>
</body></html>`;
}

/** Serves the contract and the developer page. No key needed: they describe the API, they contain no data. */
export function registerDocs(app: Hono<{ Variables: { caller: string } }>, publicUrl: string | null) {
  const base = (c: { req: { url: string } }) => (publicUrl ?? new URL(c.req.url).origin).replace(/\/$/, "");
  app.get("/docs/openapi.json", (c) => c.json(dataApiSpec(base(c))));
  app.get("/docs", (c) => c.html(dataApiDocsHtml(base(c))));
}

/** The /v1 GET routes the spec promises, for the drift test. */
export function specPaths(): string[] {
  return Object.keys((dataApiSpec("http://x") as { paths: Record<string, unknown> }).paths);
}
