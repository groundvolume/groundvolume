// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
export type Technique =
  | "direct"
  | "alpha"
  | "digits"
  | "questions"
  | "questions_extended"
  | "questions_intl"
  | "modifiers"
  | "prepositions";

export interface PlannedQuery {
  query: string;
  technique: Technique;
}

const ALPHA = "abcdefghijklmnopqrstuvwxyz".split("");
const DIGITS = "0123456789".split("");
/**
 * English question prefixes that work on noun-phrase seeds. Measured on Google over 63 seeds
 * (D0 pilot + run 2, 2026-09-30/10-01): empty rate was what 1.6%, is 1.6%, how 4.8%, are 6.3%, does 6.3%.
 * This is the default `questions` technique.
 */
export const QUESTION_WORDS_CORE = ["what", "is", "how", "are", "does"];
/**
 * Weaker English prefixes, kept as the optional `questions_extended` technique. Same measurement:
 * can 17.5%, will 17.5%, why 19%, who 22%, where 22%, when 24%, should 30% empty. They read as
 * ungrammatical in front of a noun phrase ("when technical seo checklist"), and the empty rate rises
 * with seed length (5% for 1-word seeds, 12% for 2 words, 31% for 3 words).
 */
export const QUESTION_WORDS_EXTENDED = ["can", "will", "why", "who", "where", "when", "should"];
/**
 * Non-English question prefixes: my own translations, NOT reviewed by native speakers, and the
 * measurement is too thin to tune (run 2 had one or two seeds per language; about half of these
 * requests returned nothing). Offered only as the opt-in `questions_intl` technique; the default
 * `questions` technique emits nothing for non-English seeds. A language with no entry is skipped.
 * Natural templates reviewed by a native speaker ("how to ...", "what is ...") would likely work better
 * than question word + noun phrase.
 */
export const QUESTION_WORDS_INTL: Record<string, string[]> = {
  es: ["qué", "cómo", "cuándo", "dónde", "por qué", "quién", "cuál", "cuánto"],
  fr: ["qu'est-ce que", "comment", "quand", "où", "pourquoi", "qui", "quel", "combien"],
  de: ["was", "wie", "wann", "wo", "warum", "wer", "welche", "wieviel"],
  pt: ["o que", "como", "quando", "onde", "por que", "quem", "qual", "quanto"],
  it: ["cosa", "come", "quando", "dove", "perché", "chi", "quale", "quanto"],
  nl: ["wat", "hoe", "wanneer", "waar", "waarom", "wie", "welke", "hoeveel"],
  sv: ["vad", "hur", "när", "var", "varför", "vem", "vilken"],
  pl: ["co", "jak", "kiedy", "gdzie", "dlaczego", "kto", "który"],
};
/** Suffix modifiers: appended after the seed. */
const MODIFIER_SUFFIXES = ["vs", "versus", "for", "with", "without", "near me", "alternative", "cheap", "free", "review"];
/** Prefix modifier: "best <seed>". */
const MODIFIER_PREFIXES = ["best"];
const PREPOSITIONS = ["to", "in", "on", "of", "from", "like"];

export const PLAN_PRESETS: Record<"pilot" | "full", Technique[]> = {
  /** direct + a-z + 5 core question words = 32 requests per English seed per engine (27 for other languages). */
  pilot: ["direct", "alpha", "questions"],
  /** everything for English: 66 requests per seed per engine; other languages also get the unreviewed question list. */
  full: ["direct", "alpha", "digits", "questions", "questions_extended", "modifiers", "prepositions", "questions_intl"],
};

/**
 * Build the request list for one seed. Wildcards (`*`, `_`) are deliberately absent:
 * the endpoint ignores them (2026-09-30 live test).
 */
export function buildQueries(seed: string, techniques: Technique[], language = "en"): PlannedQuery[] {
  const s = seed.trim();
  const out: PlannedQuery[] = [];
  for (const t of techniques) {
    switch (t) {
      case "direct":
        out.push({ query: s, technique: t });
        break;
      case "alpha":
        for (const c of ALPHA) out.push({ query: `${s} ${c}`, technique: t });
        break;
      case "digits":
        for (const c of DIGITS) out.push({ query: `${s} ${c}`, technique: t });
        break;
      case "questions":
        if (language === "en") for (const w of QUESTION_WORDS_CORE) out.push({ query: `${w} ${s}`, technique: t });
        break;
      case "questions_extended":
        if (language === "en") for (const w of QUESTION_WORDS_EXTENDED) out.push({ query: `${w} ${s}`, technique: t });
        break;
      case "questions_intl":
        if (language !== "en") for (const w of QUESTION_WORDS_INTL[language] ?? []) out.push({ query: `${w} ${s}`, technique: t });
        break;
      case "modifiers":
        for (const m of MODIFIER_SUFFIXES) out.push({ query: `${s} ${m}`, technique: t });
        for (const m of MODIFIER_PREFIXES) out.push({ query: `${m} ${s}`, technique: t });
        break;
      case "prepositions":
        for (const p of PREPOSITIONS) out.push({ query: `${s} ${p}`, technique: t });
        break;
    }
  }
  return out;
}

export interface SeedLine {
  phrase: string;
  language: string;
  country: string;
  /** free-text category used only to break results down in the report */
  category: string;
}

/** Seed file lines: `phrase | language | country | category`; language/country/category optional. `#` starts a comment. */
export function parseSeeds(text: string): SeedLine[] {
  const out: SeedLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [phrase, language, country, category] = line.split("|").map((p) => p.trim());
    if (!phrase) continue;
    out.push({ phrase, language: language || "en", country: country || "us", category: category || "general" });
  }
  return out;
}
