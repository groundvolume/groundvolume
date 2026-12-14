// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db } from "../db";
import type { HttpGet } from "../net";

/** Fixed id so WordPress shows one "Groundvolume" entry in the user's application passwords, not one per attempt. */
export const WP_APP_ID = "5f0d3c2a-7a4e-4b8e-9a53-9c1b6f1e7d10";
const PER_PAGE = 100;
type RouteStyle = "wp-json" | "rest_route";
const MAX_PAGES = 200; // 20,000 posts per site per sync; a larger site needs a deliberate limit raise

export class WordPressSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WordPressSyncError";
  }
}

/** Normalises what a user typed into a site root such as https://blog.example.com (no trailing slash, no path beyond a subdirectory install). */
export function normaliseSiteUrl(raw: string): string {
  const u = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
  u.hash = "";
  u.search = "";
  return u.toString().replace(/\/+$/, "");
}

/**
 * The page on the user's own WordPress site where they approve access (a WordPress core feature: Application Passwords).
 * WordPress sends the browser back to success_url with the new password, which only Groundvolume's callback receives.
 */
export function authorizeUrl(siteUrl: string, successUrl: string, rejectUrl: string): string {
  const q = new URLSearchParams({ app_name: "Groundvolume", app_id: WP_APP_ID, success_url: successUrl, reject_url: rejectUrl });
  return `${siteUrl}/wp-admin/authorize-application.php?${q.toString()}`;
}

const item = z.object({
  id: z.number().int(),
  url: z.string(),
  title: z.string().default(""),
  type: z.string().default("post"),
  status: z.string().default("publish"),
  modified_gmt: z.string().nullable().default(null),
  word_count: z.number().int().nonnegative().default(0),
  seo: z
    .object({
      plugin: z.string().nullable().default(null),
      focus_keyword: z.string().nullable().default(null),
      title: z.string().nullable().default(null),
      description: z.string().nullable().default(null),
      score: z.number().int().nullable().default(null),
    })
    .default({ plugin: null, focus_keyword: null, title: null, description: null, score: null }),
});
const page = z.object({
  total_pages: z.number().int().nonnegative(),
  items: z.array(item),
});
export type WpItem = z.infer<typeof item>;

export interface WpSyncResult {
  pages: number;
  withFocusKeyword: number;
  seoPlugins: string[];
}

export class WordPressConnector {
  constructor(private readonly db: Db, private readonly get: HttpGet) {}

  /**
   * The same REST route can be reached two ways: /wp-json/... (needs pretty permalinks) and /?rest_route=... (works with any
   * permalink setting). Sites that put another app in front of WordPress, such as a Next.js frontend, answer only one of them,
   * so both are tried and the one that works is reused for the rest of the sync.
   */
  private urlFor(style: RouteStyle, siteUrl: string, n: number): string {
    const q = `page=${n}&per_page=${PER_PAGE}`;
    return style === "wp-json" ? `${siteUrl}/wp-json/groundvolume/v1/export?${q}` : `${siteUrl}/?rest_route=${encodeURIComponent("/groundvolume/v1/export")}&${q}`;
  }

  private async fetchPage(siteUrl: string, auth: string, n: number, preferred: RouteStyle | null): Promise<{ data: z.infer<typeof page>; style: RouteStyle }> {
    const styles: RouteStyle[] = preferred ? [preferred] : ["wp-json", "rest_route"];
    let firstProblem: WordPressSyncError | null = null;
    for (const style of styles) {
      let res;
      try {
        res = await this.get(this.urlFor(style, siteUrl, n), { Authorization: `Basic ${Buffer.from(auth).toString("base64")}` });
      } catch (e) {
        throw new WordPressSyncError(`could not reach the site: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (res.status === 401 || res.status === 403) throw new WordPressSyncError("the site rejected the saved credentials (the application password may have been revoked). Reconnect the site.");
      let problem: WordPressSyncError | null = null;
      if (res.status === 404) problem = new WordPressSyncError("the Groundvolume Connect plugin was not found on the site. Install and activate it, then sync again.");
      else if (res.status >= 300 && res.status < 400) problem = new WordPressSyncError(`the site redirected the request${res.location ? ` to ${res.location}` : ""}. Redirects are not followed, so connect the site using the final address (check http vs https and www vs non-www).`);
      else if (res.status !== 200) problem = new WordPressSyncError(`the site answered HTTP ${res.status}`);
      else {
        let json: unknown;
        try {
          json = JSON.parse(res.body);
        } catch {
          problem = new WordPressSyncError("the site did not return JSON (a security plugin or a redirect may be in the way)");
        }
        if (!problem) {
          const parsed = page.safeParse(json);
          if (!parsed.success) throw new WordPressSyncError("the site returned an unexpected format; update the Groundvolume Connect plugin");
          return { data: parsed.data, style };
        }
      }
      firstProblem ??= problem;
    }
    throw firstProblem ?? new WordPressSyncError("the site did not answer");
  }

  /** Pulls every published item and replaces what was stored for this connection. Nothing is changed unless the whole pull succeeds. */
  async sync(connectionId: number, caller: string, siteUrl: string, auth: string): Promise<WpSyncResult> {
    const token = randomUUID();
    const items: WpItem[] = [];
    let total = 1;
    let style: RouteStyle | null = null;
    for (let n = 1; n <= total && n <= MAX_PAGES; n++) {
      const got = await this.fetchPage(siteUrl, auth, n, style);
      style = got.style;
      total = got.data.total_pages;
      items.push(...got.data.items);
    }
    const CHUNK = 200;
    for (let i = 0; i < items.length; i += CHUNK) {
      const slice = items.slice(i, i + CHUNK);
      const params: unknown[] = [];
      const values = slice.map((it, j) => {
        const o = j * 15;
        params.push(connectionId, caller, it.id, it.url, it.title, it.type, it.status, it.modified_gmt, it.word_count, it.seo.plugin, it.seo.focus_keyword, it.seo.title, it.seo.description, it.seo.score, token);
        return `($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},$${o + 8},$${o + 9},$${o + 10},$${o + 11},$${o + 12},$${o + 13},$${o + 14},$${o + 15})`;
      });
      await this.db.query(
        `INSERT INTO site_pages (connection_id, caller, wp_id, url, title, post_type, status, modified_at, word_count, seo_plugin, focus_keyword, seo_title, seo_description, seo_score, sync_token)
         VALUES ${values.join(",")}
         ON CONFLICT (connection_id, wp_id) DO UPDATE SET url = EXCLUDED.url, title = EXCLUDED.title, post_type = EXCLUDED.post_type, status = EXCLUDED.status,
           modified_at = EXCLUDED.modified_at, word_count = EXCLUDED.word_count, seo_plugin = EXCLUDED.seo_plugin, focus_keyword = EXCLUDED.focus_keyword,
           seo_title = EXCLUDED.seo_title, seo_description = EXCLUDED.seo_description,
           seo_score = COALESCE(EXCLUDED.seo_score, site_pages.seo_score), sync_token = EXCLUDED.sync_token, synced_at = now()`,
        params,
      );
    }
    // Items no longer on the site (deleted or unpublished) are removed, but only after a complete pull.
    await this.db.query("DELETE FROM site_pages WHERE connection_id = $1 AND sync_token IS DISTINCT FROM $2", [connectionId, token]);
    return {
      pages: items.length,
      withFocusKeyword: items.filter((i) => i.seo.focus_keyword).length,
      seoPlugins: [...new Set(items.map((i) => i.seo.plugin).filter((p): p is string => !!p))],
    };
  }
}

export const newPairingState = () => `${randomUUID()}${randomUUID()}`.replace(/-/g, "");
