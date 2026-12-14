// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from "node:crypto";
import type { Db } from "./db";

export const SCOPED_KEY_PREFIX = "gvk_";
export const SCOPES = ["sites:read", "search:read", "keywords:read", "ai:read", "reports:read"] as const;
export type Scope = (typeof SCOPES)[number];

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/** Who is calling the data API, and what they may read. A full `gv_` key is the same thing with every scope and no limit. */
export interface Principal {
  caller: string;
  /** Used for rate limiting: the scoped key's id, or the account for a full key. */
  rateKey: string;
  scopes: ReadonlySet<string>;
  /** Limited to one Search Console / Bing property, or null. */
  propertyId: number | null;
  /** Limited to one project (connected site), or null. */
  connectionId: number | null;
}

export const fullAccess = (caller: string): Principal => ({ caller, rateKey: `caller:${caller}`, scopes: new Set(SCOPES), propertyId: null, connectionId: null });

export interface ScopedKey {
  id: number;
  label: string;
  scopes: string[];
  propertyId: number | null;
  connectionId: number | null;
  expiresAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface NewScopedKey {
  label: string;
  scopes: Scope[];
  propertyId?: number | null;
  connectionId?: number | null;
  expiresAt?: Date | null;
}

export class ApiKeyLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiKeyLimitError";
  }
}

/**
 * Read-only keys for other tools. Weaker than the account key on purpose: they only reach the data API, only the scopes they
 * were given, optionally only one site or project, and they can expire or be revoked without touching anything else.
 */
export class ApiKeyService {
  constructor(private db: Db, private now: () => Date = () => new Date()) {}

  async create(caller: string, k: NewScopedKey): Promise<{ id: number; token: string }> {
    if (k.propertyId && k.connectionId) throw new ApiKeyLimitError("limit a key to one site or one project, not both");
    if (k.propertyId && (await this.db.query("SELECT 1 FROM properties WHERE id = $1 AND caller = $2", [k.propertyId, caller])).length === 0) throw new ApiKeyLimitError("that site is not one of yours");
    if (k.connectionId && (await this.db.query("SELECT 1 FROM connections WHERE id = $1 AND caller = $2", [k.connectionId, caller])).length === 0) throw new ApiKeyLimitError("that project is not one of yours");
    const token = SCOPED_KEY_PREFIX + randomBytes(24).toString("base64url");
    const rows = await this.db.query<{ id: string }>(
      "INSERT INTO api_keys (caller, label, token_hash, scopes, property_id, connection_id, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
      [caller, k.label.slice(0, 80), hash(token), k.scopes, k.propertyId ?? null, k.connectionId ?? null, k.expiresAt ? k.expiresAt.toISOString() : null],
    );
    return { id: Number(rows[0]!.id), token };
  }

  async list(caller: string): Promise<ScopedKey[]> {
    const rows = await this.db.query<any>("SELECT id, label, scopes, property_id, connection_id, expires_at, created_at, last_used_at FROM api_keys WHERE caller = $1 AND revoked_at IS NULL ORDER BY id", [caller]);
    return rows.map((r) => ({
      id: Number(r.id),
      label: r.label,
      scopes: r.scopes,
      propertyId: r.property_id === null ? null : Number(r.property_id),
      connectionId: r.connection_id === null ? null : Number(r.connection_id),
      expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
      lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
    }));
  }

  async revoke(caller: string, id: number): Promise<boolean> {
    return (await this.db.query("UPDATE api_keys SET revoked_at = now() WHERE caller = $1 AND id = $2 AND revoked_at IS NULL RETURNING id", [caller, id])).length > 0;
  }

  /** The principal behind a valid, unrevoked, unexpired key, or null. */
  async verify(token: string): Promise<Principal | null> {
    if (!token.startsWith(SCOPED_KEY_PREFIX)) return null;
    const rows = await this.db.query<any>("SELECT id, caller, scopes, property_id, connection_id, expires_at FROM api_keys WHERE token_hash = $1 AND revoked_at IS NULL", [hash(token)]);
    const r = rows[0];
    if (!r) return null;
    const now = this.now();
    if (r.expires_at && new Date(r.expires_at).getTime() <= now.getTime()) return null;
    await this.db.query("UPDATE api_keys SET last_used_at = $2 WHERE id = $1", [r.id, now.toISOString()]);
    return {
      caller: r.caller,
      rateKey: `key:${r.id}`,
      scopes: new Set<string>(r.scopes),
      propertyId: r.property_id === null ? null : Number(r.property_id),
      connectionId: r.connection_id === null ? null : Number(r.connection_id),
    };
  }
}
