// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import type { AiObservatory } from "./ai/observatory";
import type { Db } from "./db";
import type { ProfileService } from "./profile/service";
import { dayOf, type PropertyService, type QuickWin } from "./properties";

/**
 * Reports and suggestions built from what Groundvolume already holds. Everything here is deterministic and free: no AI model,
 * no paid lookup, the same data gives the same words. Suggestions describe what to look at and why, with the numbers behind
 * them. Nothing here changes a site.
 */

export interface ReportSummary {
  site: string;
  sources: string[];
  periodStart: string | null;
  periodEnd: string | null;
  queries: number;
  impressions: number;
  clicks: number;
  clickRate: number;
  averagePosition: number | null;
  label: "measured";
}

export interface LowClickPage {
  page: string;
  impressions: number;
  clicks: number;
  clickRate: number;
  topQueries: { query: string; impressions: number }[];
}

export interface Cannibalised {
  query: string;
  impressions: number;
  pages: { page: string; impressions: number; position: number | null }[];
}

export interface ContentGap {
  phrase: string;
  intent: string;
  volume: number;
  difficulty: number | null;
  volumeSource: string | null;
  volumeAsOf: string | null;
  score: number;
}

export interface AiSummary {
  project: string;
  answered: number;
  ownName: string;
  ownMentionRate: number;
  ownCitationRate: number;
  competitors: { name: string; mentionRate: number }[];
  topCited: { host: string; count: number }[];
}

export interface SiteReport {
  asOf: string;
  summary: ReportSummary;
  visibilityWithoutClicks: LowClickPage[];
  quickWins: QuickWin[];
  cannibalisation: Cannibalised[];
  /** Null when no project is linked to this site or the key may not see projects. */
  contentGaps: ContentGap[] | null;
  aiVisibility: AiSummary | null;
  /** What was left out and why, so an empty section is never mistaken for a clean bill of health. */
  notes: string[];
}

export type SuggestionType = "low_click_rate" | "cannibalisation" | "quick_win" | "content_gap" | "ai_gap";

export interface Suggestion {
  id: string;
  type: SuggestionType;
  /** 5 is the most worth looking at. */
  priority: number;
  target: { page: string | null; query: string | null };
  evidence: Record<string, unknown>;
  suggestion: string;
  asOf: string;
}

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const host = (u: string): string | null => {
  const m = /^sc-domain:(.+)$/i.exec(u);
  if (m) return m[1]!.toLowerCase();
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return null;
  }
};
const impressionPriority = (n: number) => (n >= 5000 ? 5 : n >= 2000 ? 4 : n >= 500 ? 3 : n >= 100 ? 2 : 1);

export class ReportService {
  constructor(
    private db: Db,
    private properties: PropertyService,
    private profiles?: ProfileService,
    private ai?: AiObservatory,
    private now: () => Date = () => new Date(),
  ) {}

  /** The project (connected site) that belongs to a property, by matching hosts. Prefers the one with the most pages read. */
  private async linkedProject(caller: string, siteUrl: string): Promise<{ connectionId: number; name: string } | null> {
    if (!this.profiles) return null;
    const ph = host(siteUrl);
    if (!ph) return null;
    const matches = (await this.profiles.list(caller)).filter((p) => {
      const h = p.siteUrl ? host(p.siteUrl) : null;
      return h !== null && (h === ph || h.endsWith(`.${ph}`) || ph.endsWith(`.${h}`));
    });
    matches.sort((a, b) => b.pagesRead - a.pagesRead);
    return matches[0] ? { connectionId: matches[0].connectionId, name: matches[0].name } : null;
  }

  /** `includeProjects` is false for keys limited to one site: they get the search-data sections only. */
  async build(caller: string, propertyId: number, opts: { includeProjects: boolean; contentGaps?: boolean; aiVisibility?: boolean }): Promise<SiteReport | null> {
    const prop = await this.properties.get(caller, propertyId);
    if (!prop) return null;
    const notes: string[] = [];

    const sum = await this.db.query<any>(
      `SELECT COUNT(*) AS queries, COALESCE(SUM(impressions),0) AS impressions, COALESCE(SUM(clicks),0) AS clicks,
              CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) / SUM(impressions) END AS position,
              MIN(period_start) AS start, MAX(period_end) AS stop
       FROM site_queries WHERE property_id = $1`,
      [propertyId],
    );
    const s = sum[0]!;
    const impressions = Number(s.impressions);
    const clicks = Number(s.clicks);
    const summary: ReportSummary = {
      site: prop.siteUrl,
      sources: [prop.useGsc ? "gsc" : null, prop.useBing ? "bing_own" : null].filter((x): x is string => x !== null),
      periodStart: s.start ? dayOf(s.start) : null,
      periodEnd: s.stop ? dayOf(s.stop) : null,
      queries: Number(s.queries),
      impressions,
      clicks,
      clickRate: impressions > 0 ? Math.round((clicks / impressions) * 10_000) / 10_000 : 0,
      averagePosition: s.position === null ? null : Math.round(Number(s.position) * 10) / 10,
      label: "measured",
    };
    if (summary.queries === 0) notes.push("No search data has synced for this site yet.");

    const low = await this.db.query<any>(
      `SELECT page, SUM(impressions) AS impressions, SUM(clicks) AS clicks FROM site_query_pages WHERE property_id = $1
       GROUP BY page HAVING SUM(impressions) >= 100 AND SUM(clicks) <= SUM(impressions) * 0.005
       ORDER BY SUM(impressions) DESC, page LIMIT 10`,
      [propertyId],
    );
    const topQ = new Map<string, { query: string; impressions: number }[]>();
    if (low.length > 0) {
      const rows = await this.db.query<any>("SELECT page, query, SUM(impressions) AS impressions FROM site_query_pages WHERE property_id = $1 AND page = ANY($2::text[]) GROUP BY page, query ORDER BY SUM(impressions) DESC, query", [propertyId, low.map((r) => r.page)]);
      for (const r of rows) {
        const list = topQ.get(r.page) ?? [];
        if (list.length < 3) list.push({ query: r.query, impressions: Number(r.impressions) });
        topQ.set(r.page, list);
      }
    }
    const visibilityWithoutClicks: LowClickPage[] = low.map((r) => ({
      page: r.page,
      impressions: Number(r.impressions),
      clicks: Number(r.clicks),
      clickRate: Number(r.impressions) > 0 ? Math.round((Number(r.clicks) / Number(r.impressions)) * 10_000) / 10_000 : 0,
      topQueries: topQ.get(r.page) ?? [],
    }));

    const quickWins = (await this.properties.quickWins(caller, propertyId, 10)) ?? [];

    const pr = await this.db.query<any>(
      `SELECT query, page, SUM(impressions) AS impressions,
              CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) / SUM(impressions) END AS position
       FROM site_query_pages
       WHERE property_id = $1 AND impressions >= 10
         AND query IN (SELECT query FROM site_query_pages WHERE property_id = $1 AND impressions >= 10 GROUP BY query HAVING COUNT(DISTINCT page) >= 2)
       GROUP BY query, page`,
      [propertyId],
    );
    const byQuery = new Map<string, Cannibalised>();
    for (const r of pr) {
      const c: Cannibalised = byQuery.get(r.query) ?? { query: r.query, impressions: 0, pages: [] };
      c.impressions += Number(r.impressions);
      c.pages.push({ page: r.page, impressions: Number(r.impressions), position: r.position === null ? null : Math.round(Number(r.position) * 10) / 10 });
      byQuery.set(r.query, c);
    }
    // Only pages that actually compete: within the top 30. A page at position 70 is not splitting anything.
    const cannibalisation = [...byQuery.values()]
      .map((c) => {
        const pages = c.pages.filter((p) => p.position !== null && p.position <= 30).sort((a, b) => b.impressions - a.impressions || a.page.localeCompare(b.page));
        return { query: c.query, impressions: pages.reduce((n, p) => n + p.impressions, 0), pages };
      })
      .filter((c) => c.pages.length >= 2 && c.impressions >= 50)
      .sort((a, b) => b.impressions - a.impressions || a.query.localeCompare(b.query))
      .slice(0, 10);
    if (summary.queries > 0 && (await this.db.query("SELECT 1 FROM site_query_pages WHERE property_id = $1 LIMIT 1", [propertyId])).length === 0) {
      notes.push("Page-level data has not synced yet, so pages that get views without clicks and pages that compete with each other cannot be checked.");
    }

    let contentGaps: ContentGap[] | null = null;
    let aiVisibility: AiSummary | null = null;
    if (!opts.includeProjects) {
      notes.push("This key is limited to one site, so content gaps and AI visibility (which belong to the project) are not included.");
    } else {
      const project = await this.linkedProject(caller, prop.siteUrl);
      if (!project) {
        notes.push("No connected project matches this site, so content gaps and AI visibility are not included. Connect the site in Groundvolume to add them.");
      } else {
        if (opts.contentGaps !== false) {
          const opp = await this.profiles!.opportunities(caller, project.connectionId, { limit: 200, minRelevance: 0.3 });
          contentGaps = (opp?.items ?? [])
            .filter((i) => i.gap === "uncovered" && i.volume !== null && i.intent !== "career")
            .slice(0, 10)
            .map((i) => ({ phrase: i.phrase, intent: i.intent, volume: i.volume as number, difficulty: i.difficulty, volumeSource: i.volumeSource, volumeAsOf: i.volumeAsOf, score: i.score }));
        } else {
          notes.push("Content gaps are not included: this key does not have the keywords:read scope.");
        }
        if (opts.aiVisibility === false) {
          notes.push("AI visibility is not included: this key does not have the ai:read scope.");
        } else if (this.ai) {
          const v = await this.ai.visibility(caller, project.connectionId, { days: 90 });
          if (v && v.answered > 0) {
            const own = v.brands.find((b) => b.own);
            aiVisibility = {
              project: project.name,
              answered: v.answered,
              ownName: own?.name ?? project.name,
              ownMentionRate: own?.mentionRate ?? 0,
              ownCitationRate: v.ownCitationRate,
              competitors: v.brands.filter((b) => !b.own).sort((a, b) => b.mentionRate - a.mentionRate).slice(0, 5).map((b) => ({ name: b.name, mentionRate: b.mentionRate })),
              topCited: v.topCited.filter((c) => !c.own).slice(0, 5).map((c) => ({ host: c.host, count: c.count })),
            };
          } else {
            notes.push("No AI visibility results yet for the linked project.");
          }
        }
      }
    }

    return { asOf: this.now().toISOString(), summary, visibilityWithoutClicks, quickWins, cannibalisation, contentGaps, aiVisibility, notes };
  }

  /** Turns a report into evidence-backed suggestions, most worth looking at first. */
  suggestions(report: SiteReport): Suggestion[] {
    const out: Suggestion[] = [];
    const period = { from: report.summary.periodStart, to: report.summary.periodEnd };
    const add = (type: SuggestionType, priority: number, target: { page: string | null; query: string | null }, evidence: Record<string, unknown>, suggestion: string) =>
      out.push({ id: createHash("sha1").update(`${type}|${target.page ?? ""}|${target.query ?? ""}`).digest("hex").slice(0, 12), type, priority, target, evidence, suggestion, asOf: report.asOf });

    for (const p of report.visibilityWithoutClicks.slice(0, 5)) {
      const qs = p.topQueries.map((q) => `"${q.query}"`).join(", ");
      add("low_click_rate", impressionPriority(p.impressions), { page: p.page, query: null }, { impressions: p.impressions, clicks: p.clicks, clickRate: p.clickRate, label: "measured", period },
        `This page appeared ${p.impressions.toLocaleString("en-US")} times in search and earned ${p.clicks} click${p.clicks === 1 ? "" : "s"} (${pct(p.clickRate)}). People see it and do not choose it.${qs ? ` Look at how its title and description read for ${qs}.` : ""}`);
    }
    for (const c of report.cannibalisation.slice(0, 5)) {
      const list = c.pages.slice(0, 3).map((p) => `${p.page}${p.position === null ? "" : ` (position ${p.position})`}`).join(", ");
      add("cannibalisation", impressionPriority(c.impressions), { page: c.pages[0]?.page ?? null, query: c.query }, { impressions: c.impressions, pages: c.pages, label: "measured", period },
        `${c.pages.length} pages of this site rank for "${c.query}": ${list}. Splitting impressions between pages usually holds all of them back. Decide which page should be the main one for this query.`);
    }
    for (const w of report.quickWins.slice(0, 5)) {
      add("quick_win", Math.max(1, impressionPriority(w.impressions) - (w.position > 12 ? 1 : 0)), { page: w.page, query: w.query }, { impressions: w.impressions, clicks: w.clicks, position: w.position, estimatedExtraClicks: w.upside, label: "measured", period },
        `The site ranks at position ${w.position} for "${w.query}" with ${w.impressions.toLocaleString("en-US")} impressions${w.page ? `, on ${w.page}` : ""}. Improving that page is the cheapest traffic to win: about ${w.upside} extra clicks in this period if it reached the top three (a rough guide, not a forecast).`);
    }
    for (const g of report.contentGaps ?? []) {
      add("content_gap", g.volume >= 500 ? 4 : g.volume >= 100 ? 3 : 2, { page: null, query: g.phrase }, { volume: g.volume, difficulty: g.difficulty, volumeSource: g.volumeSource, volumeAsOf: g.volumeAsOf, intent: g.intent, label: "measured" },
        `"${g.phrase}" (${g.intent}) is relevant to this project and has about ${g.volume.toLocaleString("en-US")} searches a month, but none of the project's pages covers it.`);
    }
    const ai = report.aiVisibility;
    if (ai && ai.answered >= 10 && ai.ownMentionRate < 0.1) {
      const top = ai.competitors[0];
      add("ai_gap", 4, { page: null, query: null }, { answered: ai.answered, ownMentionRate: ai.ownMentionRate, ownCitationRate: ai.ownCitationRate, competitors: ai.competitors, topCited: ai.topCited, label: "measured" },
        `AI answers named ${ai.ownName} in ${pct(ai.ownMentionRate)} of ${ai.answered} answers${top ? `, against ${top.name} at ${pct(top.mentionRate)}` : ""}. The sources they cite most are ${ai.topCited.map((c) => c.host).join(", ") || "not yet known"}. Being named usually needs comparison or listing pages that those sources and engines can find.`);
    }
    return out.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  }
}

// ── renderings ───────────────────────────────────────────────────────────────

/** CSV that is safe to open in a spreadsheet: a cell that starts like a formula is prefixed so it stays text. */
export function toCsv(rows: object[], columns: string[]): string {
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return "";
    let t = typeof v === "object" ? JSON.stringify(v) : String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  return [columns.join(","), ...rows.map((r) => columns.map((c) => cell((r as Record<string, unknown>)[c])).join(","))].join("\r\n") + "\r\n";
}

export function reportMarkdown(r: SiteReport): string {
  const L: string[] = [];
  const s = r.summary;
  L.push(`# Search report: ${s.site}`, "", `Generated ${r.asOf.slice(0, 10)}. Sources: ${s.sources.join(", ") || "none"}. Period: ${s.periodStart ?? "n/a"} to ${s.periodEnd ?? "n/a"}. All figures are measured by the search engines for this site. Impressions are not search volume.`, "");
  L.push("## Summary", "", `- Queries: ${s.queries.toLocaleString("en-US")}`, `- Impressions: ${s.impressions.toLocaleString("en-US")}`, `- Clicks: ${s.clicks.toLocaleString("en-US")} (click rate ${pct(s.clickRate)})`, `- Average position: ${s.averagePosition ?? "n/a"}`, "");
  L.push("## Pages that appear in search but get almost no clicks", "");
  if (r.visibilityWithoutClicks.length === 0) L.push("None found.", "");
  for (const p of r.visibilityWithoutClicks) L.push(`- ${p.page}: ${p.impressions.toLocaleString("en-US")} impressions, ${p.clicks} clicks (${pct(p.clickRate)})${p.topQueries.length ? `. Main queries: ${p.topQueries.map((q) => q.query).join("; ")}` : ""}`);
  if (r.visibilityWithoutClicks.length) L.push("");
  L.push("## Quick wins (positions 4 to 20)", "");
  if (r.quickWins.length === 0) L.push("None found.", "");
  for (const w of r.quickWins) L.push(`- "${w.query}": position ${w.position}, ${w.impressions.toLocaleString("en-US")} impressions${w.page ? `, page ${w.page}` : ""} (about +${w.upside} clicks if it reached the top three)`);
  if (r.quickWins.length) L.push("");
  L.push("## Pages competing for the same query", "");
  if (r.cannibalisation.length === 0) L.push("None found.", "");
  for (const c of r.cannibalisation) L.push(`- "${c.query}" (${c.impressions.toLocaleString("en-US")} impressions): ${c.pages.map((p) => `${p.page}${p.position === null ? "" : ` #${p.position}`}`).join(", ")}`);
  if (r.cannibalisation.length) L.push("");
  if (r.contentGaps) {
    L.push("## Content gaps (relevant, measured volume, not covered)", "");
    if (r.contentGaps.length === 0) L.push("None found.", "");
    for (const g of r.contentGaps) L.push(`- "${g.phrase}" (${g.intent}): about ${g.volume.toLocaleString("en-US")} searches a month${g.volumeAsOf ? `, measured ${g.volumeAsOf.slice(0, 10)}` : ""}`);
    if (r.contentGaps.length) L.push("");
  }
  if (r.aiVisibility) {
    const a = r.aiVisibility;
    L.push("## AI visibility", "", `${a.ownName} was named in ${pct(a.ownMentionRate)} of ${a.answered} AI answers and its domain was cited in ${pct(a.ownCitationRate)}. Competitors named: ${a.competitors.map((c) => `${c.name} ${pct(c.mentionRate)}`).join(", ") || "none"}. Most cited sources: ${a.topCited.map((c) => c.host).join(", ") || "none"}. Small samples are anecdotes.`, "");
  }
  if (r.notes.length) L.push("## Not included", "", ...r.notes.map((n) => `- ${n}`), "");
  return L.join("\n");
}
