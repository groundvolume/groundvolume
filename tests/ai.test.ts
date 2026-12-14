// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountService } from "../src/accounts";
import { AiEngineAuthError, AiEngineError, openAiEngine, perplexityEngine, type AiEngine } from "../src/ai/engines";
import { AiObservatory, findMentions, hostOf, promptFor, summarise, usablePhrase } from "../src/ai/observatory";
import { createApp } from "../src/app";
import { ConnectionService } from "../src/connections";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { DiscoveryStore } from "../src/discovery/store";
import { ProfileService } from "../src/profile/service";
import { PropertyService } from "../src/properties";
import { KeywordService } from "../src/service";
import { runTool } from "../src/tools";
import { Vault } from "../src/vault";
import { createTestDb } from "./helpers/db";

const PW = "correct horse battery";
const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

describe("engines", () => {
  it("reads a Perplexity answer: text, sources (preferring search_results), reported cost, duplicates removed", async () => {
    const e = perplexityEngine({ apiKey: "k", fetchImpl: json({ choices: [{ message: { content: "Klue and Crayon lead." } }], search_results: [{ title: "A", url: "https://a.com/x" }, { title: "A again", url: "https://a.com/x" }, { title: "B", url: "https://www.b.com/y" }], citations: ["https://ignored.com"], usage: { cost: { total_cost: 0.0123 } } }) as unknown as typeof fetch });
    const a = await e.ask("q");
    expect(a.answer).toBe("Klue and Crayon lead.");
    expect(a.citations).toEqual([{ url: "https://a.com/x", title: "A" }, { url: "https://www.b.com/y", title: "B" }]);
    expect(a.costUsd).toBe(0.0123);
    // without search_results it falls back to the plain citations list, and to an estimated cost
    const f = perplexityEngine({ apiKey: "k", fetchImpl: json({ choices: [{ message: { content: "x" } }], citations: ["https://c.com", "ftp://no", "not a url"] }) as unknown as typeof fetch });
    const b = await f.ask("q");
    expect(b.citations).toEqual([{ url: "https://c.com", title: null }]);
    expect(b.costUsd).toBe(0.008);
  });

  it("reads an OpenAI Responses answer with web search: message text, url_citation annotations and the number of searches", async () => {
    const body = { output: [{ type: "web_search_call" }, { type: "web_search_call" }, { type: "message", content: [{ type: "output_text", text: "Acme is cheaper.", annotations: [{ type: "url_citation", url: "https://acme.com/pricing", title: "Pricing" }, { type: "url_citation", url: "https://acme.com/pricing", title: "dup" }] }] }] };
    const a = await openAiEngine({ apiKey: "k", fetchImpl: json(body) as unknown as typeof fetch }).ask("q");
    expect(a).toMatchObject({ answer: "Acme is cheaper.", searches: 2, citations: [{ url: "https://acme.com/pricing", title: "Pricing" }] });
    expect(a.costUsd).toBeCloseTo(0.022, 4);
  });

  it("separates a rejected key (stop using the engine) from other failures, and sends the key only as a bearer token", async () => {
    let seen: RequestInit | undefined;
    const spy = (async (_u: string, init: RequestInit) => ((seen = init), new Response("{}", { status: 401 }))) as unknown as typeof fetch;
    await expect(perplexityEngine({ apiKey: "sk-secret", fetchImpl: spy }).ask("q")).rejects.toBeInstanceOf(AiEngineAuthError);
    expect((seen!.headers as Record<string, string>).Authorization).toBe("Bearer sk-secret");
    expect(String(seen!.body)).not.toContain("sk-secret");
    await expect(openAiEngine({ apiKey: "k", fetchImpl: (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch }).ask("q")).rejects.toMatchObject({ name: "AiEngineError", status: 500 });
    await expect(perplexityEngine({ apiKey: "k", fetchImpl: (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch }).ask("q")).rejects.toThrow(/did not return JSON/);
    await expect(perplexityEngine({ apiKey: "k", fetchImpl: json({ choices: [] }) as unknown as typeof fetch }).ask("q")).rejects.toThrow(/no answer text/);
    await expect(openAiEngine({ apiKey: "k", fetchImpl: json({ output: [] }) as unknown as typeof fetch }).ask("q")).rejects.toBeInstanceOf(AiEngineError);
    await expect(perplexityEngine({ apiKey: "k", fetchImpl: (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch }).ask("q")).rejects.toThrow(/could not reach perplexity/);
  });
});

describe("prompts, mentions and metrics", () => {
  it("turns phrases into natural, neutral questions (never naming the project) and uses the audience when there is one", () => {
    expect(promptFor("klue alternatives", "comparison")).toBe("What are the best alternatives to Klue, and how do they compare on price?");
    expect(promptFor("klue alternatives", "comparison", "small B2B SaaS teams")).toBe("What are the best alternatives to Klue for small B2B SaaS teams, and how do they compare on price?");
    expect(promptFor("klue vs crayon", "comparison")).toBe("Klue vs Crayon: what are the main differences, and which would you pick?");
    expect(promptFor("kompyte competitors", "comparison")).toBe("Kompyte competitors: what are the main options and how do they compare?");
    expect(promptFor("competitive intelligence tools", "buyer")).toBe("I'm evaluating competitive intelligence tools. Which options would you recommend, and roughly what do they cost?");
    expect(promptFor("kompyte reviews", "buyer", "small teams", "Kompyte")).toBe("What is Kompyte like, roughly what does it cost, and what are the main alternatives for small teams?");
    expect(promptFor("competitor analysis template", "resource")).toBe("Where can I find a good competitor analysis template?");
    expect(promptFor("what is competitive intelligence", "definition")).toBe("what is competitive intelligence?");
    expect(promptFor("how to monitor competitors?", "how-to")).toBe("how to monitor competitors?");
    expect(promptFor("battlecard examples", "other")).toBe("Tell me about battlecard examples.");
  });

  it("rejects fragments and forum-style suffixes that make poor questions", () => {
    for (const bad of ["klue vs", "visualping io vs", "vs klue", "klue vs crayon reddit", "competitive intelligence jobs", "crayon alternative crossword", "ci report pdf", "x", "a ".repeat(12)]) expect(usablePhrase(bad), bad).toBe(false);
    for (const good of ["klue alternatives", "klue vs crayon", "competitive intelligence tools", "what is competitive intelligence", "competitor price tracking software"]) expect(usablePhrase(good), good).toBe(true);
  });

  it("counts whole-word brand mentions and where the first one appears", () => {
    const m = findMentions("Klue is popular. Many prefer Crayon, but klue costs more. Clueless people skip Acme.", ["Klue", "Crayon", "Acme", "Valona", "Compense"]);
    expect(m.Klue).toEqual({ count: 2, first: 0 });
    expect(m.Crayon).toMatchObject({ count: 1 });
    expect(m.Acme!.count).toBe(1);
    expect(m.Valona).toEqual({ count: 0, first: null });
    expect(m.Compense!.count).toBe(0); // not a mention of Acme, and no partial matches
    expect(findMentions("Try the .NET (core) tool", ["(core)"])["(core)"]!.count).toBe(1); // special characters in a name never break the pattern
    expect(hostOf("https://www.Example.com/a")).toBe("example.com");
    expect(hostOf("nope")).toBeNull();
  });

  it("summarises share of voice, order, own citation rate and top cited sites, with the number of answers behind them", () => {
    const brands = ["Acme", "Klue", "Crayon"];
    const mention = (text: string) => findMentions(text, brands);
    const row = (prompt: string, answer: string, urls: string[], error: string | null = null) => ({ engine: "perplexity", model: "sonar", prompt, answer: error ? null : answer, citations: urls.map((url) => ({ url, title: null })), mentions: error ? {} : mention(answer), error });
    const v = summarise(
      [
        row("p1", "Klue first, then Acme.", ["https://blog.acme.com/a", "https://g2.com/x"]),
        row("p1", "Acme then Crayon then Klue.", ["https://g2.com/y"]),
        row("p2", "Only Crayon here.", ["https://g2.com/z"]),
        row("p2", "", [], "HTTP 500"),
      ],
      brands, "Acme", "acme.com", 90,
    );
    expect(v).toMatchObject({ answered: 3, failed: 1, windowDays: 90, ownCitationRate: 0.33 });
    const by = new Map(v.brands.map((b) => [b.name, b]));
    expect(by.get("Acme")).toMatchObject({ own: true, mentionRate: 0.67, mentions: 2, shareOfVoice: 0.33, avgPosition: 1.5 });
    expect(by.get("Klue")).toMatchObject({ mentionRate: 0.67, mentions: 2, avgPosition: 2 });
    expect(by.get("Crayon")).toMatchObject({ mentions: 2, avgPosition: 1.5 });
    expect(v.topCited[0]).toEqual({ host: "g2.com", count: 3, own: false });
    expect(v.topCited.find((c) => c.host === "blog.acme.com")!.own).toBe(true);
    expect(v.prompts.find((p) => p.prompt === "p1")).toMatchObject({ answers: 2, ownMentioned: true, ownCited: true });
    expect(v.prompts.find((p) => p.prompt === "p2")).toMatchObject({ answers: 1, ownMentioned: false, ownCited: false, namedFirst: "Crayon" });
    expect(summarise([], brands, "Acme", null, 30)).toMatchObject({ answered: 0, ownCitationRate: 0, brands: expect.any(Array) });
  });
});

describe("AI visibility service and API", () => {
  let db: Db;

  beforeEach(async () => {
    db = await createTestDb();
    await migrate(db);
  });

  class FakeEngine implements AiEngine {
    calls: string[] = [];
    constructor(public id: string, public estimateCostUsd = 0.01, private script: (prompt: string, n: number) => Promise<{ answer: string; urls: string[] }> | { answer: string; urls: string[] } = () => ({ answer: "Klue and Acme are options.", urls: ["https://g2.com/x"] }), public label = id, public model = "m1") {}
    async ask(prompt: string) {
      this.calls.push(prompt);
      const r = await this.script(prompt, this.calls.length);
      return { answer: r.answer, citations: r.urls.map((url) => ({ url, title: null })), searches: 1, costUsd: this.estimateCostUsd };
    }
  }

  async function world(engines: AiEngine[], opts: { confirm?: boolean; sleep?: (ms: number) => Promise<void>; paceMs?: number } = { confirm: true }) {
    const accounts = new AccountService(db, { allowSignup: true });
    const connections = new ConnectionService(db, new Vault(randomBytes(32)));
    const store = new DiscoveryStore(db);
    const keywordService = new KeywordService(db, null);
    const profiles = new ProfileService(db, async () => ({ status: 200, body: '<html><head><title>Acme - CI</title></head></html>' }), store, keywordService);
    const ai = new AiObservatory(db, engines, profiles, { concurrency: 2, sleep: opts.sleep ?? (async () => undefined), paceMs: opts.paceMs ?? 0 });
    const app = createApp({ db, service: keywordService, properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789", discovery: { store, politeness: undefined as never }, profiles, ai, accountsApi: { accounts, connections } });
    const user = await accounts.register("me@example.com", PW);
    const token = (await accounts.login("me@example.com", PW))!.token;
    const conn = await connections.create(user.caller, { kind: "wordpress", label: "blog", siteUrl: "https://blog.acme.com", secret: "a:b" });
    const api = (path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) =>
      app.request(`/app/api${path}`, {
        method: init.method ?? (init.body ? "POST" : "GET"),
        headers: { "Content-Type": "application/json", ...(init.token === null ? {} : { Authorization: `Bearer ${init.token ?? token}` }) },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      });
    await api(`/connections/${conn.id}/profile/generate`, { body: {} });
    if (opts.confirm !== false) await api(`/connections/${conn.id}/profile`, { method: "PUT", body: { name: "Acme", topics: [{ topic: "competitive intelligence" }], competitors: [{ name: "Klue" }, { name: "Crayon" }] } });
    const cand = (phrase: string, n = 1) =>
      db.query<{ id: string }>("INSERT INTO candidates (canonical_key, phrase, language, country, is_question, visibility, owner_caller, first_seen, last_seen) VALUES ($1,$2,'en','us',$3,'private',$4,now(),now()) RETURNING id", [phrase.toLowerCase(), phrase, /^(what|how)/.test(phrase), user.caller])
        .then((r) => db.query("INSERT INTO candidate_sightings (candidate_id, source, seed_id, best_rank, count, first_seen, last_seen) VALUES ($1,'google_suggest',NULL,1,$2,now(),now())", [r[0]!.id, n]));
    return { api, ai, user, token, conn, accounts, cand, profiles };
  }

  const seed = async (w: Awaited<ReturnType<typeof world>>) => {
    for (const p of ["klue alternatives", "competitive intelligence tools", "klue vs crayon", "what is competitive intelligence", "competitive intelligence jobs", "weather tomorrow"]) await w.cand(p);
  };

  it("needs a confirmed profile before it plans or runs anything", async () => {
    const e = new FakeEngine("fake");
    const w = await world([e], { confirm: false });
    const plan = await w.api(`/connections/${w.conn.id}/ai/plan`);
    expect(plan.status).toBe(409);
    expect(((await plan.json()) as { error: string }).error).toBe("profile_not_confirmed");
    const run = await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 1 } });
    expect(run.status).toBe(409);
    expect(e.calls).toHaveLength(0);
    expect((await w.api("/connections/9999/ai/plan")).status).toBe(404);
  });

  it("plans questions from the ranked opportunities (no job phrases, no unrelated ones) and shows the cost first", async () => {
    const a = new FakeEngine("alpha", 0.01);
    const b = new FakeEngine("beta", 0.02);
    const w = await world([a, b]);
    await seed(w);
    const plan = (await (await w.api(`/connections/${w.conn.id}/ai/plan`)).json()) as { prompts: { prompt: string; phrase: string }[]; engines: { id: string }[]; estimatedCostUsd: number; brands: string[] };
    const phrases = plan.prompts.map((p) => p.phrase).sort();
    expect(phrases).toEqual(["competitive intelligence tools", "klue alternatives", "klue vs crayon", "what is competitive intelligence"]);
    expect(plan.brands).toEqual(["Acme", "Klue", "Crayon"]);
    expect(plan.estimatedCostUsd).toBe(0.12); // 4 questions x ($0.01 + $0.02)
    expect(a.calls).toHaveLength(0);
    const one = (await (await w.api(`/connections/${w.conn.id}/ai/plan?limit=2&engines=alpha`)).json()) as { prompts: unknown[]; engines: unknown[]; estimatedCostUsd: number };
    expect(one.prompts).toHaveLength(2);
    expect(one.engines).toHaveLength(1);
    expect(one.estimatedCostUsd).toBe(0.02);
  });

  it("keeps the questions balanced: competitor-name questions are capped at 40% and two per competitor, and fragments are skipped", async () => {
    const w = await world([new FakeEngine("fake")]);
    const many = ["klue alternatives", "klue vs crayon", "klue pricing", "klue competitors", "crayon alternatives", "klue vs", "competitive intelligence tools", "competitive intelligence software", "competitive intelligence platform", "competitive intelligence solutions", "competitive intelligence service"];
    for (const p of many) await w.cand(p);
    const plan = (await (await w.api(`/connections/${w.conn.id}/ai/plan?limit=10`)).json()) as { prompts: { phrase: string; prompt: string }[] };
    const phrases = plan.prompts.map((p) => p.phrase);
    expect(phrases).not.toContain("klue vs"); // a comparison missing one side
    const klue = phrases.filter((p) => /klue/.test(p));
    expect(klue.length).toBeLessThanOrEqual(2);
    expect(phrases.length - phrases.filter((p) => /klue|crayon/.test(p)).length).toBeGreaterThanOrEqual(5);
    expect(plan.prompts.every((p) => !/acme/i.test(p.prompt))).toBe(true); // wording never names the project
  });

  it("runs only with confirm and a maximum cost, refuses when the estimate is above it, then stores answers, citations and mentions and charges the ledger", async () => {
    const e = new FakeEngine("fake");
    const w = await world([e]);
    await seed(w);
    expect((await w.api(`/connections/${w.conn.id}/ai/run`, { body: { max_cost_usd: 1 } })).status).toBe(400);
    expect((await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: false, max_cost_usd: 1 } })).status).toBe(400);
    expect((await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true } })).status).toBe(400);
    const over = await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 0.03 } });
    expect(over.status).toBe(400);
    expect(((await over.json()) as { error: string }).error).toBe("over_max_cost");
    expect(e.calls).toHaveLength(0);

    const r = (await (await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 1 } })).json()) as { planned: number; completed: number; failed: number; costUsd: number; stoppedReason: string | null };
    expect(r).toMatchObject({ planned: 4, completed: 4, failed: 0, costUsd: 0.04, stoppedReason: null });
    expect(e.calls).toHaveLength(4);
    const rows = await db.query<{ answer: string; citations: { url: string }[]; mentions: Record<string, { count: number }>; cost_usd: string }>("SELECT answer, citations, mentions, cost_usd FROM ai_runs");
    expect(rows).toHaveLength(4);
    expect(rows[0]!.citations[0]!.url).toBe("https://g2.com/x");
    expect(rows[0]!.mentions.Klue!.count).toBe(1);
    expect(rows[0]!.mentions.Acme!.count).toBe(1);
    const spent = await db.query<{ n: string }>("SELECT sum(cost_usd) AS n FROM ledger WHERE endpoint = 'ai_answer'");
    expect(Number(spent[0]!.n)).toBeCloseTo(0.04, 6);

    const v = (await (await w.api(`/connections/${w.conn.id}/ai/visibility`)).json()) as { answered: number; brands: { name: string; mentionRate: number }[]; engines: { engine: string; answered: number }[]; topCited: { host: string; count: number }[] };
    expect(v.answered).toBe(4);
    expect(v.engines).toEqual([{ engine: "fake", model: "m1", answered: 4 }]);
    expect(v.brands.find((b) => b.name === "Klue")!.mentionRate).toBe(1);
    expect(v.brands.find((b) => b.name === "Crayon")!.mentionRate).toBe(0);
    expect(v.topCited[0]).toMatchObject({ host: "g2.com", count: 4 });

    const recent = (await (await w.api(`/connections/${w.conn.id}/ai/recent?limit=2`)).json()) as { runs: { prompt: string; answer: string }[] };
    expect(recent.runs).toHaveLength(2);

    // the assistant tool reads the same stored numbers and runs nothing new
    const t = await runTool({ service: undefined as never, properties: undefined as never, projects: w.profiles, ai: w.ai }, w.user.caller, "ai_visibility", {});
    expect(t.ok && (t.value as { answered: number }).answered).toBe(4);
    expect(e.calls).toHaveLength(4);
  });

  it("repeats exactly the first batch's questions, and visibility can be read for one batch of dates", async () => {
    const e = new FakeEngine("fake");
    const w = await world([e]);
    await seed(w);
    expect(((await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 1, repeat_baseline: true } })).status)).toBe(409); // nothing asked yet
    await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 1 } });
    const asked = new Set(e.calls);
    await db.query("UPDATE ai_runs SET created_at = '2026-10-22T10:00:00Z'");
    // the ranking changes (a new, better phrase appears) but the repeat must not follow it
    await w.cand("competitive intelligence platform", 9);
    const plain = (await (await w.api(`/connections/${w.conn.id}/ai/plan`)).json()) as { prompts: { prompt: string }[] };
    expect(plain.prompts.some((p) => !asked.has(p.prompt))).toBe(true);
    e.calls.length = 0;
    const r = (await (await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 1, repeat_baseline: true } })).json()) as { completed: number };
    expect(r.completed).toBe(asked.size);
    expect(new Set(e.calls)).toEqual(asked);
    const day = async (d: string) => (await (await w.api(`/connections/${w.conn.id}/ai/visibility?from=${d}&to=${d}`)).json()) as { answered: number };
    expect((await day("2026-10-22")).answered).toBe(asked.size);
    expect((await day(new Date().toISOString().slice(0, 10))).answered).toBe(asked.size);
    expect(((await (await w.api(`/connections/${w.conn.id}/ai/visibility`)).json()) as { answered: number }).answered).toBe(asked.size * 2);
  });

  it("waits out an engine's rate limit (429) and retries the same question instead of giving up, and paces its calls", async () => {
    const waits: number[] = [];
    let n = 0;
    const flaky = new FakeEngine("rl", 0.01, async () => {
      if (n++ < 3) throw new AiEngineError("rl", "rl answered HTTP 429: too many", 429);
      return { answer: "Klue and Acme are options.", urls: [] };
    });
    const w = await world([flaky], { confirm: true, sleep: async (ms) => void waits.push(ms), paceMs: 500 });
    await seed(w);
    const r = (await (await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 1 } })).json()) as { planned: number; completed: number; failed: number; stoppedReason: string | null };
    expect(r).toMatchObject({ planned: 4, completed: 4, failed: 0, stoppedReason: null });
    expect(waits.filter((ms) => ms >= 10_000)).toEqual([10_000, 20_000, 40_000]);
    expect(waits.filter((ms) => ms === 500).length).toBeGreaterThanOrEqual(1);
  });

  it("gives up on a rate limit that never clears, after the retries, without billing anything", async () => {
    const stuck = new FakeEngine("rl2", 0.01, async () => {
      throw new AiEngineError("rl2", "rl2 answered HTTP 429: too many", 429);
    });
    const w = await world([stuck]);
    await seed(w);
    const r = (await (await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 1, limit: 2 } })).json()) as { completed: number; failed: number; costUsd: number };
    expect(r.completed).toBe(0);
    expect(r.costUsd).toBe(0);
    expect(stuck.calls.length).toBe(5 * r.failed); // the first try plus four waited retries per question
  });

  it("stops cleanly when the caller's budget is reached, and keeps what it already got", async () => {
    const e = new FakeEngine("fake", 0.05);
    const w = await world([e]);
    await seed(w);
    await db.query("UPDATE callers SET daily_cap_usd = 0.12 WHERE id = $1", [w.user.caller]);
    const r = (await (await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 5 } })).json()) as { completed: number; stoppedReason: string | null };
    expect(r.completed).toBe(2);
    expect(r.stoppedReason).toContain("budget reached");
    expect(await db.query("SELECT 1 FROM ai_runs")).toHaveLength(2);
  });

  it("stops using an engine whose key is rejected, still uses the other, and records the error without losing anything", async () => {
    const bad = new FakeEngine("bad", 0.01, () => { throw new AiEngineAuthError("bad", "bad rejected the API key (HTTP 401)"); });
    const good = new FakeEngine("good", 0.01);
    const w = await world([bad, good]);
    await seed(w);
    const r = (await (await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 5 } })).json()) as { completed: number; failed: number; stoppedReason: string | null };
    expect(r.completed).toBe(4);
    expect(r.failed).toBeGreaterThanOrEqual(1);
    expect(r.stoppedReason).toContain("bad");
    expect(bad.calls.length).toBeLessThan(4); // not asked again after the first rejection (concurrent calls may already be in flight)
    const errs = await db.query<{ error: string }>("SELECT error FROM ai_runs WHERE error IS NOT NULL");
    expect(errs[0]!.error).toContain("rejected the API key");
    const v = (await (await w.api(`/connections/${w.conn.id}/ai/visibility`)).json()) as { answered: number; failed: number };
    expect(v).toMatchObject({ answered: 4 });
    expect(v.failed).toBeGreaterThanOrEqual(1);
  });

  it("reports nothing configured instead of failing, keeps data private to the owner, and deletes with the project", async () => {
    const none = await world([]);
    await seed(none);
    const r = await none.api(`/connections/${none.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 1 } });
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: string }).error).toBe("ai_not_configured");
    expect(((await (await none.api("/ai/engines")).json()) as { engines: unknown[] }).engines).toEqual([]);
  });

  it("keeps answers private to the owner and deletes them with the project", async () => {
    const e = new FakeEngine("fake");
    const w = await world([e]);
    await seed(w);
    await w.api(`/connections/${w.conn.id}/ai/run`, { body: { confirm: true, max_cost_usd: 1 } });
    await w.accounts.register("o@example.com", PW);
    const other = (await w.accounts.login("o@example.com", PW))!.token;
    for (const path of [`/connections/${w.conn.id}/ai/plan`, `/connections/${w.conn.id}/ai/visibility`, `/connections/${w.conn.id}/ai/recent`]) expect((await w.api(path, { token: other })).status, path).toBe(404);
    expect((await w.api(`/connections/${w.conn.id}/ai/run`, { token: other, body: { confirm: true, max_cost_usd: 1 } })).status).toBe(404);
    expect((await w.api(`/connections/${w.conn.id}/ai/visibility`, { token: null })).status).toBe(401);
    expect(await db.query("SELECT 1 FROM ai_runs")).not.toHaveLength(0);
    await db.query("DELETE FROM connections WHERE id = $1", [w.conn.id]);
    expect(await db.query("SELECT 1 FROM ai_runs")).toHaveLength(0);
  });
});
