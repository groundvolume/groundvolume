// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "../db";
import type { Intent } from "../profile/plan";
import type { Profile, ProfileService } from "../profile/service";
import { assertCallerBudget, BudgetExceededError } from "../service";
import { AiEngineAuthError, AiEngineError, type AiEngine, type Citation } from "./engines";

/** How long a run waits after an engine says "too many requests", for each of up to four retries of the same question. */
const RATE_LIMIT_WAITS_MS = [10_000, 20_000, 40_000, 60_000];

export interface PlannedPrompt {
  prompt: string;
  phrase: string;
  intent: Intent;
}

export class ProfileNotConfirmedError extends Error {
  constructor() {
    super("confirm the project profile first: the AI check compares you with the competitors on that profile");
    this.name = "ProfileNotConfirmedError";
  }
}

export class OverMaxCostError extends Error {
  constructor(public estimatedUsd: number, public maxUsd: number) {
    super(`this run would cost about $${estimatedUsd.toFixed(2)}, over the limit of $${maxUsd.toFixed(2)} you set`);
    this.name = "OverMaxCostError";
  }
}

/**
 * Whether a discovered phrase makes a sensible question to put to an AI assistant. Autocomplete returns fragments and forum-style
 * suffixes ("klue vs", "... reddit", "... pdf"); asking those wastes money and muddies the result.
 */
export function usablePhrase(phrase: string): boolean {
  const p = phrase.trim();
  if (p.length < 4 || p.length > 90 || p.split(/\s+/).length > 10) return false;
  if (/\b(vs|versus)\.?$/i.test(p) || /^(vs|versus)\b/i.test(p)) return false; // a comparison missing one side
  return !/\b(reddit|quora|youtube|pdf|login|sign in|careers?|jobs?|salary|crossword|download|torrent|free download|near me)\b/i.test(p);
}

/**
 * Turns a discovered phrase into the question a person might ask an AI assistant. The wording is neutral: it never names the project,
 * so the answer shows who the assistant volunteers. Deterministic, and shown to the owner before anything runs.
 */
export function promptFor(phrase: string, intent: Intent, audience?: string, brand?: string | null): string {
  const p = phrase.trim().replace(/\?+$/, "");
  if (/^(what|why|who|when|which|how|is|are|can|does|do)\b/i.test(p)) return `${p}?`;
  const who = audience ? ` for ${audience}` : "";
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  switch (intent) {
    case "comparison": {
      const alt = p.match(/^(.+?)\s+alternatives?$/i);
      if (alt) return `What are the best alternatives to ${cap(alt[1]!)}${who}, and how do they compare on price?`;
      const vs = p.match(/^(.+?)\s+(?:vs\.?|versus)\s+(.+)$/i);
      if (vs) return `${cap(vs[1]!)} vs ${cap(vs[2]!)}: what are the main differences, and which would you pick${who}?`;
      return `${cap(p)}: what are the main options and how do they compare?`;
    }
    case "buyer":
      // a search that is really about one named product ("kompyte reviews", "valona pricing") reads as a question about that product
      if (brand) return `What is ${cap(brand)} like, roughly what does it cost, and what are the main alternatives${who}?`;
      return `I'm evaluating ${p}${who}. Which options would you recommend, and roughly what do they cost?`;
    case "resource":
      return `Where can I find a good ${p}?`;
    case "how-to":
      return `${cap(p)}?`;
    default:
      return `Tell me about ${p}.`;
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word, case-insensitive mentions of each brand in an answer: how many times, and where the first one appears. */
export function findMentions(answer: string, brands: string[]): Record<string, { count: number; first: number | null }> {
  const out: Record<string, { count: number; first: number | null }> = {};
  for (const b of brands) {
    const re = new RegExp(`(^|[^A-Za-z0-9])${escapeRe(b)}([^A-Za-z0-9]|$)`, "gi");
    let count = 0;
    let first: number | null = null;
    for (const m of answer.matchAll(re)) {
      count++;
      if (first === null) first = (m.index ?? 0) + m[1]!.length;
    }
    out[b] = { count, first };
  }
  return out;
}

export const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
};

export interface BrandStats {
  name: string;
  own: boolean;
  /** Share of answers that mention it at least once. */
  mentionRate: number;
  mentions: number;
  /** Its mentions as a share of every tracked brand's mentions. */
  shareOfVoice: number;
  /** Average order of first appearance among the tracked brands in answers that name it (1 = named first). */
  avgPosition: number | null;
}

export interface Visibility {
  windowDays: number;
  /** Answers that came back. Rates are only as good as this number: a handful of answers is an anecdote, not a measurement. */
  answered: number;
  failed: number;
  engines: { engine: string; model: string; answered: number }[];
  brands: BrandStats[];
  /** Share of answers that cite a page on the project's own domain. */
  ownCitationRate: number;
  topCited: { host: string; count: number; own: boolean }[];
  prompts: { prompt: string; answers: number; ownMentioned: boolean; ownCited: boolean; namedFirst: string | null }[];
}

interface RunRow {
  engine: string;
  model: string;
  prompt: string;
  answer: string | null;
  citations: Citation[];
  mentions: Record<string, { count: number; first: number | null }>;
  error: string | null;
}

export function summarise(rows: RunRow[], brands: string[], ownName: string, ownHost: string | null, windowDays: number): Visibility {
  const ok = rows.filter((r) => !r.error && r.answer !== null);
  const failed = rows.length - ok.length;
  const total = new Map<string, number>();
  const mentioned = new Map<string, number>();
  const positions = new Map<string, number[]>();
  for (const b of brands) {
    total.set(b, 0);
    mentioned.set(b, 0);
    positions.set(b, []);
  }
  const hosts = new Map<string, number>();
  let ownCited = 0;
  const byPrompt = new Map<string, { answers: number; ownMentioned: boolean; ownCited: boolean; firsts: string[] }>();
  for (const r of ok) {
    const present = brands.filter((b) => (r.mentions[b]?.count ?? 0) > 0).sort((a, b) => (r.mentions[a]!.first ?? 1e9) - (r.mentions[b]!.first ?? 1e9));
    present.forEach((b, i) => {
      mentioned.set(b, (mentioned.get(b) ?? 0) + 1);
      total.set(b, (total.get(b) ?? 0) + r.mentions[b]!.count);
      positions.get(b)!.push(i + 1);
    });
    const citedHosts = new Set(r.citations.map((c) => hostOf(c.url)).filter((h): h is string => !!h));
    for (const h of citedHosts) hosts.set(h, (hosts.get(h) ?? 0) + 1);
    const own = !!ownHost && [...citedHosts].some((h) => h === ownHost || h.endsWith(`.${ownHost}`));
    if (own) ownCited++;
    const p = byPrompt.get(r.prompt) ?? { answers: 0, ownMentioned: false, ownCited: false, firsts: [] };
    p.answers++;
    p.ownMentioned ||= (r.mentions[ownName]?.count ?? 0) > 0;
    p.ownCited ||= own;
    if (present[0]) p.firsts.push(present[0]);
    byPrompt.set(r.prompt, p);
  }
  const allMentions = [...total.values()].reduce((a, b) => a + b, 0);
  const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
  const brandStats: BrandStats[] = brands.map((name) => ({
    name,
    own: name === ownName,
    mentionRate: ok.length ? round((mentioned.get(name) ?? 0) / ok.length) : 0,
    mentions: total.get(name) ?? 0,
    shareOfVoice: allMentions ? round((total.get(name) ?? 0) / allMentions) : 0,
    avgPosition: positions.get(name)!.length ? round(positions.get(name)!.reduce((a, b) => a + b, 0) / positions.get(name)!.length, 1) : null,
  }));
  const engines = new Map<string, { engine: string; model: string; answered: number }>();
  for (const r of ok) {
    const e = engines.get(r.engine) ?? { engine: r.engine, model: r.model, answered: 0 };
    e.answered++;
    engines.set(r.engine, e);
  }
  const mode = (xs: string[]) => {
    const c = new Map<string, number>();
    for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1);
    return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  };
  return {
    windowDays,
    answered: ok.length,
    failed,
    engines: [...engines.values()],
    brands: brandStats.sort((a, b) => b.shareOfVoice - a.shareOfVoice || b.mentionRate - a.mentionRate),
    ownCitationRate: ok.length ? round(ownCited / ok.length) : 0,
    topCited: [...hosts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 15).map(([host, count]) => ({ host, count, own: !!ownHost && (host === ownHost || host.endsWith(`.${ownHost}`)) })),
    prompts: [...byPrompt.entries()].map(([prompt, p]) => ({ prompt, answers: p.answers, ownMentioned: p.ownMentioned, ownCited: p.ownCited, namedFirst: mode(p.firsts) })),
  };
}

export class AiObservatory {
  private readonly now: () => Date;
  private readonly concurrency: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly paceMs: number;

  constructor(
    private readonly db: Db,
    private readonly engines: AiEngine[],
    private readonly projects: ProfileService,
    opts: { now?: () => Date; concurrency?: number; sleep?: (ms: number) => Promise<void>; paceMs?: number } = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    this.concurrency = Math.min(Math.max(opts.concurrency ?? 2, 1), 4);
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    // A small gap between calls keeps a run under the engines' request-rate limits; a 429 is waited out, never counted as a failure.
    this.paceMs = opts.paceMs ?? 1500;
  }

  engineInfo() {
    return this.engines.map((e) => ({ id: e.id, label: e.label, model: e.model, estimateCostUsd: e.estimateCostUsd }));
  }

  private async confirmedProfile(caller: string, connectionId: number): Promise<Profile | null> {
    const p = await this.projects.getProfile(caller, connectionId);
    if (!p) return null;
    if (p.status !== "confirmed") throw new ProfileNotConfirmedError();
    return p;
  }

  private brandsOf(p: Profile): string[] {
    return [p.name, ...p.competitors.map((c) => c.name).filter((n) => n.toLowerCase() !== p.name.toLowerCase())];
  }

  /** The questions to ask, chosen from the project's ranked opportunities, with the cost shown before anything runs. */
  async plan(caller: string, connectionId: number, o: { limit?: number; engineIds?: string[]; repeatPrompts?: string[] } = {}) {
    const profile = await this.confirmedProfile(caller, connectionId);
    if (!profile) return null;
    const limit = Math.min(Math.max(o.limit ?? 20, 1), 60);
    // A repeat asks exactly the questions asked before, so the two batches can be compared like for like.
    const ranked = o.repeatPrompts ? null : await this.projects.opportunities(caller, connectionId, { limit: 200, minRelevance: 0.3 });
    const prompts: PlannedPrompt[] = o.repeatPrompts ? o.repeatPrompts.slice(0, limit).map((prompt) => ({ prompt, phrase: prompt, intent: "other" })) : [];
    const seen = new Set<string>();
    const audience = profile.audience[0];
    // Category and buyer questions are where the project can actually be recommended; competitor-name questions show who the
    // assistant prefers. Keep a balance: at most 40% name a competitor and at most 2 per competitor.
    const nameCap = Math.ceil(limit * 0.4);
    const perCompetitor = new Map<string, number>();
    let named = 0;
    const cap: Record<string, number> = { definition: Math.ceil(limit * 0.25) };
    const counts: Record<string, number> = {};
    for (const i of ranked?.items ?? []) {
      if (prompts.length >= limit) break;
      if (i.intent === "career" || !usablePhrase(i.phrase)) continue;
      if (cap[i.intent] !== undefined && (counts[i.intent] ?? 0) >= cap[i.intent]!) continue;
      if (i.matchedCompetitor) {
        if (named >= nameCap || (perCompetitor.get(i.matchedCompetitor) ?? 0) >= 2) continue;
      }
      const prompt = promptFor(i.phrase, i.intent, audience, i.matchedCompetitor);
      if (seen.has(prompt.toLowerCase())) continue;
      seen.add(prompt.toLowerCase());
      if (i.matchedCompetitor) {
        named++;
        perCompetitor.set(i.matchedCompetitor, (perCompetitor.get(i.matchedCompetitor) ?? 0) + 1);
      }
      counts[i.intent] = (counts[i.intent] ?? 0) + 1;
      prompts.push({ prompt, phrase: i.phrase, intent: i.intent });
    }
    const engines = this.engineInfo().filter((e) => !o.engineIds || o.engineIds.includes(e.id));
    const perPrompt = engines.reduce((n, e) => n + e.estimateCostUsd, 0);
    return { profile: { name: profile.name, competitors: profile.competitors.map((c) => c.name) }, brands: this.brandsOf(profile), prompts, engines, estimatedCostUsd: Math.round(prompts.length * perPrompt * 100) / 100 };
  }

  /**
   * Asks every planned question to every chosen engine, stores each answer with its cited sources and which tracked brands it names,
   * and charges each call to the caller's ledger. A run stops cleanly when the budget is reached, and stops using an engine whose key
   * is rejected. Needs the owner's explicit go-ahead and a maximum cost, and refuses when the estimate is above that maximum.
   */
  async run(caller: string, connectionId: number, o: { limit?: number; engineIds?: string[]; maxCostUsd: number; repeatPrompts?: string[] }) {
    const plan = await this.plan(caller, connectionId, o);
    if (!plan) return null;
    if (plan.engines.length === 0) throw new Error("no AI engine is configured on this server");
    if (plan.estimatedCostUsd > o.maxCostUsd) throw new OverMaxCostError(plan.estimatedCostUsd, o.maxCostUsd);
    const profile = (await this.projects.getProfile(caller, connectionId))!;
    const engines = this.engines.filter((e) => plan.engines.some((p) => p.id === e.id));
    const tasks = plan.prompts.flatMap((p) => engines.map((e) => ({ p, e })));
    const dead = new Set<string>();
    const strikes = new Map<string, number>();
    let cursor = 0;
    let stoppedReason: string | null = null;
    const summary = { planned: tasks.length, completed: 0, failed: 0, costUsd: 0 };
    const worker = async () => {
      while (cursor < tasks.length && !stoppedReason) {
        const { p, e } = tasks[cursor++]!;
        if (dead.has(e.id)) continue;
        try {
          await assertCallerBudget(this.db, caller, e.estimateCostUsd, this.now());
        } catch (err) {
          if (err instanceof BudgetExceededError) {
            stoppedReason = `budget reached (${err.message})`;
            return;
          }
          throw err;
        }
        let a: Awaited<ReturnType<AiEngine["ask"]>> | null = null;
        let error: string | null = null;
        try {
          for (let attempt = 0; ; attempt++) {
            try {
              a = await e.ask(p.prompt);
              break;
            } catch (err) {
              if (err instanceof AiEngineError && err.status === 429 && attempt < RATE_LIMIT_WAITS_MS.length) {
                await this.sleep(RATE_LIMIT_WAITS_MS[attempt]!);
                continue;
              }
              throw err;
            }
          }
          strikes.set(e.id, 0);
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          if (err instanceof AiEngineAuthError) dead.add(e.id);
          else strikes.set(e.id, (strikes.get(e.id) ?? 0) + 1);
          if ((strikes.get(e.id) ?? 0) >= 3) dead.add(e.id);
        }
        const mentions = a ? findMentions(a.answer, this.brandsOf(profile)) : {};
        await this.db.query(
          `INSERT INTO ai_runs (caller, connection_id, engine, model, prompt, answer, citations, mentions, searches, cost_usd, error, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [caller, connectionId, e.id, e.model, p.prompt, a?.answer ?? null, JSON.stringify(a?.citations ?? []), JSON.stringify(mentions), a?.searches ?? null, a?.costUsd ?? 0, error, this.now().toISOString()],
        );
        await this.db.query("INSERT INTO ledger (ts, caller, provider, endpoint, cost_usd, units, cache_hit, outcome, detail) VALUES ($1,$2,$3,$4,$5,1,false,$6,$7)", [this.now().toISOString(), caller, e.id, "ai_answer", a?.costUsd ?? 0, error ? "error" : "ok", error]);
        if (a) {
          summary.completed++;
          summary.costUsd += a.costUsd;
        } else summary.failed++;
        if (this.paceMs > 0 && cursor < tasks.length) await this.sleep(this.paceMs);
      }
    };
    await Promise.all(Array.from({ length: this.concurrency }, worker));
    if (!stoppedReason && dead.size > 0) stoppedReason = `stopped using: ${[...dead].join(", ")} (key rejected or repeated errors)`;
    return { ...summary, costUsd: Math.round(summary.costUsd * 10_000) / 10_000, stoppedReason };
  }

  /** The distinct questions of the first batch ever asked for this project: the baseline a repeat is compared with. */
  async baselinePrompts(caller: string, connectionId: number): Promise<string[]> {
    const first = await this.db.query<{ day: string }>("SELECT to_char(min(created_at), 'YYYY-MM-DD') AS day FROM ai_runs WHERE caller = $1 AND connection_id = $2", [caller, connectionId]);
    if (!first[0]?.day) return [];
    const rows = await this.db.query<{ prompt: string }>("SELECT DISTINCT ON (prompt) prompt FROM ai_runs WHERE caller = $1 AND connection_id = $2 AND to_char(created_at, 'YYYY-MM-DD') = $3 ORDER BY prompt", [caller, connectionId, first[0].day]);
    return rows.map((r) => r.prompt);
  }

  /** `from` / `to` (YYYY-MM-DD, both inclusive) pick one batch of answers, for comparing a repeat with the baseline. Without them, the last `days` days. */
  async visibility(caller: string, connectionId: number, o: { days?: number; from?: string; to?: string } = {}): Promise<Visibility | null> {
    const profile = await this.projects.getProfile(caller, connectionId);
    if (!profile) return null;
    const days = Math.min(Math.max(o.days ?? 90, 1), 365);
    const window = /^\d{4}-\d{2}-\d{2}$/.test(o.from ?? "") && /^\d{4}-\d{2}-\d{2}$/.test(o.to ?? "");
    const rows = window
      ? await this.db.query<RunRow>(
          `SELECT engine, model, prompt, answer, citations, mentions, error FROM ai_runs
           WHERE caller = $1 AND connection_id = $2 AND created_at >= $3::date AND created_at < ($4::date + 1) ORDER BY id`,
          [caller, connectionId, o.from, o.to],
        )
      : await this.db.query<RunRow>(
          `SELECT engine, model, prompt, answer, citations, mentions, error FROM ai_runs
           WHERE caller = $1 AND connection_id = $2 AND created_at >= $3::timestamptz - ($4 || ' days')::interval ORDER BY id`,
          [caller, connectionId, this.now().toISOString(), String(days)],
        );
    return summarise(rows, this.brandsOf(profile), profile.name, profile.siteUrl ? hostOf(profile.siteUrl) : null, days);
  }

  /** Recent answers for review, newest first. */
  async recent(caller: string, connectionId: number, limit = 20) {
    const rows = await this.db.query<{ engine: string; prompt: string; answer: string | null; citations: Citation[]; error: string | null; created_at: string }>(
      "SELECT engine, prompt, answer, citations, error, created_at FROM ai_runs WHERE caller = $1 AND connection_id = $2 ORDER BY id DESC LIMIT $3",
      [caller, connectionId, Math.min(Math.max(limit, 1), 100)],
    );
    return rows.map((r) => ({ engine: r.engine, prompt: r.prompt, answer: r.answer, citations: r.citations, error: r.error, at: new Date(r.created_at).toISOString() }));
  }
}
