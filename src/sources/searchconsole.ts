// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createSign } from "node:crypto";
import { ProviderAuthError, ProviderError } from "../providers/types";
import type { SiteQueryPageRow, SiteQueryRow, SiteQuerySource } from "./types";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API_BASE = "https://www.googleapis.com/webmasters/v3";
const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const PAGE_SIZE = 25_000;
/** Hard stop so a runaway property cannot loop forever. 40 pages = 1,000,000 queries. */
const MAX_PAGES = 40;
/** Query-by-page data is much bigger than query data; this keeps one sync bounded (4 requests of 25,000 rows). */
const MAX_PAGE_DIMENSION_REQUESTS = 4;

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

/**
 * Accepts the service-account JSON as raw JSON or base64 of it (easier to paste into an env var).
 * Throws a clear error instead of returning a half-working credential.
 */
export function parseServiceAccount(raw: string | undefined | null): ServiceAccountKey | null {
  if (!raw || !raw.trim()) return null;
  let text = raw.trim();
  if (!text.startsWith("{")) {
    try {
      text = Buffer.from(text, "base64").toString("utf8");
    } catch {
      throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is neither JSON nor base64 JSON");
    }
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON");
  }
  if (typeof parsed?.client_email !== "string" || typeof parsed?.private_key !== "string") {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON must contain client_email and private_key");
  }
  // Env vars often carry the key with literal backslash-n instead of real line breaks.
  const private_key = parsed.private_key.split(String.fromCharCode(92) + "n").join("\n");
  return { client_email: parsed.client_email, private_key };
}

const b64url = (input: Buffer | string) =>
  Buffer.from(input).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

export interface SearchConsoleConfig {
  key: ServiceAccountKey;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

/**
 * Search Console query data for sites you own, read with a service account.
 * The service account's email must be added as a user on each property in Search Console.
 * No OAuth consent screen or app verification is involved.
 */
export class SearchConsoleSource implements SiteQuerySource {
  readonly name = "gsc";
  private token: { value: string; expiresAt: number } | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  constructor(private cfg: SearchConsoleConfig) {
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.now = cfg.now ?? (() => new Date());
    this.timeoutMs = cfg.timeoutMs ?? 30_000;
  }

  private signJwt(): string {
    const iat = Math.floor(this.now().getTime() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(JSON.stringify({ iss: this.cfg.key.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }));
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${claims}`);
    let signature: Buffer;
    try {
      signature = signer.sign(this.cfg.key.private_key);
    } catch (e) {
      throw new ProviderAuthError(this.name, `service account private key is unusable: ${e instanceof Error ? e.message : String(e)}`);
    }
    return `${header}.${claims}.${b64url(signature)}`;
  }

  private async accessToken(): Promise<string> {
    const nowMs = this.now().getTime();
    if (this.token && this.token.expiresAt - 60_000 > nowMs) return this.token.value;
    const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: this.signJwt() });
    let res: Response;
    try {
      res = await this.fetchImpl(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new ProviderError(this.name, `token request failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (res.status === 400 || res.status === 401) {
      throw new ProviderAuthError(this.name, `Google rejected the service account (HTTP ${res.status})`);
    }
    if (!res.ok) throw new ProviderError(this.name, `token endpoint HTTP ${res.status}`, res.status);
    const json: any = await res.json();
    if (typeof json?.access_token !== "string") throw new ProviderError(this.name, "token response had no access_token");
    this.token = { value: json.access_token, expiresAt: nowMs + (Number(json.expires_in) || 3600) * 1000 };
    return this.token.value;
  }

  /** Pages through searchAnalytics for the given dimensions. Throws the same clear errors whichever dimensions are asked for. */
  private async search(siteUrl: string, window: { startDate: string; endDate: string }, dimensions: string[], maxRequests: number): Promise<any[]> {
    const token = await this.accessToken();
    const rows: any[] = [];
    for (let page = 0; page < maxRequests; page++) {
      let res: Response;
      try {
        res = await this.fetchImpl(`${API_BASE}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ startDate: window.startDate, endDate: window.endDate, dimensions, rowLimit: PAGE_SIZE, startRow: page * PAGE_SIZE }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        throw new ProviderError(this.name, `network error: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (res.status === 401) throw new ProviderAuthError(this.name, "Search Console rejected the access token");
      if (res.status === 403) {
        throw new ProviderAuthError(this.name, `no access to ${siteUrl}: add ${this.cfg.key.client_email} as a user on this property in Search Console`);
      }
      if (res.status === 404) throw new ProviderError(this.name, `property not found: ${siteUrl}`, 404);
      if (!res.ok) throw new ProviderError(this.name, `HTTP ${res.status}`, res.status);
      const json: any = await res.json();
      const batch: any[] = Array.isArray(json?.rows) ? json.rows : [];
      rows.push(...batch);
      if (batch.length < PAGE_SIZE) break;
    }
    return rows;
  }

  async fetchQueries(siteUrl: string, window: { startDate: string; endDate: string }): Promise<SiteQueryRow[]> {
    const raw = await this.search(siteUrl, window, ["query"], MAX_PAGES);
    const rows: SiteQueryRow[] = [];
    for (const r of raw) {
      const q = r?.keys?.[0];
      if (typeof q !== "string") continue;
      rows.push({ query: q, impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0, position: typeof r.position === "number" ? r.position : null });
    }
    return rows;
  }

  async fetchQueryPages(siteUrl: string, window: { startDate: string; endDate: string }): Promise<SiteQueryPageRow[]> {
    const raw = await this.search(siteUrl, window, ["query", "page"], MAX_PAGE_DIMENSION_REQUESTS);
    const rows: SiteQueryPageRow[] = [];
    for (const r of raw) {
      const q = r?.keys?.[0];
      const p = r?.keys?.[1];
      if (typeof q !== "string" || typeof p !== "string") continue;
      rows.push({ query: q, page: p, impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0, position: typeof r.position === "number" ? r.position : null });
    }
    return rows;
  }
}
