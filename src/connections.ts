// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import type { Db } from "./db";
import type { Vault } from "./vault";

/** What kinds of source can be connected. Each kind states exactly what it reads, shown to the user before they agree. */
export const CONNECTOR_KINDS = {
  wordpress: {
    title: "WordPress site",
    scopes: ["read:posts", "read:seo-meta"],
    consent: "Groundvolume will read this site's published posts, pages and the SEO fields saved by your SEO plugin (focus keyword, title, description, score). It cannot change anything on the site.",
  },
  search_console: {
    title: "Google Search Console",
    scopes: ["read:search-analytics"],
    consent: "Groundvolume will read the search queries, impressions, clicks and positions for the properties you choose. It cannot change anything in Search Console.",
  },
  bing_webmaster: {
    title: "Bing Webmaster Tools",
    scopes: ["read:search-analytics"],
    consent: "Groundvolume will read your own site's query statistics from Bing Webmaster Tools. It cannot change anything there.",
  },
  app: {
    title: "App or service",
    scopes: ["receive:events"],
    consent: "This app may send Groundvolume keyword and SEO events through the SDK. Groundvolume stores only what the app sends.",
  },
  assistant: {
    title: "AI assistant (MCP / API)",
    scopes: ["query:groundvolume"],
    consent: "This assistant may query your Groundvolume data using your API key. You can revoke the key at any time.",
  },
} as const;
export type ConnectorKind = keyof typeof CONNECTOR_KINDS;
export const isConnectorKind = (k: string): k is ConnectorKind => Object.hasOwn(CONNECTOR_KINDS, k);

export class VaultMissingError extends Error {
  constructor() {
    super("ENCRYPTION_KEY is not set, so credentials cannot be stored. Set it before creating connections.");
    this.name = "VaultMissingError";
  }
}

export interface Connection {
  id: number;
  kind: ConnectorKind;
  label: string;
  siteUrl: string | null;
  status: string;
  scopes: string[];
  consentedAt: string;
  lastSyncAt: string | null;
  lastStatus: string | null;
  lastMessage: string | null;
}

interface Row {
  id: string;
  kind: ConnectorKind;
  label: string;
  site_url: string | null;
  status: string;
  scopes: string[];
  consented_at: string;
  last_sync_at: string | null;
  last_status: string | null;
  last_message: string | null;
}
const COLS = "id, kind, label, site_url, status, scopes, consented_at, last_sync_at, last_status, last_message";
const iso = (v: string | Date) => new Date(v).toISOString();
const toConnection = (r: Row): Connection => ({
  id: Number(r.id),
  kind: r.kind,
  label: r.label,
  siteUrl: r.site_url,
  status: r.status,
  scopes: r.scopes,
  consentedAt: iso(r.consented_at),
  lastSyncAt: r.last_sync_at ? iso(r.last_sync_at) : null,
  lastStatus: r.last_status,
  lastMessage: r.last_message,
});

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
const PAIRING_MINUTES = 60;

export class ConnectionService {
  constructor(private readonly db: Db, private readonly vault: Vault | null) {}

  /**
   * Records the user's consent and stores the credential (if any) encrypted. The consent text shown is the one saved,
   * so what the user agreed to can always be reconstructed.
   */
  async create(caller: string, input: { kind: ConnectorKind; label: string; siteUrl?: string; secret?: string }): Promise<Connection> {
    const def = CONNECTOR_KINDS[input.kind];
    if (input.secret && !this.vault) throw new VaultMissingError();
    const sealed = input.secret && this.vault ? this.vault.seal(input.secret) : null;
    const rows = await this.db.query<Row>(
      `INSERT INTO connections (caller, kind, label, site_url, status, secret_enc, scopes, consent_text)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${COLS}`,
      [caller, input.kind, input.label.trim(), input.siteUrl ?? null, "pending", sealed, [...def.scopes], def.consent],
    );
    const c = toConnection(rows[0]!);
    await this.event(caller, c.id, "connected", `${def.title}: ${c.label}`);
    return c;
  }

  async list(caller: string): Promise<Connection[]> {
    return (await this.db.query<Row>(`SELECT ${COLS} FROM connections WHERE caller = $1 ORDER BY id`, [caller])).map(toConnection);
  }


  /** Remembers a one-time state while the user approves access on their own site. Only its hash is stored. */
  async startPairing(caller: string, id: number, state: string): Promise<boolean> {
    const rows = await this.db.query(
      "UPDATE connections SET pair_state_hash = $3, pair_expires_at = now() + ($4 || ' minutes')::interval WHERE id = $1 AND caller = $2 RETURNING id",
      [id, caller, sha256(state), String(PAIRING_MINUTES)],
    );
    return rows.length > 0;
  }

  /** Called when the site sends the browser back with a credential. The state is single-use and expires. */
  async completePairing(state: string, secret: string): Promise<{ caller: string; id: number } | null> {
    if (!this.vault) throw new VaultMissingError();
    const rows = await this.db.query<{ id: string; caller: string }>(
      "UPDATE connections SET secret_enc = $2, pair_state_hash = NULL, pair_expires_at = NULL, status = 'pending', last_message = 'Approved on the site. First sync pending.' WHERE pair_state_hash = $1 AND pair_expires_at > now() RETURNING id, caller",
      [sha256(state), this.vault.seal(secret)],
    );
    const r = rows[0];
    if (!r) return null;
    await this.event(r.caller, Number(r.id), "paired", "access approved on the site");
    return { caller: r.caller, id: Number(r.id) };
  }

  /** What the sync worker needs for one connection. */
  async syncTarget(caller: string, id: number): Promise<{ id: number; caller: string; kind: ConnectorKind; siteUrl: string | null; hasSecret: boolean } | null> {
    const rows = await this.db.query<{ id: string; caller: string; kind: ConnectorKind; site_url: string | null; has_secret: boolean }>(
      "SELECT id, caller, kind, site_url, secret_enc IS NOT NULL AS has_secret FROM connections WHERE id = $1 AND caller = $2",
      [id, caller],
    );
    const r = rows[0];
    return r ? { id: Number(r.id), caller: r.caller, kind: r.kind, siteUrl: r.site_url, hasSecret: r.has_secret } : null;
  }

  /** Connections of a kind that have a credential and have not synced within the interval (or never). */
  async due(kind: ConnectorKind, olderThanMs: number): Promise<{ id: number; caller: string }[]> {
    const rows = await this.db.query<{ id: string; caller: string }>(
      "SELECT id, caller FROM connections WHERE kind = $1 AND secret_enc IS NOT NULL AND (last_sync_at IS NULL OR last_sync_at < now() - ($2 || ' milliseconds')::interval) ORDER BY last_sync_at NULLS FIRST LIMIT 50",
      [kind, String(olderThanMs)],
    );
    return rows.map((r) => ({ id: Number(r.id), caller: r.caller }));
  }

  /** The caller's existing connection of this kind to this site, if any, and whether it already holds a credential. */
  async findBySite(caller: string, kind: ConnectorKind, siteUrl: string): Promise<{ connection: Connection; hasSecret: boolean } | null> {
    const rows = await this.db.query<Row & { has_secret: boolean }>(
      `SELECT ${COLS}, secret_enc IS NOT NULL AS has_secret FROM connections WHERE caller = $1 AND kind = $2 AND site_url = $3 ORDER BY (secret_enc IS NOT NULL) DESC, id LIMIT 1`,
      [caller, kind, siteUrl],
    );
    return rows[0] ? { connection: toConnection(rows[0]), hasSecret: rows[0].has_secret } : null;
  }

  /** Decrypts the credential for the sync worker. Never returned by the API. */
  async secretFor(caller: string, id: number): Promise<string | null> {
    const rows = await this.db.query<{ secret_enc: string | null }>("SELECT secret_enc FROM connections WHERE id = $1 AND caller = $2", [id, caller]);
    const sealed = rows[0]?.secret_enc;
    if (!sealed) return null;
    if (!this.vault) throw new VaultMissingError();
    return this.vault.open(sealed);
  }

  async recordSync(caller: string, id: number, status: "ok" | "error", message: string | null): Promise<void> {
    await this.db.query(
      "UPDATE connections SET last_sync_at = now(), last_status = $3, last_message = $4, status = $5 WHERE id = $1 AND caller = $2",
      [id, caller, status, message, status === "ok" ? "active" : "error"],
    );
  }

  /** Stops the connection and deletes it with its credential and everything collected through it. The consent record stays. */
  async disconnect(caller: string, id: number): Promise<boolean> {
    const rows = await this.db.query<{ label: string }>("DELETE FROM connections WHERE id = $1 AND caller = $2 RETURNING label", [id, caller]);
    if (!rows[0]) return false;
    await this.event(caller, id, "disconnected", rows[0].label);
    return true;
  }

  async events(caller: string): Promise<{ event: string; detail: string | null; at: string; connectionId: number | null }[]> {
    const rows = await this.db.query<{ event: string; detail: string | null; at: string; connection_id: string | null }>(
      "SELECT event, detail, at, connection_id FROM connection_events WHERE caller = $1 ORDER BY id DESC LIMIT 200",
      [caller],
    );
    return rows.map((r) => ({ event: r.event, detail: r.detail, at: iso(r.at), connectionId: r.connection_id === null ? null : Number(r.connection_id) }));
  }

  /** Records a consent event that is not tied to a connections row (for example Search Console properties). Append-only. */
  async logConsent(caller: string, event: string, detail: string): Promise<void> {
    await this.db.query("INSERT INTO connection_events (caller, connection_id, event, detail) VALUES ($1,NULL,$2,$3)", [caller, event, detail]);
  }

  private async event(caller: string, connectionId: number, event: string, detail: string) {
    await this.db.query("INSERT INTO connection_events (caller, connection_id, event, detail) VALUES ($1,$2,$3,$4)", [caller, connectionId, event, detail]);
  }
}
