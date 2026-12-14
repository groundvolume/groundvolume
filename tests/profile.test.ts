// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountService } from "../src/accounts";
import { createApp } from "../src/app";
import { ConnectionService } from "../src/connections";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { DiscoveryStore } from "../src/discovery/store";
import type { HttpGet } from "../src/net";
import { extractSiteSignals, inferProfile, type PageLite } from "../src/profile/infer";
import { ambiguousCompetitors, buildSeedPlan, classifyIntent, scoreCandidate } from "../src/profile/plan";
import { ConfirmedProfileExistsError, ProfileService } from "../src/profile/service";
import type { KeywordVolumeProvider } from "../src/providers/types";
import { PropertyService } from "../src/properties";
import { volumeFactor, winFactor } from "../src/profile/service";
import { KeywordService } from "../src/service";
import { Vault } from "../src/vault";
import { createTestDb } from "./helpers/db";

const pg = (title: string, focusKeyword: string | null = null): PageLite => ({ title, focusKeyword, type: "post" });

/** A blog that sells competitive intelligence software and writes about pricing, battlecards and its rivals. */
const BLOG: PageLite[] = [
  pg("Klue vs Crayon: Which Competitive Intelligence Platform Fits a Small Team?", "klue vs crayon"),
  pg("Best Klue Alternatives in 2026", "klue alternatives"),
  pg("Crayon Alternatives for Startups", "crayon alternatives"),
  pg("What Is Competitive Intelligence?", "competitive intelligence"),
  pg("How to Build a Competitive Intelligence Program", "competitive intelligence program"),
  pg("Competitive Pricing Strategy for SaaS", "competitive pricing"),
  pg("Competitive Pricing Examples", "competitive pricing"),
  pg("How to Track Competitor Pricing", "competitor pricing"),
  pg("Competitor Pricing Analysis Template", "competitor pricing"),
  pg("Sales Battlecards That Reps Actually Use", "sales battlecards"),
  pg("Battlecard Template for B2B SaaS", "battlecard template"),
  pg("Win Loss Analysis: A Practical Guide", "win loss analysis"),
  pg("Win Loss Analysis Template", "win loss analysis"),
  pg("Why Your Competitive Intelligence Fails", null),
  pg("Editorial Standards", null),
];

const PROFILE = (extra: Partial<Parameters<typeof scoreCandidate>[1]> = {}) => ({
  name: "Acme",
  topics: [
    { topic: "competitive intelligence", weight: 1 },
    { topic: "competitor pricing", weight: 0.9 },
    { topic: "sales battlecard", weight: 0.8 },
    { topic: "win loss analysis", weight: 0.7 },
  ],
  competitors: [
    { name: "Klue", mentions: 3, source: "user" as const },
    { name: "Crayon", mentions: 3, source: "user" as const },
  ],
  ...extra,
});

describe("extracting what a site says about itself", () => {
  it("reads title, description and headings, ignoring scripts and styles, and decodes entities", () => {
    const html = `<!doctype html><html><head><title>Acme &#8211; Competitive Intelligence Platform</title>
      <meta name="description" content="Track competitors for B2B SaaS teams &amp; founders.">
      <meta property="og:description" content="OG text"><style>h1{color:red}</style><script>var x="<h1>not me</h1>"</script></head>
      <body><h1>Know what your <b>competitors</b> do</h1><h2>Pricing alerts</h2><h2>Pricing alerts</h2></body></html>`;
    const s = extractSiteSignals(html);
    expect(s.title).toBe("Acme - Competitive Intelligence Platform");
    expect(s.description).toBe("Track competitors for B2B SaaS teams & founders.");
    expect(s.headings).toEqual(["Know what your competitors do", "Pricing alerts"]);
  });

  it("falls back to the og:description and copes with junk and huge input", () => {
    expect(extractSiteSignals('<meta property="og:description" content="Only OG">').description).toBe("Only OG");
    expect(extractSiteSignals("not html at all")).toEqual({ headings: [] });
    const big = "<h2>" + "x".repeat(100) + "</h2>".repeat(1) + "a".repeat(2_000_000);
    expect(() => extractSiteSignals(big)).not.toThrow();
  });
});

describe("inferring a project profile", () => {
  const p = inferProfile(BLOG, { title: "Acme Blog - Competitive intelligence insights", description: "Competitive intelligence insights, built for sales, product and founders.", headings: [] }, "https://blog.acme.com");

  it("names the project and keeps its own description as the summary", () => {
    expect(p.name).toBe("Acme");
    expect(p.summary).toContain("Competitive intelligence insights");
    expect(p.audience[0]).toMatch(/sales, product and founders/i);
  });

  it("finds the recurring topics from focus keywords and titles, without fragments of longer topics", () => {
    const names = p.topics.map((t) => t.topic);
    expect(names).toContain("competitive intelligence");
    expect(names).toContain("competitor pricing");
    expect(names).toContain("win loss analysis");
    expect(p.topics[0]!.weight).toBe(1);
    expect(p.topics.every((t) => t.weight > 0 && t.weight <= 1)).toBe(true);
    expect(names).not.toContain("loss analysis");
  });

  it("finds the competitors the site writes about and ignores ordinary title words and its own name", () => {
    const names = p.competitors.map((c) => c.name);
    expect(names).toContain("Klue");
    expect(names).toContain("Crayon");
    for (const bad of ["Best", "Competitive", "Why", "What", "How", "Acme", "Acme Blog"]) expect(names).not.toContain(bad);
    expect(p.competitors.every((c) => c.source === "inferred")).toBe(true);
    expect(p.competitors.find((c) => c.name === "Klue")!.mentions).toBeGreaterThanOrEqual(2);
  });

  it("does not mistake ordinary words, audiences or possessives for topics and names", () => {
    const pages = [
      pg("Indirect Competitors Examples: How to Spot Hidden Rivals", null),
      pg("Manual Research Alternatives That Save Time", null),
      pg("Smarter Tracking for B2B SaaS Founders", "saas founders"),
      pg("The B2B SaaS Founder's Guide to Pricing", "b2b saas"),
      pg("A Founder\u2019s Guide to Competitor Pricing", "competitor pricing"),
      pg("Competitor Pricing for B2B SaaS Teams", "competitor pricing"),
      pg("Notion Alternatives for Teams", null),
      pg("Notion Alternatives Compared", null),
    ];
    const r = inferProfile(pages, { headings: ["Competitors"], description: "Pricing tools. Built for Competitors." }, "https://x.example.com");
    const topics = r.topics.map((t) => t.topic);
    expect(topics).toContain("competitor pricing");
    expect(topics.join("|")).not.toMatch(/b2b|saas|\bs\b/);
    const names = r.competitors.map((c) => c.name);
    expect(names).toEqual(["Notion"]); // seen twice; one-off "X alternatives" titles that are ordinary words are not names
    expect(r.audience).toEqual([]); // article headings never feed the audience
  });

  it("strips a trailing section word from the project name", () => {
    expect(inferProfile([], { title: "Acme Blog - Insights", headings: [] }, "https://blog.acme.com").name).toBe("Acme");
    expect(inferProfile([], { title: "Acme Docs | Help", headings: [] }, "https://docs.acme.io").name).toBe("Acme");
  });

  it("returns an empty, harmless profile when there is nothing to learn from", () => {
    const e = inferProfile([], { headings: [] }, "https://shop.example.co.uk");
    expect(e).toEqual({ name: "Example", summary: "", audience: [], topics: [], competitors: [] });
  });
});

describe("planning discovery from a profile", () => {
  it("covers the own brand, each competitor and the project topics, with reasons, no duplicates and a cap", () => {
    const plan = buildSeedPlan(PROFILE());
    const phrases = plan.map((s) => s.phrase);
    for (const want of ["Klue alternatives", "Crayon pricing", "Klue vs Crayon", "Acme alternatives", "competitive intelligence", "best competitor pricing tools"]) expect(phrases, want).toContain(want);
    expect(new Set(phrases.map((p) => p.toLowerCase())).size).toBe(phrases.length);
    expect(plan.every((s) => s.reason.length > 0)).toBe(true);
    const many = buildSeedPlan(PROFILE({ topics: Array.from({ length: 60 }, (_, i) => ({ topic: `topic number ${i}`, weight: 1 })) }));
    expect(many.length).toBeLessThanOrEqual(80);
  });

  it("searches only for competitors the owner confirmed, never for guesses", () => {
    const plan = buildSeedPlan(PROFILE({ competitors: [{ name: "Guessed Co", mentions: 9, source: "inferred" }, { name: "Mine Ltd", mentions: 1, source: "user" }] }));
    expect(plan[0]!.phrase).toBe("Mine Ltd alternatives");
    expect(plan.map((s) => s.phrase).join("|")).not.toContain("Guessed Co");
    expect(buildSeedPlan(PROFILE({ competitors: [] })).some((s) => s.reason.startsWith("competitor"))).toBe(false);
  });
});

describe("scoring what a discovered phrase is worth to this project", () => {
  it("classifies search intent", () => {
    expect(classifyIntent("klue vs crayon")).toBe("comparison");
    expect(classifyIntent("best klue alternatives")).toBe("comparison");
    expect(classifyIntent("competitive pricing software")).toBe("buyer");
    expect(classifyIntent("how to track competitors")).toBe("how-to");
    expect(classifyIntent("what is competitive pricing")).toBe("definition");
    expect(classifyIntent("competitive pricing gcse")).toBe("definition");
    expect(classifyIntent("competitor analysis template")).toBe("resource");
    expect(classifyIntent("best competitive analysis template free")).toBe("resource");
    expect(classifyIntent("what is a competitive analysis template")).toBe("definition");
    expect(classifyIntent("competitor analysis tool")).toBe("buyer");
    expect(classifyIntent("competitor price comparison template")).toBe("resource");
    expect(classifyIntent("competitor price comparison chart")).toBe("resource");
    expect(classifyIntent("klue vs crayon comparison")).toBe("comparison");
    expect(classifyIntent("software comparison")).toBe("comparison");
    expect(classifyIntent("competitive intelligence jobs")).toBe("career");
    expect(classifyIntent("competitive intelligence analyst salary")).toBe("career");
    expect(classifyIntent("competitive intelligence certification course")).toBe("career");
    expect(classifyIntent("weather tomorrow")).toBe("other");
  });

  it("ranks a generic textbook topic far below something a buyer of this product would search", () => {
    const generic = scoreCandidate("what does pricing elasticity mean", PROFILE(), BLOG);
    const buyer = scoreCandidate("competitor price monitoring tool", PROFILE(), BLOG);
    expect(generic.relevance).toBe(0);
    expect(generic.priority).toBe(0);
    expect(buyer.relevance).toBeGreaterThan(0.3);
    expect(buyer.priority).toBeGreaterThan(generic.priority);
  });

  it("treats a named competitor as highly relevant, whatever else the phrase says", () => {
    const o = scoreCandidate("klue pricing 2026", PROFILE(), BLOG);
    expect(o.matchedCompetitor).toBe("Klue");
    expect(o.relevance).toBeGreaterThanOrEqual(0.9);
    // whole-word match only
    expect(scoreCandidate("clueless detective", PROFILE(), BLOG).matchedCompetitor).toBeNull();
  });

  it("marks coverage from the project's own pages: uncovered, thin or covered", () => {
    expect(scoreCandidate("competitive intelligence for agencies white label", PROFILE(), BLOG).gap).toBe("uncovered");
    expect(scoreCandidate("battlecard template", PROFILE(), BLOG).gap).toBe("thin");
    const more = [...BLOG, pg("Competitor Pricing Analysis Explained"), pg("A Competitor Pricing Analysis Playbook")];
    const covered = scoreCandidate("competitor pricing analysis", PROFILE(), more);
    expect(covered.gap).toBe("covered");
    expect(covered.pagesCovering).toBeGreaterThanOrEqual(3);
    const open = scoreCandidate("competitor pricing for agencies", PROFILE(), more);
    expect(open.gap).toBe("uncovered");
    expect(covered.relevance).toBeGreaterThan(0);
    expect(covered.priority).toBeLessThan(open.priority);
  });

  it("ranks job-seeker phrases far below buyer phrases even when they share the project's topic words", () => {
    const jobs = scoreCandidate("competitive intelligence jobs", PROFILE(), BLOG);
    const tools = scoreCandidate("competitive intelligence tools for startups", PROFILE(), BLOG);
    expect(jobs.relevance).toBeGreaterThan(0.3);
    expect(jobs.intent).toBe("career");
    expect(jobs.priority).toBeLessThan(tools.priority / 4);
  });

  it("judges coverage on the words the searcher used: a page about the topic alone does not cover 'tools' or 'software'", () => {
    const pages = [pg("What Is Competitive Intelligence?", "competitive intelligence"), pg("Competitive Intelligence Explained", "competitive intelligence"), pg("A Brief History of Competitive Intelligence", null)];
    expect(scoreCandidate("competitive intelligence tools", PROFILE(), pages).gap).toBe("uncovered");
    expect(scoreCandidate("competitive intelligence", PROFILE(), pages).gap).toBe("covered");
    const withTools = [...pages, pg("Best Competitive Intelligence Tools for 2026", "competitive intelligence tools")];
    expect(scoreCandidate("competitive intelligence tools", PROFILE(), withTools).gap).toBe("thin");
  });

  it("does not call two phrases related because they share one ordinary word", () => {
    expect(scoreCandidate("pricing page design", PROFILE(), BLOG).relevance).toBe(0);
    expect(scoreCandidate("competitive swimming", PROFILE(), BLOG).relevance).toBe(0);
  });
});

describe("competitor names that are also ordinary words", () => {
  const noise = ["crayon alternative crossword", "crayon alternative word", "crayola crayon competitors", "crayon vs colour box", "logitech crayon alternatives", "crayon woody alternative", "crayon alternative nyt", "crayon nitrate d argent alternative", "crayon alternative crossword clue", "crayon box options", "crayon colour names list", "crayon crossword answer", "crayon drawing ideas"];
  const real = ["crayon competitive intelligence software", "crayon pricing platform"];
  // a name that is a plain brand search by shape ("klue pricing", "klue alternatives") must not count as ambiguous
  const klue = ["klue alternatives", "klue pricing", "klue competitors", "klue vs crayon", "klue review", "klue reviews", "klue login", "klue vs", "klue demo", "klue free"];
  const phrases = [...noise, ...real, ...klue];

  it("detects the ambiguous name from the discovered phrases, not the clean one", () => {
    const amb = ambiguousCompetitors(phrases, PROFILE());
    expect([...amb]).toEqual(["Crayon"]);
    expect(ambiguousCompetitors(["crayon software", "crayon crossword"], PROFILE()).size).toBe(0); // too few phrases to tell
  });

  it("needs context for an ambiguous name, but another named competitor or a software word is enough", () => {
    const amb = new Set(["Crayon"]);
    expect(scoreCandidate("crayon alternative crossword", PROFILE(), BLOG, amb).relevance).toBeLessThan(0.3);
    expect(scoreCandidate("crayon competitors", PROFILE(), BLOG, amb).relevance).toBeLessThan(0.3);
    expect(scoreCandidate("crayon competitive intelligence software", PROFILE(), BLOG, amb).relevance).toBeGreaterThanOrEqual(0.9);
    expect(scoreCandidate("klue vs crayon", PROFILE(), BLOG, amb).relevance).toBeGreaterThanOrEqual(0.9);
    // an unambiguous name needs nothing more
    expect(scoreCandidate("klue competitors", PROFILE(), BLOG, amb).relevance).toBeGreaterThanOrEqual(0.9);
    // without the ambiguity information the old behaviour is unchanged
    expect(scoreCandidate("crayon alternative crossword", PROFILE(), BLOG).relevance).toBeGreaterThanOrEqual(0.9);
  });
});

describe("profile service and API", () => {
  let db: Db;
  const PW = "correct horse battery";

  beforeEach(async () => {
    db = await createTestDb();
    await migrate(db);
  });

  async function world(home = '<html><head><title>Acme Blog - CI</title><meta name="description" content="Competitive intelligence for sales and product teams."></head></html>', provider: KeywordVolumeProvider | null = null) {
    const gets: string[] = [];
    const get: HttpGet = async (url) => {
      gets.push(url);
      return home ? { status: 200, body: home } : { status: 500, body: "" };
    };
    const accounts = new AccountService(db, { allowSignup: true });
    const connections = new ConnectionService(db, new Vault(randomBytes(32)));
    const store = new DiscoveryStore(db);
    const keywordService = new KeywordService(db, provider);
    const profiles = new ProfileService(db, get, store, keywordService);
    const app = createApp({
      db, service: keywordService, properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789",
      discovery: { store, politeness: undefined as never }, profiles,
      accountsApi: { accounts, connections },
    });
    const user = await accounts.register("me@example.com", PW);
    const token = (await accounts.login("me@example.com", PW))!.token;
    const conn = await connections.create(user.caller, { kind: "wordpress", label: "blog", siteUrl: "https://blog.example.com", secret: "a:b" });
    for (const [i, p] of BLOG.entries()) {
      await db.query("INSERT INTO site_pages (connection_id, caller, wp_id, url, title, focus_keyword) VALUES ($1,$2,$3,$4,$5,$6)", [conn.id, user.caller, i + 1, `https://blog.example.com/p${i}/`, p.title, p.focusKeyword]);
    }
    const api = (path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) =>
      app.request(`/app/api${path}`, {
        method: init.method ?? (init.body ? "POST" : "GET"),
        headers: { "Content-Type": "application/json", ...(init.token === null ? {} : { Authorization: `Bearer ${init.token ?? token}` }) },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      });
    return { api, profiles, store, user, conn, connections, accounts, gets, token };
  }

  const addCandidate = (w: Awaited<ReturnType<typeof world>>, phrase: string, sightings = 1) =>
    db
      .query<{ id: string }>(
        "INSERT INTO candidates (canonical_key, phrase, language, country, is_question, visibility, owner_caller, first_seen, last_seen) VALUES ($1,$2,'en','us',$3,'private',$4,now(),now()) RETURNING id",
        [phrase.toLowerCase(), phrase, /^(what|how|why)/.test(phrase), w.user.caller],
      )
      .then((r) => db.query("INSERT INTO candidate_sightings (candidate_id, source, seed_id, best_rank, count, first_seen, last_seen) VALUES ($1,'google_suggest',NULL,1,$2,now(),now())", [r[0]!.id, sightings]));

  it("drafts a profile from the synced pages and the home page, and does not overwrite a confirmed one without force", async () => {
    const w = await world();
    const gen = await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
    expect(gen.status).toBe(200);
    const { profile } = (await gen.json()) as { profile: { status: string; name: string; summary: string; pagesRead: number; topics: { topic: string }[]; competitors: { name: string }[] } };
    expect(profile).toMatchObject({ status: "draft", name: "Acme", pagesRead: BLOG.length });
    expect(profile.summary).toContain("Competitive intelligence for sales");
    expect(profile.topics.map((t) => t.topic)).toContain("competitive intelligence");
    expect(profile.competitors.map((c) => c.name)).toEqual(expect.arrayContaining(["Klue", "Crayon"]));
    expect(w.gets).toEqual(["https://blog.example.com/"]);

    await w.api(`/connections/${w.conn.id}/profile`, { method: "PUT", body: { name: "Acme" } });
    const again = await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toBe("profile_confirmed");
    expect((await w.api(`/connections/${w.conn.id}/profile/generate`, { body: { force: true } })).status).toBe(200);
    await expect(w.profiles.generate("someone-else", w.conn.id)).resolves.toBeNull();
    expect(ConfirmedProfileExistsError).toBeDefined();
  });

  it("still drafts a profile when the home page cannot be read", async () => {
    const w = await world("");
    const r = (await (await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} })).json()) as { profile: { summary: string; topics: unknown[] } };
    expect(r.profile.summary).toBe("");
    expect(r.profile.topics.length).toBeGreaterThan(0);
  });

  it("saves the owner's edits as the confirmed profile: user competitors, bounded topic weights, cleaned text", async () => {
    const w = await world();
    await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
    const put = await w.api(`/connections/${w.conn.id}/profile`, {
      method: "PUT",
      body: { name: "  Acme  ", summary: "Affordable   competitive intelligence", audience: ["B2B SaaS teams"], topics: [{ topic: "Competitive Intelligence" }, { topic: "Battlecards", weight: 1 }], competitors: [{ name: "Klue" }, { name: "Contify" }] },
    });
    expect(put.status).toBe(200);
    const { profile } = (await put.json()) as { profile: { status: string; name: string; summary: string; topics: { topic: string; weight: number }[]; competitors: { name: string; source: string; mentions: number }[] } };
    expect(profile).toMatchObject({ status: "confirmed", name: "Acme", summary: "Affordable competitive intelligence" });
    expect(profile.topics).toEqual([{ topic: "competitive intelligence", weight: 1 }, { topic: "battlecards", weight: 1 }]);
    expect(profile.competitors.map((c) => [c.name, c.source])).toEqual([["Klue", "user"], ["Contify", "user"]]);
    expect(profile.competitors[0]!.mentions).toBeGreaterThan(0); // keeps what was learned about a competitor it already knew
    expect((await w.api(`/connections/${w.conn.id}/profile`, { method: "PUT", body: { topics: [{ topic: "x" }] } })).status).toBe(400);
    expect((await w.api(`/connections/${w.conn.id}/profile`, { method: "PUT", body: { topics: [{ topic: "valid topic", weight: 5 }] } })).status).toBe(400);
    expect((await w.api("/connections/9999/profile", { method: "PUT", body: { name: "x" } })).status).toBe(404);
  });

  it("previews a discovery plan from the profile without side effects, then queues a run that fits today's allowance", async () => {
    const w = await world();
    await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
    await w.api(`/connections/${w.conn.id}/profile`, { method: "PUT", body: { competitors: [{ name: "Klue" }, { name: "Crayon" }] } });
    const plan = (await (await w.api(`/connections/${w.conn.id}/profile/seed-plan`)).json()) as { seeds: { phrase: string }[] };
    expect(plan.seeds.map((s) => s.phrase)).toContain("Klue alternatives");
    expect(await db.query("SELECT 1 FROM discovery_seeds")).toHaveLength(0);
    expect(await db.query("SELECT 1 FROM discovery_runs")).toHaveLength(0);

    await db.query("UPDATE callers SET discovery_daily_request_cap = 400 WHERE id = $1", [w.user.caller]);
    const phrases = plan.seeds.map((s) => s.phrase).slice(0, 30);
    const start = await w.api("/discovery/start", { body: { phrases } });
    expect(start.status).toBe(202);
    const r = (await start.json()) as { registered: number; queued: number; estimatedRequests: number; deferred: string[]; runId: number | null };
    expect(r.registered).toBe(30);
    expect(r.queued).toBeGreaterThan(0);
    expect(r.queued).toBeLessThan(30); // the daily allowance only fits some
    expect(r.estimatedRequests).toBeLessThanOrEqual(300);
    expect(r.deferred).toHaveLength(30 - r.queued);
    expect(r.runId).not.toBeNull();
    expect(await db.query("SELECT 1 FROM discovery_seeds")).toHaveLength(30);

    // asking again does not duplicate seeds
    await w.api("/discovery/start", { body: { phrases: phrases.slice(0, 3) } });
    expect(await db.query("SELECT 1 FROM discovery_seeds")).toHaveLength(30);
    expect((await w.api("/discovery/start", { body: { phrases: [] } })).status).toBe(400);
  });

  it("ranks opportunities for this project, and the assistant tool returns the same list", async () => {
    const w = await world();
    await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
    await w.api(`/connections/${w.conn.id}/profile`, { method: "PUT", body: { competitors: [{ name: "Klue" }, { name: "Crayon" }], topics: [{ topic: "competitive intelligence" }, { topic: "competitor pricing" }] } });
    for (const [p, n] of [
      ["what does pricing elasticity mean", 18],
      ["what is price elasticity", 9],
      ["competitor price monitoring tool", 6],
      ["klue pricing", 2],
      ["competitive intelligence tools for agencies", 3],
      ["how to track competitor pricing", 2],
    ] as const) await addCandidate(w, p, n);

    const r = (await (await w.api(`/connections/${w.conn.id}/opportunities`)).json()) as { considered: number; items: { phrase: string; intent: string; gap: string; relevance: number; priority: number }[]; profile: { status: string } };
    expect(r.profile.status).toBe("confirmed");
    expect(r.considered).toBe(6);
    const phrases = r.items.map((i) => i.phrase);
    expect(phrases).not.toContain("what does pricing elasticity mean");
    expect(phrases).not.toContain("what is price elasticity");
    expect(phrases[0]).toBe("klue pricing");
    expect(phrases).toEqual(expect.arrayContaining(["competitor price monitoring tool", "competitive intelligence tools for agencies"]));
    expect(r.items.every((i, k) => k === 0 || r.items[k - 1]!.priority >= i.priority)).toBe(true);

    const comparison = (await (await w.api(`/connections/${w.conn.id}/opportunities?intent=comparison`)).json()) as { items: { intent: string }[] };
    expect(comparison.items.every((i) => i.intent === "comparison")).toBe(true);
    expect((await w.api(`/connections/${w.conn.id}/opportunities?intent=bogus`)).status).toBe(400);

    const key = await w.accounts.rotateApiKey(w.user);
    const tool = await createAppForTool(w, key);
    expect(tool.items.map((i: { phrase: string }) => i.phrase)).toEqual(phrases);
    expect(tool.label).toBe("estimated");
    expect(tool.project).toBe("Acme");
  });

  it("counts a measured volume and difficulty in the ranking, shows where they came from, and treats unknown as neutral", async () => {
    const w = await world();
    await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
    await w.api(`/connections/${w.conn.id}/profile`, { method: "PUT", body: { topics: [{ topic: "competitor analysis" }, { topic: "competitive intelligence" }] } });
    for (const p of ["competitor analysis template", "competitor analysis software", "competitor analysis tool", "competitor analysis report"]) await addCandidate(w, p, 1);
    const kw = new KeywordService(db, null);
    const when = "2026-08-22T01:43:00Z";
    const r = await kw.importVolumes(
      [
        { keyword: "competitor analysis template", searchVolume: 1600, keywordDifficulty: 2, measuredAt: when },
        { keyword: "competitor analysis software", searchVolume: 1600, keywordDifficulty: 90, measuredAt: when },
        { keyword: "competitor analysis tool", searchVolume: 20, keywordDifficulty: null, measuredAt: when },
      ],
      { label: "seo-keywords-2026-08-22", locationCode: 2840, languageCode: "en", ttlDays: 3650 },
    );
    expect(r.imported).toBe(3);
    // no page of the project overlaps these phrases, so coverage does not confound the comparison
    await db.query("DELETE FROM site_pages");

    const out = (await (await w.api(`/connections/${w.conn.id}/opportunities?limit=10`)).json()) as { withVolume: number; items: { phrase: string; volume: number | null; difficulty: number | null; volumeSource: string | null; volumeAsOf: string | null; score: number; priority: number }[] };
    expect(out.withVolume).toBe(3);
    const by = new Map(out.items.map((i) => [i.phrase, i]));
    const t = by.get("competitor analysis template")!;
    expect(t).toMatchObject({ volume: 1600, difficulty: 2, volumeSource: "import:seo-keywords-2026-08-22" });
    expect(t.volumeAsOf).toBe("2026-08-22T01:43:00.000Z");
    // same volume, much harder keyword: ranked lower
    expect(by.get("competitor analysis software")!.score).toBeLessThan(t.score);
    // a small volume ranks below a big one; unknown difficulty is neutral, not zero
    expect(by.get("competitor analysis tool")!.difficulty).toBeNull();
    expect(by.get("competitor analysis tool")!.score).toBeLessThan(t.score);
    // no measurement at all: volume null, still listed, score equals its priority
    const none = by.get("competitor analysis report")!;
    expect(none).toMatchObject({ volume: null, difficulty: null, volumeSource: null, volumeAsOf: null });
    expect(none.score).toBe(none.priority);
    expect(out.items[0]!.phrase).toBe("competitor analysis template");

    // an expired measurement is ignored rather than served as current
    await db.query("UPDATE keyword_cache SET ttl_days = 1, fetched_at = now() - interval '5 days' WHERE keyword = 'competitor analysis template'");
    const after = (await (await w.api(`/connections/${w.conn.id}/opportunities?limit=10`)).json()) as { items: { phrase: string; volume: number | null }[] };
    expect(after.items.find((i) => i.phrase === "competitor analysis template")!.volume).toBeNull();
  });

  it("scales volume and difficulty gently: logarithmic volume, floored difficulty, unknown is neutral", () => {
    expect(volumeFactor(null)).toBe(1);
    expect(volumeFactor(0)).toBe(1);
    expect(volumeFactor(1600)).toBeGreaterThan(volumeFactor(160));
    expect(volumeFactor(20_000)).toBeLessThan(2 * volumeFactor(1600)); // a 12x bigger phrase is not 12x better
    expect(winFactor(null)).toBe(1);
    expect(winFactor(0)).toBe(1);
    expect(winFactor(100)).toBe(0.4); // hard keywords are demoted, never erased
    expect(winFactor(30)).toBeGreaterThan(winFactor(60));
  });

  it("shows the project's own Search Console impressions and position for a phrase, and never another user's", async () => {
    const w = await world();
    await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
    await w.api(`/connections/${w.conn.id}/profile`, { method: "PUT", body: { competitors: [{ name: "Klue" }], topics: [{ topic: "competitive intelligence" }] } });
    await addCandidate(w, "klue alternatives", 1);
    await addCandidate(w, "competitive intelligence tools", 1);
    const mine = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'https://blog.example.com/',true) RETURNING id", [w.user.caller]);
    const other = await w.accounts.register("o@example.com", PW);
    const theirs = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'https://other.example.com/',true) RETURNING id", [other.caller]);
    const row = (prop: string, q: string, impressions: number, position: number) =>
      db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc',$2,$3,2,$4,'2026-07-01','2026-09-28')", [prop, q, impressions, position]);
    await row(mine[0]!.id, "Klue Alternatives", 300, 10);
    await db.query("INSERT INTO site_queries (property_id, source, query, impressions, clicks, position, period_start, period_end) VALUES ($1,'bing_own','klue alternatives',100,1,20,'2026-07-01','2026-09-28')", [mine[0]!.id]);
    await row(theirs[0]!.id, "competitive intelligence tools", 9999, 1);
    const pageRow = (prop: string, q: string, page: string, impressions: number) =>
      db.query("INSERT INTO site_query_pages (property_id, source, query, page, impressions, clicks, position, period_start, period_end) VALUES ($1,'gsc',$2,$3,$4,1,10,'2026-07-01','2026-09-28')", [prop, q, page, impressions]);
    await pageRow(mine[0]!.id, "klue alternatives", "https://blog.example.com/home/", 40);
    await pageRow(mine[0]!.id, "klue alternatives", "https://blog.example.com/klue-alternatives/", 260);
    await pageRow(theirs[0]!.id, "competitive intelligence tools", "https://other.example.com/secret/", 9999);

    const r = (await (await w.api(`/connections/${w.conn.id}/opportunities`)).json()) as { items: { phrase: string; siteImpressions: number | null; siteClicks: number | null; sitePosition: number | null; sitePage: string | null }[] };
    const by = new Map(r.items.map((i) => [i.phrase, i]));
    // 300 impressions at 10 and 100 at 20, weighted: (300*10 + 100*20) / 400 = 12.5
    expect(by.get("klue alternatives")).toMatchObject({ siteImpressions: 400, siteClicks: 3, sitePosition: 12.5 });
    expect(by.get("competitive intelligence tools")).toMatchObject({ siteImpressions: null, siteClicks: null, sitePosition: null, sitePage: null });
    // the page with the most impressions for the query wins, and only from the caller's own property
    expect(by.get("klue alternatives")!.sitePage).toBe("https://blog.example.com/klue-alternatives/");
  });

  describe("measuring the shortlist", () => {
    const calls: string[][] = [];
    const fake = (): KeywordVolumeProvider => ({
      name: "fake", source: "fake-provider", label: "measured", licenceClass: "internal-only", maxKeywordsPerRequest: 1000,
      estimateCostUsd: () => 0.09,
      fetchKeywordVolume: async (req) => {
        calls.push(req.keywords);
        return { items: req.keywords.map((k) => ({ keyword: k, searchVolume: 100, cpc: 1, competitionIndex: 10, monthly: [] })), costUsd: 0.09 };
      },
    });
    const prepare = async (provider: KeywordVolumeProvider | null) => {
      calls.length = 0;
      const w = await world(undefined, provider);
      await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
      await w.api(`/connections/${w.conn.id}/profile`, { method: "PUT", body: { competitors: [{ name: "Klue" }], topics: [{ topic: "competitive intelligence" }] } });
      for (const p of ["klue alternatives", "competitive intelligence tools", "competitive intelligence jobs", "weather tomorrow"]) await addCandidate(w, p, 1);
      return w;
    };

    it("previews the shortlist and its cost without spending anything, leaving out job phrases and unrelated ones", async () => {
      const w = await prepare(fake());
      const r = (await (await w.api(`/connections/${w.conn.id}/measure`, { body: {} })).json()) as { mode: string; phrases: number; sample: string[]; preview: { toLookUp: number; requests: number; estimatedCostUsd: number; paidLookups: string } };
      expect(r.mode).toBe("preview");
      expect(r.sample.sort()).toEqual(["competitive intelligence tools", "klue alternatives"]);
      expect(r.preview).toMatchObject({ toLookUp: 2, requests: 1, estimatedCostUsd: 0.09, paidLookups: "enabled" });
      expect(calls).toHaveLength(0);
      expect(await db.query("SELECT 1 FROM ledger WHERE cost_usd > 0")).toHaveLength(0);
    });

    it("measures only on confirm: one batched request, charged through the ledger, cached, and not repeated", async () => {
      const w = await prepare(fake());
      const done = (await (await w.api(`/connections/${w.conn.id}/measure`, { body: { confirm: true } })).json()) as { mode: string; result: { measured: number; costUsd: number } };
      expect(done).toMatchObject({ mode: "measured", result: { measured: 2, costUsd: 0.09 } });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.sort()).toEqual(["competitive intelligence tools", "klue alternatives"]);
      const spent = await db.query<{ n: string }>("SELECT sum(cost_usd) AS n FROM ledger WHERE caller = $1", [w.user.caller]);
      expect(Number(spent[0]!.n)).toBeCloseTo(0.09, 5);
      // the volumes now show up in the ranking and the shortlist is empty, so asking again buys nothing
      const ranked = (await (await w.api(`/connections/${w.conn.id}/opportunities`)).json()) as { items: { phrase: string; volume: number | null; volumeSource: string | null }[] };
      expect(ranked.items.find((i) => i.phrase === "klue alternatives")).toMatchObject({ volume: 100, volumeSource: "fake-provider" });
      const again = (await (await w.api(`/connections/${w.conn.id}/measure`, { body: { confirm: true } })).json()) as { phrases: number; result: { costUsd: number } };
      expect(again.phrases).toBe(0);
      expect(calls).toHaveLength(1);
    });

    it("refuses to measure when paid lookups are switched off", async () => {
      const off = await prepare(null);
      const preview = (await (await off.api(`/connections/${off.conn.id}/measure`, { body: {} })).json()) as { preview: { paidLookups: string; estimatedCostUsd: number } };
      expect(preview.preview).toMatchObject({ paidLookups: "disabled", estimatedCostUsd: 0 });
      const refused = await off.api(`/connections/${off.conn.id}/measure`, { body: { confirm: true } });
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: string }).error).toBe("paid_lookups_disabled");
    });

    it("refuses when the caller's budget would be exceeded, and buys nothing", async () => {
      const w = await prepare(fake());
      await db.query("UPDATE callers SET daily_cap_usd = 0.01 WHERE id = $1", [w.user.caller]);
      const over = await w.api(`/connections/${w.conn.id}/measure`, { body: { confirm: true } });
      expect(over.status).toBe(402);
      expect(calls).toHaveLength(0);
    });

    it("needs a profile, belongs to the owner, and validates its input", async () => {
      const w = await world(undefined, fake());
      expect((await w.api(`/connections/${w.conn.id}/measure`, { body: {} })).status).toBe(404); // no profile yet
      await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
      expect((await w.api(`/connections/${w.conn.id}/measure`, { body: { limit: 5000 } })).status).toBe(400);
      await w.accounts.register("o@example.com", PW);
      const other = (await w.accounts.login("o@example.com", PW))!.token;
      expect((await w.api(`/connections/${w.conn.id}/measure`, { body: {}, token: other })).status).toBe(404);
      expect((await w.api(`/connections/${w.conn.id}/measure`, { body: {}, token: null })).status).toBe(401);
    });
  });

  it("keeps each user's projects, candidates and opportunities private", async () => {
    const w = await world();
    await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
    await addCandidate(w, "competitive intelligence software", 5);
    const other = await w.accounts.register("o@example.com", PW);
    const otherToken = (await w.accounts.login("o@example.com", PW))!.token;
    expect((await w.api(`/connections/${w.conn.id}/opportunities`, { token: otherToken })).status).toBe(404);
    expect((await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {}, token: otherToken })).status).toBe(404);
    expect((await w.api(`/connections/${w.conn.id}/profile/seed-plan`, { token: otherToken })).status).toBe(404);
    expect(((await (await w.api("/projects", { token: otherToken })).json()) as { projects: unknown[] }).projects).toHaveLength(0);
    expect(other.caller).not.toBe(w.user.caller);
    expect((await w.api("/projects", { token: null })).status).toBe(401);
  });

  it("lists connected sites with their profile status", async () => {
    const w = await world();
    const before = (await (await w.api("/projects")).json()) as { projects: { profile: unknown }[] };
    expect(before.projects).toHaveLength(1);
    expect(before.projects[0]!.profile).toBeNull();
    await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
    const after = (await (await w.api("/projects")).json()) as { projects: { profile: { status: string } }[] };
    expect(after.projects[0]!.profile.status).toBe("draft");
  });

  it("is deleted with the connection", async () => {
    const w = await world();
    await w.api(`/connections/${w.conn.id}/profile/generate`, { body: {} });
    expect(await db.query("SELECT 1 FROM project_profiles")).toHaveLength(1);
    await w.connections.disconnect(w.user.caller, w.conn.id);
    expect(await db.query("SELECT 1 FROM project_profiles")).toHaveLength(0);
  });
});

async function createAppForTool(w: { api: unknown; user: { caller: string }; profiles: ProfileService }, key: string) {
  void key;
  // call the tool function directly with the same service the API uses
  const { runTool } = await import("../src/tools");
  const r = await runTool({ service: undefined as never, properties: undefined as never, projects: w.profiles }, w.user.caller, "project_opportunities", {});
  if (!r.ok) throw new Error(r.message);
  return r.value as { label: string; project: string; items: { phrase: string }[] };
}
