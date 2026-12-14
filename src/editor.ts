// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from "node:crypto";
import type { Db } from "./db";
import { normaliseKeyword } from "./keywords";
import { volumeCacheKey } from "./service";

export const EDITOR_TOKEN_PREFIX = "gve_";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export interface EditorToken {
  id: number;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** The one property this token may read, or null for all of the owner's properties. */
  propertyId: number | null;
}

/** What the editor panel on a site shows for one keyword. Read-only, never buys anything, and only ever the token owner's own data. */
export interface EditorInsights {
  keyword: string;
  volume: { value: number; difficulty: number | null; source: string; asOf: string; label: "measured" } | null;
  site: { impressions: number; clicks: number; position: number | null; pages: { page: string; impressions: number }[] } | null;
  /** Ranks on page one or two (positions 4 to 20) with real impressions: improving the ranking page is the cheapest win. */
  quickWin: boolean;
}

/**
 * Tokens for the editor panel in the WordPress plugin. They are deliberately much weaker than an API key: they can only read
 * insights for one keyword at a time, cannot reach a paid provider, and can be revoked without touching anything else.
 */
export class EditorService {
  constructor(private db: Db, private now: () => Date = () => new Date()) {}

  /** Returns null when propertyId is given but is not one of the caller's properties. */
  async create(caller: string, label: string, propertyId: number | null = null): Promise<{ token: string; id: number } | null> {
    if (propertyId !== null && (await this.db.query("SELECT 1 FROM properties WHERE id = $1 AND caller = $2", [propertyId, caller])).length === 0) return null;
    const token = EDITOR_TOKEN_PREFIX + randomBytes(24).toString("base64url");
    const rows = await this.db.query<{ id: string }>("INSERT INTO editor_tokens (caller, label, token_hash, property_id) VALUES ($1,$2,$3,$4) RETURNING id", [caller, label.slice(0, 80), hash(token), propertyId]);
    return { token, id: Number(rows[0]!.id) };
  }

  async list(caller: string): Promise<EditorToken[]> {
    const rows = await this.db.query<any>("SELECT id, label, created_at, last_used_at, property_id FROM editor_tokens WHERE caller = $1 AND revoked_at IS NULL ORDER BY id", [caller]);
    return rows.map((r) => ({ id: Number(r.id), label: r.label, createdAt: new Date(r.created_at).toISOString(), lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null, propertyId: r.property_id === null ? null : Number(r.property_id) }));
  }

  async revoke(caller: string, id: number): Promise<boolean> {
    const rows = await this.db.query("UPDATE editor_tokens SET revoked_at = now() WHERE caller = $1 AND id = $2 AND revoked_at IS NULL RETURNING id", [caller, id]);
    return rows.length > 0;
  }

  /** The owner (and the property limit, if any) of a valid, unrevoked token, or null. */
  async verify(token: string): Promise<{ caller: string; propertyId: number | null } | null> {
    if (!token.startsWith(EDITOR_TOKEN_PREFIX)) return null;
    const rows = await this.db.query<{ id: string; caller: string; property_id: string | null }>("SELECT id, caller, property_id FROM editor_tokens WHERE token_hash = $1 AND revoked_at IS NULL", [hash(token)]);
    if (!rows[0]) return null;
    await this.db.query("UPDATE editor_tokens SET last_used_at = $2 WHERE id = $1", [rows[0].id, this.now().toISOString()]);
    return { caller: rows[0].caller, propertyId: rows[0].property_id === null ? null : Number(rows[0].property_id) };
  }

  async insights(caller: string, keywordRaw: string, propertyId: number | null = null): Promise<EditorInsights> {
    const keyword = normaliseKeyword(keywordRaw);
    const out: EditorInsights = { keyword, volume: null, site: null, quickWin: false };
    if (!keyword) return out;

    const cached = await this.db.query<any>("SELECT search_volume, difficulty, source, fetched_at, ttl_days FROM keyword_cache WHERE cache_key = $1", [volumeCacheKey(2840, "en", keyword)]);
    const c = cached[0];
    if (c && c.search_volume !== null && new Date(c.fetched_at).getTime() + Number(c.ttl_days) * 86_400_000 > this.now().getTime()) {
      out.volume = { value: Number(c.search_volume), difficulty: c.difficulty === null ? null : Number(c.difficulty), source: c.source, asOf: new Date(c.fetched_at).toISOString(), label: "measured" };
    }

    const own = await this.db.query<any>(
      `SELECT SUM(q.impressions) AS impressions, SUM(q.clicks) AS clicks,
              CASE WHEN SUM(q.impressions) > 0 THEN SUM(q.position * q.impressions) / SUM(q.impressions) END AS position
       FROM site_queries q JOIN properties p ON p.id = q.property_id WHERE p.caller = $1 AND q.query = $2 AND ($3::bigint IS NULL OR p.id = $3)`,
      [caller, keyword, propertyId],
    );
    if (own[0] && own[0].impressions !== null) {
      const pages = await this.db.query<any>(
        `SELECT q.page, SUM(q.impressions) AS impressions FROM site_query_pages q JOIN properties p ON p.id = q.property_id
         WHERE p.caller = $1 AND q.query = $2 AND ($3::bigint IS NULL OR p.id = $3) GROUP BY q.page ORDER BY SUM(q.impressions) DESC, q.page LIMIT 3`,
        [caller, keyword, propertyId],
      );
      const position = own[0].position === null ? null : Math.round(Number(own[0].position) * 10) / 10;
      const impressions = Number(own[0].impressions);
      out.site = { impressions, clicks: Number(own[0].clicks), position, pages: pages.map((p) => ({ page: p.page, impressions: Number(p.impressions) })) };
      out.quickWin = position !== null && position >= 4 && position <= 20 && impressions >= 10;
    }
    return out;
  }
}
