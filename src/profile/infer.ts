// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Learning what a project is about, from text the project has already published. This version is extractive and rule based:
 * it reports what the site says about itself (its own description, its recurring topics, names it compares itself with) and
 * never invents anything. The result is a DRAFT the owner must confirm, because rules guess wrong.
 */

export interface PageLite {
  title: string;
  focusKeyword: string | null;
  type?: string;
}

export interface SiteSignals {
  title?: string;
  description?: string;
  headings: string[];
}

export interface Topic {
  topic: string;
  weight: number;
}

export interface Competitor {
  name: string;
  mentions: number;
  /** "inferred" until the owner confirms or adds it. */
  source: "inferred" | "user";
}

export interface InferredProfile {
  name: string;
  summary: string;
  audience: string[];
  topics: Topic[];
  competitors: Competitor[];
}

const STOP = new Set(
  ("a an and are as at be but by can do does for from has have how i if in into is it its of on or our so than that the their then there these they this to up us was we what when where which who why will with without you your " +
    "vs versus about best top guide complete ultimate new free vs. via per b2b b2c saas").split(" "),
);

/** Capitalised words that start many titles but are not names. */
const NOT_NAMES = new Set(
  ("the a an best top how what why when where who which guide complete ultimate free new your our this that these those introduction intro " +
    "pricing price prices cost review reviews alternatives alternative competitors competitor competitive comparison compare versus vs " +
    "market marketing sales product products business strategy strategies software tool tools platform platforms template templates " +
    "example examples framework analysis report reports ai saas b2b b2c seo guide guides tips ways steps checklist playbook " +
    "january february march april may june july august september october november december " +
    "indirect direct manual smarter smart strategic countering tracking track monitoring automated hidden proven practical essential simple modern real " +
    "definitive comprehensive actionable effective powerful quick fast easy better why who which first next intelligence research insights").split(" "),
);

export const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/&amp;|&#0?38;/g, " ")
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/'s\b/g, "")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);

/**
 * Crude, consistent word folding so "tools"/"tool", "pricing"/"price" and "monitoring"/"monitor" compare equal. It is only ever used
 * as a comparison key; what people see keeps the original words. "analysis", "business" and "status" are left alone.
 */
export const stem = (word: string): string => {
  let t = word;
  if (t.length > 4 && t.endsWith("ies")) t = t.slice(0, -3) + "y";
  else if (t.length > 5 && t.endsWith("ing")) t = t.slice(0, -3);
  else if (t.length > 3 && t.endsWith("s") && !/(ss|is|us)$/.test(t)) t = t.slice(0, -1);
  if (t.length > 4 && t.endsWith("e")) t = t.slice(0, -1);
  return t;
};

export const contentTokens = (s: string): string[] => tokens(s).filter((t) => !STOP.has(t)).map(stem);

const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#8211;|&ndash;/g, "-")
    .replace(/&#8217;|&rsquo;/g, "'")
    .replace(/&nbsp;/g, " ");

const stripTags = (s: string) => decodeEntities(s.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]{0,500}>/g, " ")).replace(/\s+/g, " ").trim();

/** Pulls the title, description and headings out of a page. Bounded: input is capped and every pattern is non-nested. */
export function extractSiteSignals(htmlRaw: string): SiteSignals {
  const html = htmlRaw.slice(0, 400_000).replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, " ");
  const title = html.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i)?.[1];
  const metaTags = html.match(/<meta\b[^>]{0,600}>/gi) ?? [];
  let description: string | undefined;
  for (const tag of metaTags) {
    const key = tag.match(/\b(?:name|property)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase();
    const content = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1];
    if (content && (key === "description" || (key === "og:description" && !description))) {
      description = stripTags(content);
      if (key === "description") break;
    }
  }
  const headings: string[] = [];
  for (const m of html.matchAll(/<h([12])\b[^>]{0,300}>([\s\S]{0,400}?)<\/h\1>/gi)) {
    const t = stripTags(m[2] ?? "");
    if (t.length >= 4 && t.length <= 160 && !headings.includes(t)) headings.push(t);
    if (headings.length >= 12) break;
  }
  return { ...(title ? { title: stripTags(title) } : {}), ...(description ? { description } : {}), headings };
}

function projectName(signals: SiteSignals, siteUrl: string): string {
  const bare = (n: string) => n.replace(/\s+(blog|news|docs|help|support|resources|insights|journal)$/i, "").trim();
  const fromTitle = signals.title?.split(/\s+[-|–—:]\s+/)[0]?.trim();
  if (fromTitle && bare(fromTitle).length >= 2 && fromTitle.length <= 40) return bare(fromTitle);
  const host = new URL(siteUrl).hostname.replace(/^www\./, "").split(".");
  const label = host.length > 2 ? host[host.length - 3]! : host[0]!;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function inferAudience(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(?:built for|designed for|made for|helps?|for)\s+([a-z0-9][^.;:!?]{5,80})/gi)) {
    const v = m[1]!.replace(/\s+(?:to|that|who|with)\s.*$/i, "").trim();
    if (v.split(" ").length >= 2 && v.split(" ").length <= 9 && !out.some((o) => o.toLowerCase() === v.toLowerCase())) out.push(v);
    if (out.length >= 3) break;
  }
  return out;
}

function inferTopics(pages: PageLite[]): Topic[] {
  const score = new Map<string, number>();
  const surface = new Map<string, Map<string, number>>();
  const bump = (key: string, shown: string, by: number) => {
    score.set(key, (score.get(key) ?? 0) + by);
    const forms = surface.get(key) ?? new Map<string, number>();
    forms.set(shown, (forms.get(shown) ?? 0) + by);
    surface.set(key, forms);
  };
  for (const p of pages) {
    const seen = new Set<string>();
    const add = (words: string[], by: number) => {
      const key = words.map(stem).join(" ");
      if (!seen.has(key)) {
        seen.add(key);
        bump(key, words.join(" "), by);
      }
    };
    // a page's chosen focus keyword is the strongest statement of what the page is about
    if (p.focusKeyword) {
      const fk = tokens(p.focusKeyword);
      if (fk.length >= 1 && fk.length <= 5 && !STOP.has(fk[0]!) && !STOP.has(fk[fk.length - 1]!)) add(fk, 2);
    }
    const t = tokens(p.title);
    for (let n = 2; n <= 3; n++) {
      for (let i = 0; i + n <= t.length; i++) {
        const gram = t.slice(i, i + n);
        if (STOP.has(gram[0]!) || STOP.has(gram[n - 1]!)) continue;
        if (gram.some((w) => /^\d+$/.test(w))) continue;
        add(gram, 1);
      }
    }
  }
  const ranked = [...score.entries()].filter(([, s]) => s >= 2).sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  const kept: [string, number][] = [];
  const contains = (long: string, short: string) => ` ${long} `.includes(` ${short} `);
  for (const [key, s] of ranked) {
    // drop a phrase that is just a piece of a kept, longer, almost-as-frequent one ("competitive pricing" inside "competitive pricing software")
    if (kept.some(([k, ks]) => contains(k, key) && s <= ks * 1.5)) continue;
    // and drop a kept shorter piece when this longer phrase is nearly as frequent
    for (let i = kept.length - 1; i >= 0; i--) {
      if (contains(key, kept[i]![0]) && kept[i]![1] <= s * 1.5) kept.splice(i, 1);
    }
    kept.push([key, s]);
    if (kept.length >= 14) break;
  }
  const max = kept[0]?.[1] ?? 1;
  return kept.map(([key, s]) => {
    const forms = [...(surface.get(key) ?? new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1]);
    return { topic: forms[0]?.[0] ?? key, weight: Math.round((s / max) * 100) / 100 };
  });
}

const NAME = String.raw`([A-Z][A-Za-z0-9.&'-]*(?:\s+[A-Z][A-Za-z0-9.&'-]*)?)`;

function inferCompetitors(pages: PageLite[], ownName: string): Competitor[] {
  const explicit = new Map<string, number>();
  const bare = new Map<string, number>();
  const own = ownName.toLowerCase();
  const clean = (raw: string | undefined): string | null => {
    if (!raw) return null;
    const parts = raw.replace(/[.,:;]+$/, "").trim().split(/\s+/);
    while (parts.length > 0 && NOT_NAMES.has(parts[0]!.toLowerCase())) parts.shift();
    while (parts.length > 0 && NOT_NAMES.has(parts[parts.length - 1]!.toLowerCase())) parts.pop();
    const name = parts.join(" ");
    return name.length < 3 || name.toLowerCase() === own || own.startsWith(name.toLowerCase()) ? null : name;
  };
  const bump = (m: Map<string, number>, raw: string | undefined) => {
    const name = clean(raw);
    if (name) m.set(name, (m.get(name) ?? 0) + 1);
  };
  const vs = new RegExp(`${NAME}\\s+(?:[Vv]s\\.?|[Vv]ersus)\\s+${NAME}`, "g");
  const altTo = new RegExp(`[Aa]lternatives?\\s+to\\s+${NAME}`, "g");
  const altOf = new RegExp(`${NAME}\\s+[Aa]lternatives?\\b`, "g");
  for (const p of pages) {
    for (const m of p.title.matchAll(vs)) {
      bump(explicit, m[1]);
      bump(explicit, m[2]);
    }
    for (const m of p.title.matchAll(altTo)) bump(explicit, m[1]);
    for (const m of p.title.matchAll(altOf)) bump(bare, m[1]);
  }
  const all = new Map<string, number>();
  for (const [n, c] of explicit) all.set(n, (all.get(n) ?? 0) + c);
  for (const [n, c] of bare) all.set(n, (all.get(n) ?? 0) + c);
  return [...all.entries()]
    .filter(([n, c]) => explicit.has(n) || c >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 15)
    .map(([name, mentions]) => ({ name, mentions, source: "inferred" as const }));
}

export function inferProfile(pages: PageLite[], signals: SiteSignals, siteUrl: string): InferredProfile {
  const name = projectName(signals, siteUrl);
  const summary = signals.description ?? signals.headings.slice(0, 2).join(". ");
  const audience = inferAudience([signals.description ?? "", signals.title ?? ""].join(". "));
  return { name, summary, audience, topics: inferTopics(pages), competitors: inferCompetitors(pages, name) };
}
