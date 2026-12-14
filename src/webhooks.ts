// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { Db } from "./db";
import { BlockedAddressError, isPrivateIp, type HttpPost } from "./net";
import type { SyncResult } from "./properties";
import type { Vault } from "./vault";

/** What a webhook can subscribe to. `ping` is only sent by the Test button. */
export const WEBHOOK_EVENTS = ["site.synced"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number] | "ping";

/** Delay before each retry. Four attempts in all, then the delivery is marked failed. */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000];
/** At most this many deliveries are in flight at once, so one slow receiver cannot hold up everyone else's. */
const DELIVERY_CONCURRENCY = 8;
/** A webhook can be tested this many times a minute per account. */
const TESTS_PER_MINUTE = 10;

/** What the owner is told when a delivery fails. Never the resolved address or raw system text: those would let a webhook probe the network. */
export function describeFailure(e: unknown): string {
  if (e instanceof BlockedAddressError) return "blocked: that address is not allowed";
  const m = e instanceof Error ? e.message : String(e);
  if (/took longer|timed out/i.test(m)) return "timed out";
  if (/larger than/i.test(m)) return "the receiver sent too much data";
  if (/only https|invalid URL|credentials in the URL/i.test(m)) return "the address is not allowed";
  return "could not connect to the receiver";
}

/** A webhook that keeps failing is switched off instead of retried forever. */
const DISABLE_AFTER_FAILED_DELIVERIES = 10;

export class WebhookVaultMissingError extends Error {
  constructor() {
    super("ENCRYPTION_KEY is not set, so webhook signing secrets cannot be stored. Set it before creating webhooks.");
    this.name = "WebhookVaultMissingError";
  }
}

export class InvalidWebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidWebhookUrlError";
  }
}

export interface Webhook {
  id: number;
  label: string;
  url: string;
  events: string[];
  propertyId: number | null;
  active: boolean;
  createdAt: string;
  lastStatus: string | null;
  lastDeliveryAt: string | null;
  consecutiveFailures: number;
}

export interface Delivery {
  id: number;
  event: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

/** Signs `${timestamp}.${body}` so a receiver can check who sent it and reject replays. */
export function signPayload(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/**
 * Pushes a small notification to a URL the owner chose whenever something they care about happens, so a tool does not have to
 * poll. Deliveries are signed, retried a few times, and never carry more than the event itself: the receiver then reads the
 * data it is allowed to read through the data API.
 */
export class WebhookService {
  private processing = false;
  private tests = new Map<string, number[]>();

  constructor(
    private db: Db,
    private vault: Vault | null,
    private post: HttpPost,
    private opts: { allowPrivate?: boolean } = {},
    private now: () => Date = () => new Date(),
    private log: (line: string) => void = () => undefined,
  ) {}

  private checkUrl(raw: string): string {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new InvalidWebhookUrlError("that is not a valid URL");
    }
    if (u.protocol !== "https:" && !(this.opts.allowPrivate && u.protocol === "http:")) throw new InvalidWebhookUrlError("webhook URLs must start with https://");
    if (u.username || u.password) throw new InvalidWebhookUrlError("credentials in the URL are not allowed");
    const literal = u.hostname.replace(/^\[|\]$/g, "");
    if (!this.opts.allowPrivate && isIP(literal) && isPrivateIp(literal)) throw new InvalidWebhookUrlError("that address is private or reserved");
    if (raw.length > 500) throw new InvalidWebhookUrlError("that URL is too long");
    return u.toString();
  }

  /** The signing secret is returned once. It is stored encrypted, because Groundvolume must be able to sign with it. */
  async create(caller: string, w: { url: string; label: string; events: string[]; propertyId?: number | null }): Promise<{ id: number; secret: string } | null> {
    if (!this.vault) throw new WebhookVaultMissingError();
    const url = this.checkUrl(w.url);
    const events = [...new Set(w.events)].filter((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e));
    if (events.length === 0) throw new InvalidWebhookUrlError(`choose at least one event: ${WEBHOOK_EVENTS.join(", ")}`);
    if (w.propertyId && (await this.db.query("SELECT 1 FROM properties WHERE id = $1 AND caller = $2", [w.propertyId, caller])).length === 0) return null;
    const secret = `whsec_${randomBytes(24).toString("base64url")}`;
    const rows = await this.db.query<{ id: string }>(
      "INSERT INTO webhooks (caller, label, url, events, property_id, secret_enc) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
      [caller, w.label.slice(0, 80), url, events, w.propertyId ?? null, this.vault.seal(secret)],
    );
    return { id: Number(rows[0]!.id), secret };
  }

  async list(caller: string): Promise<Webhook[]> {
    const rows = await this.db.query<any>("SELECT * FROM webhooks WHERE caller = $1 ORDER BY id", [caller]);
    return rows.map((r) => ({
      id: Number(r.id),
      label: r.label,
      url: r.url,
      events: r.events,
      propertyId: r.property_id === null ? null : Number(r.property_id),
      active: r.active,
      createdAt: new Date(r.created_at).toISOString(),
      lastStatus: r.last_status,
      lastDeliveryAt: r.last_delivery_at ? new Date(r.last_delivery_at).toISOString() : null,
      consecutiveFailures: Number(r.consecutive_failures),
    }));
  }

  async remove(caller: string, id: number): Promise<boolean> {
    return (await this.db.query("DELETE FROM webhooks WHERE caller = $1 AND id = $2 RETURNING id", [caller, id])).length > 0;
  }

  async deliveries(caller: string, id: number, limit = 20): Promise<Delivery[] | null> {
    if ((await this.db.query("SELECT 1 FROM webhooks WHERE id = $1 AND caller = $2", [id, caller])).length === 0) return null;
    const rows = await this.db.query<any>("SELECT id, event, status, attempts, last_error, created_at, delivered_at FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY id DESC LIMIT $2", [id, Math.min(Math.max(limit, 1), 100)]);
    return rows.map((r) => ({ id: Number(r.id), event: r.event, status: r.status, attempts: Number(r.attempts), lastError: r.last_error, createdAt: new Date(r.created_at).toISOString(), deliveredAt: r.delivered_at ? new Date(r.delivered_at).toISOString() : null }));
  }

  /** Queues an event for every matching, active webhook of the caller. Never throws: a notification problem must not break a sync. */
  async emit(caller: string, event: WebhookEvent, propertyId: number | null, data: Record<string, unknown>): Promise<number> {
    try {
      const hooks = await this.db.query<{ id: string }>(
        "SELECT id FROM webhooks WHERE caller = $1 AND active AND $2 = ANY(events) AND (property_id IS NULL OR property_id = $3)",
        [caller, event, propertyId],
      );
      for (const h of hooks) await this.enqueue(Number(h.id), event, data);
      return hooks.length;
    } catch (e) {
      this.log(`[webhooks] could not queue ${event}: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    }
  }

  private async enqueue(webhookId: number, event: WebhookEvent, data: Record<string, unknown>): Promise<number> {
    const eventId = `evt_${randomBytes(12).toString("base64url")}`;
    const payload = { id: eventId, event, created: this.now().toISOString(), data };
    const rows = await this.db.query<{ id: string }>("INSERT INTO webhook_deliveries (webhook_id, event, event_id, payload, next_attempt_at) VALUES ($1,$2,$3,$4,$5) RETURNING id", [webhookId, event, eventId, JSON.stringify(payload), this.now().toISOString()]);
    return Number(rows[0]!.id);
  }

  /** Sends a ping now and reports what happened, so the owner can check the receiver works. */
  async test(caller: string, id: number): Promise<{ delivered: boolean; status: number | null; error: string | null } | null> {
    if ((await this.db.query("SELECT 1 FROM webhooks WHERE id = $1 AND caller = $2", [id, caller])).length === 0) return null;
    const nowMs = this.now().getTime();
    const recent = (this.tests.get(caller) ?? []).filter((t) => nowMs - t < 60_000);
    if (recent.length >= TESTS_PER_MINUTE) return { delivered: false, status: null, error: "too many tests: wait a minute and try again" };
    this.tests.set(caller, [...recent, nowMs]);
    const deliveryId = await this.enqueue(id, "ping", { message: "This is a test from Groundvolume." });
    await this.attempt(deliveryId);
    const r = await this.db.query<any>("SELECT status, last_error, last_http_status FROM webhook_deliveries WHERE id = $1", [deliveryId]);
    return { delivered: r[0]?.status === "delivered", status: r[0]?.last_http_status === null ? null : Number(r[0]?.last_http_status), error: r[0]?.last_error ?? null };
  }

  /** Delivers everything that is due. Safe to call from a timer: overlapping runs are skipped. */
  async processDue(): Promise<number> {
    if (this.processing) return 0;
    this.processing = true;
    try {
      // anything still queued for a webhook that has been switched off will never be sent
      await this.db.query("UPDATE webhook_deliveries SET status = 'failed', last_error = 'the webhook is switched off' WHERE status = 'pending' AND webhook_id IN (SELECT id FROM webhooks WHERE NOT active)");
      const due = await this.db.query<{ id: string }>("SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= $1 ORDER BY id LIMIT 50", [this.now().toISOString()]);
      const queue = due.map((d) => Number(d.id));
      const worker = async () => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) await this.attempt(id);
      };
      await Promise.all(Array.from({ length: Math.min(DELIVERY_CONCURRENCY, queue.length) }, worker));
      return due.length;
    } finally {
      this.processing = false;
    }
  }

  private async attempt(deliveryId: number): Promise<void> {
    const rows = await this.db.query<any>(
      `SELECT d.id, d.webhook_id, d.event, d.event_id, d.payload, d.attempts, w.url, w.secret_enc, w.active
       FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.id = $1 AND d.status = 'pending' AND (w.active OR d.event = 'ping')`,
      [deliveryId],
    );
    const d = rows[0];
    if (!d || !this.vault) return;
    const body = typeof d.payload === "string" ? d.payload : JSON.stringify(d.payload);
    const ts = Math.floor(this.now().getTime() / 1000);
    const secret = this.vault.open(d.secret_enc);
    let status: number | null = null;
    let error: string | null = null;
    try {
      const res = await this.post(d.url, body, {
        "User-Agent": "Groundvolume-Webhooks/1.0",
        "X-Groundvolume-Event": d.event,
        "X-Groundvolume-Delivery": d.event_id,
        "X-Groundvolume-Signature": `t=${ts},v1=${signPayload(secret, ts, body)}`,
      });
      status = res.status;
      if (res.status < 200 || res.status >= 300) error = `the receiver answered HTTP ${res.status}`;
    } catch (e) {
      error = describeFailure(e);
    }
    const attempts = Number(d.attempts) + 1;
    if (error === null) {
      await this.db.query("UPDATE webhook_deliveries SET status = 'delivered', attempts = $2, last_error = NULL, last_http_status = $3, delivered_at = $4 WHERE id = $1", [d.id, attempts, status, this.now().toISOString()]);
      await this.db.query("UPDATE webhooks SET last_status = 'delivered', last_delivery_at = $2, consecutive_failures = 0 WHERE id = $1", [d.webhook_id, this.now().toISOString()]);
      return;
    }
    const final = attempts > RETRY_DELAYS_MS.length || d.event === "ping";
    await this.db.query(
      "UPDATE webhook_deliveries SET status = $2, attempts = $3, last_error = $4, last_http_status = $5, next_attempt_at = $6 WHERE id = $1",
      [d.id, final ? "failed" : "pending", attempts, error.slice(0, 300), status, new Date(this.now().getTime() + (RETRY_DELAYS_MS[attempts - 1] ?? 0)).toISOString()],
    );
    if (final) {
      const upd = await this.db.query<{ consecutive_failures: string }>("UPDATE webhooks SET last_status = 'failed', last_delivery_at = $2, consecutive_failures = consecutive_failures + 1 WHERE id = $1 RETURNING consecutive_failures", [d.webhook_id, this.now().toISOString()]);
      if (Number(upd[0]?.consecutive_failures ?? 0) >= DISABLE_AFTER_FAILED_DELIVERIES) {
        await this.db.query("UPDATE webhooks SET active = false WHERE id = $1", [d.webhook_id]);
        this.log(`[webhooks] webhook ${d.webhook_id} switched off after ${DISABLE_AFTER_FAILED_DELIVERIES} failed deliveries in a row`);
      }
    }
  }
}

/** Builds the data part of a `site.synced` event. Only what a receiver needs to decide whether to fetch more. */
export function siteSyncedData(site: { id: number; siteUrl: string }, results: SyncResult[]): Record<string, unknown> {
  return { site: { id: site.id, site: site.siteUrl }, results: results.map((r) => ({ source: r.source, status: r.status, rows: r.rows, message: r.message })) };
}
