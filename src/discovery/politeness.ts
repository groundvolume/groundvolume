// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { ParseResult } from "../d0/parsers";
import { isAllowed, parseRobots, type RobotsRules } from "../d0/robots";
import type { SuggestSource } from "./sources";
import type { DiscoveryStore } from "./store";

export type FetchOutcome = "ok" | "empty" | "malformed" | "http_error" | "blocked" | "network_error";

export interface PolitenessConfig {
  userAgent: string;
  spacingMs: number;
  jitterMs: number;
  /** Consecutive unusable responses that open the breaker. Empty results do not count. */
  breakerThreshold: number;
  /** How long a source stays off after it blocks us (HTTP 429/403) or after repeated failures. */
  blockedCooldownMs: number;
  failureCooldownMs: number;
  robotsTtlMs: number;
}

export const DEFAULT_POLITENESS: PolitenessConfig = {
  userAgent: "Groundvolume/0.1 (+keyword discovery; contact: unset)",
  spacingMs: 1500,
  jitterMs: 500,
  breakerThreshold: 5,
  blockedCooldownMs: 60 * 60_000,
  failureCooldownMs: 15 * 60_000,
  robotsTtlMs: 24 * 60 * 60_000,
};

export interface PolitenessDeps {
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  rng: () => number;
  now: () => number;
}

export interface FetchResult {
  outcome: FetchOutcome;
  httpStatus: number | null;
  latencyMs: number | null;
  parsed: ParseResult | null;
}

/** Serialises and spaces requests per host, so sources that share a host share one budget. */
class HostLane {
  private last = 0;
  private chain: Promise<void> = Promise.resolve();
  constructor(
    private spacing: number,
    private jitter: number,
    private deps: Pick<PolitenessDeps, "sleep" | "rng" | "now">,
  ) {}
  wait(): Promise<void> {
    const next = this.chain.then(async () => {
      const gap = this.spacing + Math.floor(this.deps.rng() * this.jitter);
      const since = this.deps.now() - this.last;
      if (this.last !== 0 && since < gap) await this.deps.sleep(gap - since);
      this.last = this.deps.now();
    });
    this.chain = next.catch(() => undefined);
    return next;
  }
}

export type Availability = { available: true } | { available: false; reason: string };

/**
 * Everything that makes requests to a public endpoint polite and safe: robots.txt, per-host spacing, a canary to
 * detect silent blocks, a circuit breaker that survives restarts (stored in source_state), and a log of every request.
 */
export class Politeness {
  private lanes = new Map<string, HostLane>();
  private robots = new Map<string, { allowed: boolean; detail: string; at: number }>();
  private consecutiveBad = new Map<string, number>();

  constructor(
    private store: DiscoveryStore,
    private cfg: PolitenessConfig,
    private deps: PolitenessDeps,
  ) {}

  private lane(host: string): HostLane {
    let l = this.lanes.get(host);
    if (!l) {
      l = new HostLane(this.cfg.spacingMs, this.cfg.jitterMs, this.deps);
      this.lanes.set(host, l);
    }
    return l;
  }

  /** Operator kill switch, automatic breaker state, and the source's default. Checked before any run uses the source. */
  async availability(source: SuggestSource): Promise<Availability> {
    const state = await this.store.getSourceState(source.id);
    if (state) {
      if (!state.enabled) {
        const until = state.until ? new Date(state.until).getTime() : null;
        if (until === null || until > this.deps.now()) return { available: false, reason: state.reason ?? "disabled" };
        // a timed breaker has expired: allow a fresh attempt (the canary will confirm)
      }
      return { available: true };
    }
    return source.enabledByDefault ? { available: true } : { available: false, reason: source.defaultDisabledReason ?? "disabled by default" };
  }

  /** robots.txt per RFC 9309: 4xx (except 429) means unavailable, so crawling is allowed; 5xx, 429 or unreachable means disallow. */
  async robotsAllows(source: SuggestSource, sampleUrl: string, ctx: { runId: number | null; caller: string | null }): Promise<{ allowed: boolean; detail: string }> {
    const cached = this.robots.get(source.host);
    if (cached && this.deps.now() - cached.at < this.cfg.robotsTtlMs) return cached;
    let res: { allowed: boolean; detail: string };
    let status: number | null = null;
    try {
      const r = await this.deps.fetchImpl(`https://${source.host}/robots.txt`, { headers: { "User-Agent": this.cfg.userAgent }, signal: AbortSignal.timeout(15_000) });
      status = r.status;
      if (r.status >= 400 && r.status < 500 && r.status !== 429) res = { allowed: true, detail: `no usable robots.txt (HTTP ${r.status}): allowed under RFC 9309` };
      else if (!r.ok) res = { allowed: false, detail: `robots.txt returned HTTP ${r.status}: treated as disallowed` };
      else {
        const rules: RobotsRules = parseRobots(await r.text(), this.cfg.userAgent);
        const u = new URL(sampleUrl);
        const ok = isAllowed(rules, u.pathname + u.search);
        res = { allowed: ok, detail: ok ? "robots.txt allows the suggest path" : "robots.txt DISALLOWS the suggest path" };
      }
    } catch {
      res = { allowed: false, detail: "robots.txt could not be fetched: treated as disallowed" };
    }
    this.robots.set(source.host, { ...res, at: this.deps.now() });
    await this.store.recordRequest({ runId: ctx.runId, caller: ctx.caller, source: source.id, host: source.host, purpose: "robots", query: null, httpStatus: status, outcome: res.allowed ? "ok" : "blocked", latencyMs: null, items: null });
    return res;
  }

  private async request(source: SuggestSource, query: string, locale: { language: string; country: string }): Promise<FetchResult> {
    await this.lane(source.host).wait();
    const t0 = this.deps.now();
    let res: Response;
    try {
      res = await this.deps.fetchImpl(source.buildUrl(query, locale), {
        headers: { "User-Agent": this.cfg.userAgent, Accept: "application/json,text/javascript,*/*" },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      return { outcome: "network_error", httpStatus: null, latencyMs: this.deps.now() - t0, parsed: null };
    }
    const latencyMs = this.deps.now() - t0;
    if (res.status === 429 || res.status === 403) return { outcome: "blocked", httpStatus: res.status, latencyMs, parsed: null };
    if (!res.ok) return { outcome: "http_error", httpStatus: res.status, latencyMs, parsed: null };
    const parsed = source.parse(await res.text());
    if (!parsed.ok) return { outcome: "malformed", httpStatus: res.status, latencyMs, parsed };
    return { outcome: parsed.suggestions.length === 0 ? "empty" : "ok", httpStatus: res.status, latencyMs, parsed };
  }

  /** One real request: logged, and fed to the breaker. A blocked response opens the breaker immediately. */
  async fetch(source: SuggestSource, query: string, locale: { language: string; country: string }, ctx: { runId: number | null; caller: string | null }, purpose: "fetch" | "canary" = "fetch"): Promise<FetchResult> {
    const r = await this.request(source, query, locale);
    await this.store.recordRequest({
      runId: ctx.runId,
      caller: ctx.caller,
      source: source.id,
      host: source.host,
      purpose,
      query,
      httpStatus: r.httpStatus,
      outcome: r.outcome,
      latencyMs: r.latencyMs,
      items: r.parsed?.ok ? r.parsed.suggestions.length : null,
    });
    if (purpose === "fetch") await this.feedBreaker(source, r.outcome);
    return r;
  }

  private async feedBreaker(source: SuggestSource, outcome: FetchOutcome): Promise<void> {
    if (outcome === "ok" || outcome === "empty") {
      this.consecutiveBad.set(source.id, 0);
      return;
    }
    if (outcome === "blocked") {
      await this.open(source, `HTTP 429/403 received`, this.cfg.blockedCooldownMs);
      return;
    }
    const n = (this.consecutiveBad.get(source.id) ?? 0) + 1;
    this.consecutiveBad.set(source.id, n);
    if (n >= this.cfg.breakerThreshold) await this.open(source, `${n} consecutive unusable responses (last: ${outcome})`, this.cfg.failureCooldownMs);
  }

  async open(source: SuggestSource, reason: string, cooldownMs: number): Promise<void> {
    this.consecutiveBad.set(source.id, 0);
    await this.store.setSourceState(source.id, false, `breaker open: ${reason}`, new Date(this.deps.now() + cooldownMs));
  }

  /** Known-good query: must return enough suggestions. A failure means a silent block or a changed endpoint. */
  async canary(source: SuggestSource, ctx: { runId: number | null; caller: string | null }): Promise<boolean> {
    const r = await this.fetch(source, source.canaryQuery, { language: "en", country: "us" }, ctx, "canary");
    const ok = r.outcome === "ok" && r.parsed?.ok === true && r.parsed.suggestions.length >= source.canaryMin;
    if (!ok) await this.open(source, `canary failed (${r.outcome}${r.httpStatus ? `, HTTP ${r.httpStatus}` : ""})`, this.cfg.failureCooldownMs);
    return ok;
  }

  /** True while the breaker (or an operator) has switched the source off. */
  async isOpen(source: SuggestSource): Promise<boolean> {
    return !(await this.availability(source)).available;
  }
}
