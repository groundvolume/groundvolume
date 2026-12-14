// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { PLAN_PRESETS, buildQueries, parseSeeds } from "../src/d0/expand";
import { canonicalKey, engineOverlap, isQuestion, summariseEngine, type RequestRecord } from "../src/d0/metrics";
import { parseBingSuggest, parseGoogleSuggest, parseYoutubeSuggest } from "../src/d0/parsers";
import { isAllowed, parseRobots } from "../src/d0/robots";

describe("parseGoogleSuggest", () => {
  it("parses client=chrome output with relevance and type metadata", () => {
    const raw = JSON.stringify(["standing desk", ["standing desk converter", "standing desk mat"], [], { "google:suggestrelevance": [1300, 1250], "google:suggesttype": ["QUERY", "QUERY"] }]);
    const r = parseGoogleSuggest(raw);
    expect(r).toEqual({
      ok: true,
      suggestions: [
        { text: "standing desk converter", rank: 1, relevance: 1300, type: "QUERY" },
        { text: "standing desk mat", rank: 2, relevance: 1250, type: "QUERY" },
      ],
    });
  });

  it("finds the metadata object at index 4, as in the real client=chrome response", () => {
    // Structure observed live on 2026-09-30: [query, suggestions, ["", ""], [], {metadata}]
    const raw = JSON.stringify([
      "standing desk",
      ["standing desk converter", "standing desk mat"],
      ["", ""],
      [],
      { "google:suggestrelevance": [601, 600], "google:suggesttype": ["QUERY", "QUERY"], "google:suggestsubtypes": [[512], [433]], "google:verbatimrelevance": 1300 },
    ]);
    const r = parseGoogleSuggest(raw);
    expect(r).toEqual({
      ok: true,
      suggestions: [
        { text: "standing desk converter", rank: 1, relevance: 601, type: "QUERY" },
        { text: "standing desk mat", rank: 2, relevance: 600, type: "QUERY" },
      ],
    });
  });

  it("parses client=firefox output (no metadata) and strips the XSSI guard", () => {
    const raw = `)]}'\n${JSON.stringify(["q", ["q one", "q two"]])}`;
    const r = parseGoogleSuggest(raw);
    expect(r.ok && r.suggestions.map((s) => s.text)).toEqual(["q one", "q two"]);
  });

  it("strips <b> tags and entities from suggestions", () => {
    const r = parseGoogleSuggest(JSON.stringify(["q", ["q <b>tools</b> &amp; apps"]]));
    expect(r.ok && r.suggestions[0]!.text).toBe("q tools & apps");
  });

  it("classifies an HTML block page as html, NOT as an empty result", () => {
    expect(parseGoogleSuggest("<!DOCTYPE html><html><body>unusual traffic</body></html>")).toEqual({ ok: false, reason: "html" });
    expect(parseGoogleSuggest("  <html lang=en>")).toEqual({ ok: false, reason: "html" });
  });

  it("classifies junk as not_json and wrong structure as shape", () => {
    expect(parseGoogleSuggest("hello")).toEqual({ ok: false, reason: "not_json" });
    expect(parseGoogleSuggest(JSON.stringify({ a: 1 }))).toEqual({ ok: false, reason: "shape" });
    expect(parseGoogleSuggest(JSON.stringify(["q", "not an array"]))).toEqual({ ok: false, reason: "shape" });
  });

  it("returns ok with zero suggestions for a legitimately empty list (sensitive queries)", () => {
    expect(parseGoogleSuggest(JSON.stringify(["q", []]))).toEqual({ ok: true, suggestions: [] });
  });
});

describe("parseBingSuggest", () => {
  it("parses osjson output", () => {
    const r = parseBingSuggest(JSON.stringify(["crm", ["crm software", "crm definition"]]));
    expect(r.ok && r.suggestions.map((s) => s.text)).toEqual(["crm software", "crm definition"]);
  });
  it("rejects HTML and bad shapes", () => {
    expect(parseBingSuggest("<html></html>")).toEqual({ ok: false, reason: "html" });
    expect(parseBingSuggest("{}")).toEqual({ ok: false, reason: "shape" });
  });
});

describe("parseYoutubeSuggest", () => {
  it("unwraps JSONP and strips <b> tags", () => {
    const raw = `window.google.ac.h(${JSON.stringify(["guitar", [["guitar <b>lessons</b>", 0, [512]], ["guitar chords", 0, [433]]], { k: 1 }])})`;
    const r = parseYoutubeSuggest(raw);
    expect(r.ok && r.suggestions.map((s) => s.text)).toEqual(["guitar lessons", "guitar chords"]);
  });
  it("also accepts bare JSON arrays", () => {
    const r = parseYoutubeSuggest(JSON.stringify(["guitar", ["guitar tabs"]]));
    expect(r.ok && r.suggestions[0]!.text).toBe("guitar tabs");
  });
  it("rejects HTML", () => {
    expect(parseYoutubeSuggest("<!doctype html>")).toEqual({ ok: false, reason: "html" });
  });
});

describe("buildQueries", () => {
  it("pilot plan is 1 + 26 + 5 core question words = 32 requests per English seed", () => {
    expect(buildQueries("standing desk", PLAN_PRESETS.pilot)).toHaveLength(32);
  });
  it("the default question set is the five prefixes that measured best (what, is, how, are, does)", () => {
    const q = buildQueries("crm", ["questions"]).map((x) => x.query);
    expect(q).toEqual(["what crm", "is crm", "how crm", "are crm", "does crm"]);
  });
  it("the extended set holds the weaker prefixes and only applies to English", () => {
    const q = buildQueries("crm", ["questions_extended"]).map((x) => x.query);
    expect(q).toEqual(["can crm", "will crm", "why crm", "who crm", "where crm", "when crm", "should crm"]);
    expect(buildQueries("logiciel", ["questions_extended"], "fr")).toEqual([]);
  });
  it("full plan is 66 requests per seed", () => {
    expect(buildQueries("standing desk", PLAN_PRESETS.full)).toHaveLength(66);
  });
  it("builds the expected forms and never emits wildcard characters", () => {
    const q = buildQueries("crm", PLAN_PRESETS.full).map((x) => x.query);
    expect(q).toContain("crm");
    expect(q).toContain("crm a");
    expect(q).toContain("crm 7");
    expect(q).toContain("how crm");
    expect(q).toContain("crm vs");
    expect(q).toContain("best crm");
    expect(q).toContain("crm near me");
    expect(q.some((x) => x.includes("*") || x.includes("_"))).toBe(false);
  });
  it("never sends English question words to a non-English seed (regression: D0 pilot did, and 9 of 12 came back empty)", () => {
    for (const technique of ["questions", "questions_extended"] as const) {
      expect(buildQueries("escritorio de pie", [technique], "es")).toEqual([]);
    }
    const intl = buildQueries("escritorio de pie", ["questions_intl"], "es").map((x) => x.query);
    expect(intl).toContain("cómo escritorio de pie");
    expect(intl.some((x) => /^(who|what|when|where|why|how|can|is|are|does|should|will) /.test(x))).toBe(false);
  });
  it("the international question list is opt-in, and skipped for English and for unsupported languages", () => {
    expect(buildQueries("crm", ["questions_intl"], "en")).toEqual([]);
    expect(buildQueries("योग कक्षा", ["questions_intl"], "hi")).toEqual([]);
    // other techniques still run
    expect(buildQueries("योग कक्षा", ["direct", "questions"], "hi")).toHaveLength(1);
  });
  it("defaults to English when no language is given", () => {
    expect(buildQueries("crm", ["questions"]).map((x) => x.query)).toContain("how crm");
  });
  it("tags each request with its technique", () => {
    const q = buildQueries("crm", ["direct", "questions"]);
    expect(q[0]).toEqual({ query: "crm", technique: "direct" });
    expect(q.filter((x) => x.technique === "questions")).toHaveLength(5);
  });
});

describe("parseSeeds", () => {
  it("parses optional language, country and category and skips comments and blanks", () => {
    const seeds = parseSeeds("# comment\n\nstanding desk\nescritorio de pie | es | es | spanish\r\ncrm software|en|gb|b2b\n");
    expect(seeds).toEqual([
      { phrase: "standing desk", language: "en", country: "us", category: "general" },
      { phrase: "escritorio de pie", language: "es", country: "es", category: "spanish" },
      { phrase: "crm software", language: "en", country: "gb", category: "b2b" },
    ]);
  });
});

describe("robots", () => {
  const rules = parseRobots("User-agent: *\nDisallow: /search\nAllow: /search/about\nDisallow: /private*.json$\n");
  it("applies longest-match, Allow over Disallow on ties, wildcards and anchors", () => {
    expect(isAllowed(rules, "/complete/search?q=x")).toBe(true);
    expect(isAllowed(rules, "/search?q=x")).toBe(false);
    expect(isAllowed(rules, "/search/about")).toBe(true);
    expect(isAllowed(rules, "/private/data.json")).toBe(false);
    expect(isAllowed(rules, "/private/data.jsonx")).toBe(true);
  });
  it("treats a blanket Disallow: / as disallowing everything (DuckDuckGo, Amazon, eBay case)", () => {
    const r = parseRobots("User-agent: *\nDisallow: /\n");
    expect(isAllowed(r, "/ac/?q=x")).toBe(false);
  });
  it("treats an empty Disallow as allowing everything and missing groups as allowed", () => {
    expect(isAllowed(parseRobots("User-agent: *\nDisallow:\n"), "/anything")).toBe(true);
    expect(isAllowed(parseRobots(""), "/anything")).toBe(true);
  });
  it("prefers a specific user-agent group over *", () => {
    const r = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: GroundvolumeD0\nDisallow:\n", "GroundvolumeD0/0.1");
    expect(isAllowed(r, "/x")).toBe(true);
  });
  it("ignores comments", () => {
    const r = parseRobots("User-agent: * # everyone\nDisallow: /x # nope\n");
    expect(isAllowed(r, "/x/y")).toBe(false);
  });
});

describe("canonicalKey and isQuestion", () => {
  it("merges plural, word order and stop-word variants", () => {
    const k = canonicalKey("standing desks");
    expect(canonicalKey("standing desk")).toBe(k);
    expect(canonicalKey("desk standing")).toBe(k);
    expect(canonicalKey("the standing desk")).toBe(k);
    expect(canonicalKey("desk for standing")).toBe(k);
  });
  it("keeps genuinely different phrases apart", () => {
    expect(canonicalKey("standing desk")).not.toBe(canonicalKey("standing desk mat"));
    expect(canonicalKey("glass")).toBe("glass"); // double-s not singularised
  });
  it("detects question-shaped phrases", () => {
    expect(isQuestion("how to choose a standing desk")).toBe(true);
    expect(isQuestion("Is a standing desk worth it")).toBe(true);
    expect(isQuestion("standing desk how")).toBe(false);
  });
});

function rec(p: Partial<RequestRecord>): RequestRecord {
  return { engine: "google", seed: "s1", category: "general", technique: "alpha", query: "q", outcome: "ok", httpStatus: 200, latencyMs: 100, suggestions: [], ...p };
}

describe("summariseEngine", () => {
  it("counts unique canonical suggestions, duplicates, questions and per-technique yield", () => {
    const records = [
      rec({ technique: "direct", suggestions: ["standing desk", "standing desks", "how to use a standing desk"] }),
      rec({ technique: "alpha", suggestions: ["desk standing", "standing desk mat"] }),
      rec({ technique: "alpha", outcome: "empty", suggestions: [], seed: "s2", category: "health" }),
    ];
    const s = summariseEngine("google", records);
    expect(s.requests).toBe(3);
    expect(s.outcomes).toEqual({ ok: 2, empty: 1 });
    expect(s.suggestionsTotal).toBe(5);
    // standing desk / standing desks / desk standing collapse to one key; + question + mat = 3 canonical
    expect(s.uniqueCanonical).toBe(3);
    expect(s.duplicateRate).toBeCloseTo(1 - 3 / 5);
    expect(s.questionShare).toBeCloseTo(1 / 5);
    expect(s.byTechnique.direct).toMatchObject({ requests: 1, avgSuggestions: 3, newCanonicalPerRequest: 2 });
    expect(s.byTechnique.alpha!.requests).toBe(2);
    expect(s.emptyBySeedCategory.health).toEqual({ requests: 1, empty: 1 });
  });

  it("builds a saturation curve in blocks of 50 requests", () => {
    const records: RequestRecord[] = [];
    for (let i = 0; i < 120; i++) records.push(rec({ suggestions: [`phrase ${i < 50 ? i : 1}`] }));
    const s = summariseEngine("google", records);
    expect(s.saturation).toHaveLength(3);
    expect(s.saturation[0]).toBeGreaterThan(s.saturation[1]!); // later blocks add fewer new keys
  });

  it("ignores other engines' records", () => {
    const s = summariseEngine("bing", [rec({ engine: "google", suggestions: ["x y"] }), rec({ engine: "bing", suggestions: ["a b"] })]);
    expect(s.requests).toBe(1);
  });
});

describe("engineOverlap", () => {
  it("is the mean per-seed Jaccard overlap of canonical sets", () => {
    const records = [
      rec({ engine: "google", seed: "s1", suggestions: ["a one", "b two"] }),
      rec({ engine: "bing", seed: "s1", suggestions: ["a one", "c three"] }),
    ];
    expect(engineOverlap(records, "google", "bing")).toBeCloseTo(1 / 3);
  });
  it("is null when there is nothing to compare", () => {
    expect(engineOverlap([], "google", "bing")).toBeNull();
  });
});
