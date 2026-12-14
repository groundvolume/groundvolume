// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { normaliseSecret } from "../secrets";
import {
  type KeywordVolume,
  type KeywordVolumeProvider,
  type KeywordVolumeRequest,
  type KeywordVolumeResult,
  ProviderAuthError,
  ProviderError,
} from "./types";

const DEFAULT_BASE = "https://api.dataforseo.com/v3";

/**
 * Flat price of one live Google Ads search-volume request, whatever it carries
 * (up to 1,000 keywords). Vendor pricing page; re-verify against the ledger.
 * Sending one keyword per request pays the full price every time, so the
 * router always batches.
 */
export const LIVE_REQUEST_COST_USD = 0.09;

export interface DataForSeoConfig {
  login: string;
  password: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class DataForSeoProvider implements KeywordVolumeProvider {
  readonly name = "dataforseo";
  readonly source = "dataforseo:google_ads:live";
  readonly label = "measured" as const;
  readonly licenceClass = "commercial-ok" as const;
  readonly maxKeywordsPerRequest = 1000;

  private readonly auth: string;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(cfg: DataForSeoConfig) {
    const login = normaliseSecret(cfg.login);
    const password = normaliseSecret(cfg.password);
    if (!login || !password) throw new ProviderAuthError(this.name, "DataForSEO login/password are not set");
    this.auth = Buffer.from(`${login}:${password}`).toString("base64");
    this.base = cfg.baseUrl ?? DEFAULT_BASE;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.timeoutMs = cfg.timeoutMs ?? 30_000;
  }

  estimateCostUsd(_keywordCount: number): number {
    return LIVE_REQUEST_COST_USD;
  }

  private async post(path: string, body: unknown): Promise<any> {
    return this.request("POST", path, body);
  }

  private async request(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers: { Authorization: `Basic ${this.auth}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new ProviderError(this.name, `network error: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new ProviderAuthError(this.name, `DataForSEO rejected the credentials (HTTP ${res.status})`);
    }
    if (!res.ok) throw new ProviderError(this.name, `HTTP ${res.status}`, res.status);
    const json: any = await res.json();
    const code = json?.status_code;
    if (code === 40100 || code === 40101 || code === 40102) {
      throw new ProviderAuthError(this.name, `DataForSEO auth error ${code}: ${json?.status_message ?? ""}`);
    }
    return json;
  }

  /** Free endpoint. Used for health checks and to read the prepaid balance. */
  async balance(): Promise<{ balanceUsd: number | null }> {
    const json = await this.request("GET", "/appendix/user_data");
    const money = json?.tasks?.[0]?.result?.[0]?.money;
    const balance = typeof money?.balance === "number" ? money.balance : null;
    return { balanceUsd: balance };
  }

  async fetchKeywordVolume(req: KeywordVolumeRequest): Promise<KeywordVolumeResult> {
    if (req.keywords.length === 0) return { items: [], costUsd: 0 };
    if (req.keywords.length > this.maxKeywordsPerRequest) {
      throw new ProviderError(this.name, `max ${this.maxKeywordsPerRequest} keywords per request`);
    }
    const json = await this.post("/keywords_data/google_ads/search_volume/live", [
      { keywords: req.keywords, location_code: req.locationCode, language_code: req.languageCode },
    ]);
    const task = json?.tasks?.[0];
    if (!task || task.status_code !== 20000) {
      throw new ProviderError(this.name, `task failed: ${task?.status_code ?? "?"} ${task?.status_message ?? ""}`);
    }
    const byKeyword = new Map<string, KeywordVolume>();
    for (const r of (task.result ?? []) as any[]) {
      if (!r?.keyword) continue;
      byKeyword.set(String(r.keyword).toLowerCase(), {
        keyword: String(r.keyword),
        searchVolume: typeof r.search_volume === "number" ? r.search_volume : null,
        cpc: typeof r.cpc === "number" ? r.cpc : null,
        competitionIndex: typeof r.competition_index === "number" ? r.competition_index : null,
        monthly: Array.isArray(r.monthly_searches)
          ? r.monthly_searches.map((m: any) => ({
              year: Number(m.year),
              month: Number(m.month),
              searchVolume: typeof m.search_volume === "number" ? m.search_volume : null,
            }))
          : [],
      });
    }
    // Keywords the provider did not return are "no data", still an answer we paid for.
    const items = req.keywords.map(
      (k) => byKeyword.get(k.toLowerCase()) ?? { keyword: k, searchVolume: null, cpc: null, competitionIndex: null, monthly: [] },
    );
    const cost = typeof task.cost === "number" ? task.cost : LIVE_REQUEST_COST_USD;
    return { items, costUsd: cost };
  }
}
