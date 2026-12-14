// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { ConnectionService } from "./connections";
import { WordPressConnector, WordPressSyncError } from "./connectors/wordpress";
import type { PropertyService } from "./properties";

export type SyncOutcome = { ok: true; message: string } | { ok: false; message: string };

/** Runs one connection's sync and records the outcome on it, so a broken connection is visible instead of silent. */
export class SyncService {
  private running = new Set<number>();
  private timer: NodeJS.Timeout | null = null;
  private searchTimer: NodeJS.Timeout | null = null;
  private searchRunning = false;

  constructor(
    private readonly connections: ConnectionService,
    private readonly wordpress: WordPressConnector,
    private readonly log: (line: string) => void = () => undefined,
    private readonly properties: PropertyService | null = null,
  ) {}

  async syncConnection(caller: string, id: number): Promise<SyncOutcome | null> {
    const target = await this.connections.syncTarget(caller, id);
    if (!target) return null;
    if (this.running.has(id)) return { ok: false, message: "a sync is already running for this connection" };
    this.running.add(id);
    try {
      if (target.kind !== "wordpress") return { ok: false, message: `${target.kind} connections do not sync by pulling` };
      if (!target.siteUrl) return { ok: false, message: "this connection has no site URL" };
      const secret = await this.connections.secretFor(caller, id);
      if (!secret) {
        const message = "waiting for you to approve access on the site";
        await this.connections.recordSync(caller, id, "error", message);
        return { ok: false, message };
      }
      try {
        const r = await this.wordpress.sync(id, caller, target.siteUrl, secret);
        const message = `${r.pages} pages synced, ${r.withFocusKeyword} with a focus keyword${r.seoPlugins.length ? ` (SEO plugin: ${r.seoPlugins.join(", ")})` : ""}`;
        await this.connections.recordSync(caller, id, "ok", message);
        return { ok: true, message };
      } catch (e) {
        const message = e instanceof WordPressSyncError ? e.message : `unexpected error: ${e instanceof Error ? e.message : String(e)}`;
        await this.connections.recordSync(caller, id, "error", message);
        return { ok: false, message };
      }
    } finally {
      this.running.delete(id);
    }
  }

  /** Syncs everything that is due. Failures are recorded per connection and never stop the others. */
  async runDue(intervalMs: number): Promise<number> {
    const due = await this.connections.due("wordpress", intervalMs);
    for (const d of due) {
      const r = await this.syncConnection(d.caller, d.id);
      this.log(`[sync] wordpress connection ${d.id}: ${r ? r.message : "gone"}`);
    }
    return due.length;
  }

  /** Re-syncs Search Console / Bing properties that are due. One property failing never stops the others, and an overlapping run is skipped. */
  async runDueSearch(intervalMs: number): Promise<number> {
    if (!this.properties || this.searchRunning) return 0;
    this.searchRunning = true;
    try {
      const due = await this.properties.due(intervalMs);
      for (const d of due) {
        try {
          const r = await this.properties.sync(d.caller, d.id);
          this.log(`[sync] search property ${d.id}: ${r ? r.map((x) => `${x.source} ${x.status} (${x.rows} queries)`).join(", ") : "gone"}`);
        } catch (e) {
          this.log(`[sync] search property ${d.id} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return due.length;
    } finally {
      this.searchRunning = false;
    }
  }

  /** Independent of the WordPress timer, because search data needs no credential vault. */
  startSearch(intervalMs: number, checkEveryMs = 30 * 60_000): void {
    if (this.searchTimer || !this.properties) return;
    const tick = () => this.runDueSearch(intervalMs).catch((e) => this.log(`[sync] search failed: ${e instanceof Error ? e.message : String(e)}`));
    this.searchTimer = setInterval(tick, checkEveryMs);
    this.searchTimer.unref();
    void tick();
  }

  start(intervalMs: number, checkEveryMs = 5 * 60_000): void {
    if (this.timer) return;
    const tick = () => this.runDue(intervalMs).catch((e) => this.log(`[sync] failed: ${e instanceof Error ? e.message : String(e)}`));
    this.timer = setInterval(tick, checkEveryMs);
    this.timer.unref();
    void tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.searchTimer) clearInterval(this.searchTimer);
    this.searchTimer = null;
  }
}
