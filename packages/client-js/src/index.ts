// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: Apache-2.0

/** Client for the Groundvolume data API. No dependencies: it uses `fetch` and Web Crypto, so it runs in Node 18+, Deno, Bun and browsers. */

export type Label = "measured" | "modelled" | "estimated";

export interface Site {
  id: number;
  site: string;
  sources: string[];
  sync: { source: string; status: string; message: string | null; rows: number; syncedAt: string }[];
}
export interface QueryRow {
  query: string;
  source: string;
  impressions: number;
  clicks: number;
  ctr: number;
  position: number | null;
  page: string | null;
  periodStart: string;
  periodEnd: string;
}
export interface PageRow {
  page: string;
  impressions: number;
  clicks: number;
  ctr: number;
  position: number | null;
  queries: number;
  topQueries: { query: string; impressions: number }[];
}
export interface QuickWin {
  query: string;
  page: string | null;
  impressions: number;
  clicks: number;
  position: number;
  upside: number;
}
export type SuggestionType = "low_click_rate" | "cannibalisation" | "quick_win" | "content_gap" | "ai_gap";
export interface Suggestion {
  id: string;
  type: SuggestionType;
  priority: number;
  target: { page: string | null; query: string | null };
  evidence: Record<string, unknown>;
  suggestion: string;
  asOf: string;
}
export interface Report {
  asOf: string;
  summary: { site: string; sources: string[]; periodStart: string | null; periodEnd: string | null; queries: number; impressions: number; clicks: number; clickRate: number; averagePosition: number | null; label: Label };
  visibilityWithoutClicks: Record<string, unknown>[];
  quickWins: QuickWin[];
  cannibalisation: Record<string, unknown>[];
  contentGaps: Record<string, unknown>[] | null;
  aiVisibility: Record<string, unknown> | null;
  notes: string[];
}
export interface Project {
  id: number;
  name: string;
  site: string | null;
  summary: string;
  topics: unknown[];
  competitors: unknown[];
  status: "draft" | "confirmed";
  pages_read: number;
}
export interface Opportunity {
  phrase: string;
  intent: string;
  gap: "uncovered" | "thin" | "covered";
  volume: number | null;
  difficulty: number | null;
  volumeSource: string | null;
  volumeAsOf: string | null;
  siteImpressions: number | null;
  siteClicks: number | null;
  sitePosition: number | null;
  sitePage: string | null;
  score: number;
}

export interface QueryParams {
  minImpressions?: number;
  positionMin?: number;
  positionMax?: number;
  q?: string;
  sort?: "impressions" | "clicks" | "position";
  order?: "asc" | "desc";
  limit?: number;
  cursor?: string;
}

export class GroundvolumeError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when the server could not be reached. */
    readonly status: number,
    /** The API's error code, for example `insufficient_scope` or `rate_limited`. */
    readonly code: string,
    /** Seconds to wait before retrying, when the server said so (status 429). */
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "GroundvolumeError";
  }
}

export interface ClientOptions {
  /** A data key (gvk_...) or an account key (gv_...). */
  apiKey: string;
  /** The address of YOUR OWN Groundvolume server, for example https://groundvolume.example.com. There is no default: there is no shared service. */
  baseUrl: string;
  /** Supply your own `fetch` (tests, proxies, older runtimes). */
  fetch?: typeof fetch;
  /** Retry a 429 up to this many times, waiting as long as Retry-After asks (at most 60 seconds each). Default 2. */
  maxRetries?: number;
}

type Query = Record<string, string | number | boolean | string[] | undefined>;

export class Groundvolume {
  private readonly key: string;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly etags = new Map<string, { etag: string; body: unknown }>();

  constructor(o: ClientOptions) {
    if (!o.apiKey) throw new Error("apiKey is required");
    this.key = o.apiKey;
    if (!o.baseUrl) throw new Error("baseUrl is required: the address of your own Groundvolume server");
    this.base = o.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = o.fetch ?? fetch;
    this.maxRetries = o.maxRetries ?? 2;
  }

  private url(path: string, query: Query = {}): string {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const x of v) p.append(k, x);
      else p.set(k, String(v));
    }
    const qs = p.toString();
    return `${this.base}${path}${qs ? `?${qs}` : ""}`;
  }

  private async raw(path: string, query: Query = {}): Promise<Response> {
    const url = this.url(path, query);
    for (let attempt = 0; ; attempt++) {
      const cached = this.etags.get(url);
      let res: Response;
      try {
        res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.key}`, Accept: "application/json, text/csv, text/markdown", ...(cached ? { "If-None-Match": cached.etag } : {}) } });
      } catch (e) {
        throw new GroundvolumeError(`could not reach Groundvolume: ${e instanceof Error ? e.message : String(e)}`, 0, "network_error");
      }
      if (res.status === 429 && attempt < this.maxRetries) {
        const wait = Math.min(Math.max(Number(res.headers.get("retry-after")) || 1, 1), 60);
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      if (!res.ok && res.status !== 304) {
        let code = "error";
        let message = `HTTP ${res.status}`;
        try {
          const j = (await res.json()) as { error?: string; message?: string };
          code = j.error ?? code;
          message = j.message ?? j.error ?? message;
        } catch {
          // not JSON; keep the status text
        }
        const retry = Number(res.headers.get("retry-after"));
        throw new GroundvolumeError(message, res.status, code, Number.isFinite(retry) && retry > 0 ? retry : null);
      }
      return res;
    }
  }

  /** GET and parse JSON. Repeat calls send If-None-Match, and a 304 returns the previous body. */
  private async json<T>(path: string, query: Query = {}): Promise<T> {
    const url = this.url(path, query);
    const res = await this.raw(path, query);
    if (res.status === 304) {
      const hit = this.etags.get(url);
      if (hit) return hit.body as T;
    }
    const body = (await res.json()) as T;
    const etag = res.headers.get("etag");
    if (etag) this.etags.set(url, { etag, body });
    return body;
  }

  private async text(path: string, query: Query = {}): Promise<string> {
    return (await this.raw(path, query)).text();
  }

  private qs(p: QueryParams = {}): Query {
    return { min_impressions: p.minImpressions, position_min: p.positionMin, position_max: p.positionMax, q: p.q, sort: p.sort, order: p.order, limit: p.limit, cursor: p.cursor };
  }

  readonly sites = {
    list: async (): Promise<Site[]> => (await this.json<{ sites: Site[] }>("/v1/sites")).sites,
    queries: (id: number, p: QueryParams = {}) => this.json<{ label: Label; queries: QueryRow[]; next_cursor: string | null }>(`/v1/sites/${id}/queries`, this.qs(p)),
    /** Every matching query, fetched page by page. */
    allQueries: (id: number, p: Omit<QueryParams, "cursor"> = {}) => this.paginate<QueryRow>(`/v1/sites/${id}/queries`, this.qs(p), "queries"),
    queriesCsv: (id: number, p: QueryParams = {}) => this.text(`/v1/sites/${id}/queries`, { ...this.qs(p), format: "csv" }),
    pages: (id: number, p: { minImpressions?: number; q?: string; sort?: "impressions" | "clicks" | "queries"; limit?: number; cursor?: string } = {}) =>
      this.json<{ label: Label; pages: PageRow[]; next_cursor: string | null }>(`/v1/sites/${id}/pages`, { min_impressions: p.minImpressions, q: p.q, sort: p.sort, limit: p.limit, cursor: p.cursor }),
    quickWins: async (id: number, p: { limit?: number; minImpressions?: number } = {}): Promise<QuickWin[]> => (await this.json<{ quick_wins: QuickWin[] }>(`/v1/sites/${id}/quick-wins`, { limit: p.limit, min_impressions: p.minImpressions })).quick_wins,
    report: (id: number) => this.json<Report>(`/v1/sites/${id}/report`),
    reportMarkdown: (id: number) => this.text(`/v1/sites/${id}/report`, { format: "md" }),
    suggestions: async (id: number, p: { minPriority?: number } = {}): Promise<Suggestion[]> => (await this.json<{ suggestions: Suggestion[] }>(`/v1/sites/${id}/suggestions`, { min_priority: p.minPriority })).suggestions,
  };

  readonly projects = {
    list: async (): Promise<Project[]> => (await this.json<{ projects: Project[] }>("/v1/projects")).projects,
    opportunities: async (id: number, p: { limit?: number; minRelevance?: number; intent?: string } = {}): Promise<Opportunity[]> =>
      (await this.json<{ opportunities: Opportunity[] }>(`/v1/projects/${id}/opportunities`, { limit: p.limit, min_relevance: p.minRelevance, intent: p.intent })).opportunities,
    aiVisibility: (id: number, p: { days?: number } = {}) => this.json<Record<string, unknown>>(`/v1/projects/${id}/ai-visibility`, { days: p.days }),
  };

  readonly keywords = {
    /** Cached volumes and your own site's signals. Free: this never buys a volume. */
    get: (keywords: string[], p: { locationCode?: number; languageCode?: string } = {}) =>
      this.json<{ results: Record<string, unknown>[]; summary: Record<string, unknown> }>("/v1/keywords", { keyword: keywords, location_code: p.locationCode, language_code: p.languageCode }),
  };

  private async *paginate<T>(path: string, query: Query, field: string): AsyncGenerator<T> {
    let cursor: string | null | undefined = undefined;
    do {
      const page: Record<string, unknown> = await this.json<Record<string, unknown>>(path, { ...query, cursor });
      for (const row of (page[field] as T[]) ?? []) yield row;
      cursor = (page.next_cursor as string | null) ?? null;
    } while (cursor);
  }

  /**
   * Checks a webhook delivery: the signature header, the raw request body (exactly as received) and your signing secret.
   * Returns true only for a genuine, recent delivery. Use the raw body, not a re-serialised copy of it.
   */
  static async verifyWebhook(o: { secret: string; body: string; signature: string | null | undefined; toleranceSeconds?: number; now?: () => number }): Promise<boolean> {
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(o.signature ?? "");
    if (!m) return false;
    const t = Number(m[1]);
    const now = (o.now?.() ?? Date.now()) / 1000;
    if (Math.abs(now - t) > (o.toleranceSeconds ?? 300)) return false;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode(o.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${o.body}`)));
    const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
    let diff = hex.length ^ m[2]!.length;
    for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ (m[2]!.charCodeAt(i) || 0);
    return diff === 0;
  }
}
