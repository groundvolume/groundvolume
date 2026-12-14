// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { contentTokens, type Competitor, type PageLite, type Topic } from "./infer";

export interface ProfileLike {
  name: string;
  topics: Topic[];
  competitors: Competitor[];
}

export interface PlannedSeed {
  phrase: string;
  reason: string;
}

const MAX_SEEDS = 80;

/**
 * Turns a (confirmed) project profile into discovery seeds: the project's own brand, each named competitor and the ways people
 * look for alternatives to it (confirmed ones only), and the project's recurring topics. Deterministic, and shown to the owner first.
 */
export function buildSeedPlan(profile: ProfileLike): PlannedSeed[] {
  const out: PlannedSeed[] = [];
  const seen = new Set<string>();
  const add = (phrase: string, reason: string) => {
    const p = phrase.replace(/\s+/g, " ").trim();
    const key = p.toLowerCase();
    if (p.length >= 3 && p.length <= 100 && !seen.has(key) && out.length < MAX_SEEDS) {
      seen.add(key);
      out.push({ phrase: p, reason });
    }
  };
  // Guessed competitors are only suggestions: nothing is searched for on a guess until the owner has confirmed it.
  const competitors = profile.competitors.filter((c) => c.source === "user").sort((a, b) => b.mentions - a.mentions);
  for (const c of competitors) {
    add(`${c.name} alternatives`, `competitor: ${c.name}`);
    add(`${c.name} pricing`, `competitor: ${c.name}`);
  }
  for (let i = 0; i + 1 < Math.min(competitors.length, 4); i++) add(`${competitors[i]!.name} vs ${competitors[i + 1]!.name}`, "competitor comparison");
  for (const c of competitors.slice(0, 6)) {
    add(`${c.name} review`, `competitor: ${c.name}`);
    add(`${c.name} competitors`, `competitor: ${c.name}`);
  }
  add(`${profile.name} alternatives`, "your own brand");
  add(`${profile.name} pricing`, "your own brand");
  add(`${profile.name} reviews`, "your own brand");
  for (const t of profile.topics) {
    add(t.topic, "your topic");
    add(`best ${t.topic} tools`, "your topic, buyer intent");
  }
  return out;
}

export type Intent = "comparison" | "buyer" | "resource" | "how-to" | "definition" | "career" | "other";
export type Gap = "uncovered" | "thin" | "covered";

export interface Opportunity {
  phrase: string;
  relevance: number;
  intent: Intent;
  gap: Gap;
  pagesCovering: number;
  matchedTopic: string | null;
  matchedCompetitor: string | null;
  priority: number;
}

const INTENT_WEIGHT: Record<Intent, number> = { comparison: 1.15, buyer: 1, resource: 0.9, "how-to": 0.8, definition: 0.5, career: 0.1, other: 0.6 };
const GAP_WEIGHT: Record<Gap, number> = { uncovered: 1, thin: 0.7, covered: 0.3 };

export function classifyIntent(phrase: string): Intent {
  const p = phrase.toLowerCase();
  // people looking for work or training are not buyers of a tool, whatever topic words the phrase shares with the project
  if (/\b(jobs?|careers?|salar(y|ies)|hiring|internships?|vacanc(y|ies)|courses?|certifications?|degrees?|resume|interview)\b/.test(p)) return "career";
  if (/^(how|ways to|steps to)\b/.test(p)) return "how-to";
  if (/\b(vs\.?|versus|alternatives?|compared? to)\b/.test(p)) return "comparison";
  const question = /^(what|why|who|when|which)\b/.test(p);
  if (/\bcompetitors\b/.test(p) && !question) return "comparison";
  if (/\b(meaning|definition|gcse)\b/.test(p)) return "definition";
  // someone after a ready-made template, framework or checklist wants a resource, which is good lead-magnet material
  if (/\b(templates?|frameworks?|checklists?|worksheets?|spreadsheets?|excel|powerpoint|ppt|matrix|charts?)\b/.test(p) && !question) return "resource";
  if (/\b(comparison|compare)\b/.test(p)) return "comparison";
  const strong = /\b(software|tools?|platform|apps?|best|top|reviews?|demo|services?|solutions?)\b/.test(p);
  if (question && !strong) return "definition";
  if (strong || /\b(pricing|price|cost|free)\b/.test(p)) return "buyer";
  if (/\bexamples?\b/.test(p)) return "definition";
  return "other";
}

/** Words that show a phrase is about software or competitive work rather than, say, drawing crayons. */
const CUE = /\b(software|platform|tools?|apps?|saas|ai|intelligence|competitive|battlecards?|enablement|monitor|monitoring|tracking|b2b)\b/i;

/** Ordinary words people add to any brand name. They say nothing about which sense of the name is meant. */
const BRAND_SHAPE = new Set("alternative alternatives pricing price prices cost vs versus competitor competitors review reviews login sign free demo comparison compare is does how much a the of for to and with".split(" "));

const nameRegex = (name: string) => new RegExp(`(^|[^a-z0-9])${name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`);

/** Words left in a phrase once the brand name and the ordinary words people add to any brand are taken out. */
function residualWords(phrase: string, name: string): string[] {
  const nameWords = new Set(name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  return phrase.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !nameWords.has(w) && !BRAND_SHAPE.has(w));
}

/**
 * A competitor whose name is also an ordinary word (Crayon) matches many unrelated phrases ("crayon alternative crossword"). Judged from the
 * discovered phrases themselves: a phrase containing the name is "explained" if it has a sign of software or competitive work, names another
 * competitor, is a comparison ("vs"), or is a plain brand search ("klue pricing", "klue alternatives"). If fewer than 30% of at least eight
 * phrases are explained, the name is ambiguous and needs that context to count. Measured on real data: Crayon 15%, Klue 56%, Kompyte 76%.
 */
export function ambiguousCompetitors(phrases: string[], profile: ProfileLike): Set<string> {
  const out = new Set<string>();
  const others = profile.competitors.map((c) => ({ name: c.name, re: nameRegex(c.name) }));
  for (const c of profile.competitors) {
    const re = nameRegex(c.name);
    let n = 0;
    let explained = 0;
    for (const p of phrases) {
      const lower = p.toLowerCase();
      if (!re.test(lower)) continue;
      n++;
      const hasOther = others.some((o) => o.name !== c.name && o.re.test(lower));
      if (CUE.test(p) || hasOther || /\b(vs|versus)\b/.test(lower) || residualWords(p, c.name).length === 0) explained++;
    }
    if (n >= 8 && explained / n < 0.3) out.add(c.name);
  }
  return out;
}

const containment = (needle: string[], haystack: Set<string>) => (needle.length === 0 ? 0 : needle.filter((t) => haystack.has(t)).length / needle.length);

/**
 * How much a discovered phrase matters to THIS project: how closely it touches the project's topics or named competitors, what the
 * searcher is probably trying to do, and whether the project's own pages already cover it. Frequency is deliberately not used:
 * generic textbook phrases repeat a lot and say little about what the project's buyers want.
 */
export function scoreCandidate(phrase: string, profile: ProfileLike, pages: PageLite[], ambiguous: Set<string> = new Set()): Opportunity {
  const tokensOf = contentTokens(phrase);
  const set = new Set(tokensOf);
  const lower = phrase.toLowerCase();

  let competitor: string | null = null;
  let competitorNeedsContext = false;
  for (const c of profile.competitors) {
    if (c.name.length >= 3 && nameRegex(c.name).test(lower)) {
      const otherNamed = profile.competitors.some((o) => o.name !== c.name && nameRegex(o.name).test(lower));
      // an ambiguous name only counts with context: software words, or another named competitor in the same phrase
      if (ambiguous.has(c.name) && !CUE.test(phrase) && !otherNamed) {
        competitorNeedsContext = true;
        continue;
      }
      competitor = c.name;
      break;
    }
  }
  let matchedTopic: string | null = null;
  let topicScore = 0;
  for (const t of profile.topics) {
    const need = contentTokens(t.topic);
    if (need.length === 0) continue;
    const share = containment(need, set);
    // a partial overlap counts less and only for longer topics; one shared word is never enough to call two phrases related
    const s = share === 1 ? t.weight : need.length >= 3 && share >= 0.67 ? t.weight * 0.5 : 0;
    if (s > topicScore) {
      topicScore = s;
      matchedTopic = t.topic;
    }
  }
  const base = competitor ? Math.max(0.9, topicScore) : topicScore * 0.85;
  // a bare ambiguous name ("crayon alternative crossword") is not evidence of anything about this project
  const relevance = Math.round(Math.min(1, competitorNeedsContext && !competitor ? Math.min(base, 0.25) : base) * 100) / 100;

  const intent = classifyIntent(phrase);
  // only filler words are ignored when judging coverage: "tools" or "software" is part of what the searcher wants, so a page about the topic alone does not cover it
  const core = tokensOf.filter((t) => !["free", "best", "top"].includes(t));
  let pagesCovering = 0;
  if (core.length > 0) {
    for (const p of pages) {
      const pageSet = new Set(contentTokens(`${p.title} ${p.focusKeyword ?? ""}`));
      if (containment(core, pageSet) >= 0.8) pagesCovering++;
    }
  }
  const gap: Gap = pagesCovering >= 3 ? "covered" : pagesCovering >= 1 ? "thin" : "uncovered";
  const priority = Math.round(relevance * INTENT_WEIGHT[intent] * GAP_WEIGHT[gap] * 100) / 100;
  return { phrase, relevance, intent, gap, pagesCovering, matchedTopic, matchedCompetitor: competitor, priority };
}
