// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { SightingAggregator, classifyPhrase, isQuestionPhrase } from "../src/discovery/pipeline";

const ctx = { language: "en", seedPhrase: "standing desk" };

describe("classifyPhrase", () => {
  it("accepts a normal suggestion and normalises it", () => {
    const c = classifyPhrase("  Standing   Desk Converter ", ctx);
    expect(c).toMatchObject({ phrase: "standing desk converter", reject: null, isQuestion: false });
    expect(c.canonicalKey).toBe("converter desk standing");
  });

  it("strips markup left by JSONP endpoints", () => {
    expect(classifyPhrase("standing desk <b>mat</b>", ctx).phrase).toBe("standing desk mat");
  });

  it("rejects the seed itself, including plural and word-order variants", () => {
    expect(classifyPhrase("standing desk", ctx).reject).toBe("same_as_seed");
    expect(classifyPhrase("standing desks", ctx).reject).toBe("same_as_seed");
    expect(classifyPhrase("desk standing", ctx).reject).toBe("same_as_seed");
  });

  it("rejects empty, over-long and URL-like phrases, each with its reason", () => {
    expect(classifyPhrase("   ", ctx).reject).toBe("empty");
    expect(classifyPhrase("a".repeat(81), ctx).reject).toBe("too_long");
    expect(classifyPhrase("one two three four five six seven eight nine ten eleven", ctx).reject).toBe("too_long");
    expect(classifyPhrase("standing desk at www.example.com", ctx).reject).toBe("url_like");
    expect(classifyPhrase("buy standing desk example.com", ctx).reject).toBe("url_like");
    expect(classifyPhrase("https://example.com/desk", ctx).reject).toBe("url_like");
  });

  it("rejects phrases with no letters and obvious gibberish", () => {
    expect(classifyPhrase("12345 678", ctx).reject).toBe("no_letters");
    expect(classifyPhrase("standing desk aaaaaaa", ctx).reject).toBe("gibberish");
    expect(classifyPhrase(`standing desk ${"x".repeat(35)}`, ctx).reject).toBe("gibberish");
  });

  it("applies the per-caller blocklist on whole words or phrases only", () => {
    const c = { ...ctx, blocklist: ["Acme", "rival corp"] };
    expect(classifyPhrase("acme standing desk", c).reject).toBe("blocklisted");
    expect(classifyPhrase("standing desk rival corp review", c).reject).toBe("blocklisted");
    expect(classifyPhrase("acmeology desk", c).reject).toBeNull(); // not a whole word
    expect(classifyPhrase("standing desk mat", c).reject).toBeNull();
  });

  it("does not use a blocklist that is empty or absent", () => {
    expect(classifyPhrase("standing desk mat", { ...ctx, blocklist: [] }).reject).toBeNull();
  });

  it("keeps the phrase and key on rejected results so they can be stored with a reason", () => {
    const c = classifyPhrase("standing desk at www.example.com", ctx);
    expect(c.phrase).toBe("standing desk at www.example.com");
    expect(c.canonicalKey).not.toBe("");
  });
});

describe("isQuestionPhrase", () => {
  it("detects English question phrases and trailing question marks", () => {
    expect(isQuestionPhrase("how to choose a standing desk")).toBe(true);
    expect(isQuestionPhrase("Is a standing desk worth it")).toBe(true);
    expect(isQuestionPhrase("standing desk how")).toBe(false);
    expect(isQuestionPhrase("do standing desks help?")).toBe(true);
  });
  it("uses the unreviewed per-language lists for other languages, never English words", () => {
    expect(isQuestionPhrase("cómo elegir un escritorio de pie", "es")).toBe(true);
    expect(isQuestionPhrase("wie wählt man einen laptop", "de")).toBe(true);
    expect(isQuestionPhrase("how to choose a desk", "es")).toBe(false);
    expect(isQuestionPhrase("योग कक्षा", "hi")).toBe(false); // no list for the language
  });
});

describe("SightingAggregator", () => {
  const s = (over: Partial<Parameters<SightingAggregator["add"]>[0]> = {}) => ({
    phrase: "standing desk mat",
    canonicalKey: "desk mat standing",
    isQuestion: false,
    reject: null,
    source: "google_suggest",
    seedId: 1,
    rank: 3,
    relevance: 600,
    ...over,
  });

  it("merges repeats of the same candidate, source and seed, keeping the best rank and max relevance", () => {
    const a = new SightingAggregator();
    a.add(s({ rank: 5, relevance: 500 }));
    a.add(s({ rank: 2, relevance: 650 }));
    a.add(s({ rank: 9, relevance: null }));
    const out = a.drain();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ count: 3, bestRank: 2, maxRelevance: 650 });
  });

  it("keeps different sources and different seeds apart", () => {
    const a = new SightingAggregator();
    a.add(s());
    a.add(s({ source: "youtube_suggest" }));
    a.add(s({ seedId: 2 }));
    a.add(s({ seedId: null }));
    expect(a.drain()).toHaveLength(4);
  });

  it("drain empties the buffer, and acceptedKeys ignores rejected phrases", () => {
    const a = new SightingAggregator();
    a.add(s());
    a.add(s({ canonicalKey: "bad", reject: "url_like" }));
    expect(a.size).toBe(2);
    expect(a.acceptedKeys()).toBe(1);
    a.drain();
    expect(a.size).toBe(0);
  });
});
