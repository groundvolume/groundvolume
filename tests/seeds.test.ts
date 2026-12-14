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
import { PropertyService } from "../src/properties";
import type { KeywordVolume, KeywordVolumeProvider, KeywordVolumeRequest, KeywordVolumeResult } from "../src/providers/types";
import { overlapOf } from "../src/seeds";
import { KeywordService } from "../src/service";
import { Vault } from "../src/vault";
import { createTestDb } from "./helpers/db";

const PW = "correct horse battery";
let db: Db;

class FakeProvider implements KeywordVolumeProvider {
  readonly name = "fake";
  readonly source = "fake:google_ads";
  readonly label = "measured" as const;
  readonly licenceClass = "commercial-ok" as const;
  maxKeywordsPerRequest = 1000;
  calls: KeywordVolumeRequest[] = [];
  volumes: Record<string, number | null> = {};
  estimateCostUsd() {
    return 0.09;
  }
  async fetchKeywordVolume(req: KeywordVolumeRequest): Promise<KeywordVolumeResult> {
    this.calls.push(req);
    const items: KeywordVolume[] = req.keywords.map((k) => ({ keyword: k, searchVolume: k in this.volumes ? this.volumes[k]! : null, cpc: 1, competitionIndex: 10, monthly: [] }));
    return { items, costUsd: 0.09 };
  }
}

async function world(opts: { paid?: boolean } = { paid: true }) {
  const provider = new FakeProvider();
  const store = new DiscoveryStore(db);
  const service = new KeywordService(db, opts.paid === false ? null : provider, { cacheTtlDays: 30 });
  const accounts = new AccountService(db, { allowSignup: true });
  const app = createApp({
    db, service, properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789",
    discovery: { store, politeness: null as never },
    accountsApi: { accounts, connections: new ConnectionService(db, new Vault(randomBytes(32))) },
  });
  const user = await accounts.register("me@example.com", PW);
  const other = await accounts.register("o@example.com", PW);
  const session = (await accounts.login("me@example.com", PW))!.token;
  const fullKey = await accounts.rotateApiKey(user);
  const dash = (path: string, body?: unknown) =>
    app.request(`/app/api${path}`, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const get = (path: string, key: string) => app.request(`/v1${path}`, { headers: { Authorization: `Bearer ${key}` } });
  const makeKey = async (body: Record<string, unknown> = {}) => ((await (await dash("/data-keys", { label: "t", scopes: ["keywords:read", "sites:read"], ...body })).json()) as { key: string }).key;

  const seed = (await store.addSeeds(user.caller, ["remote jobs no experience"], "en", "us"))[0]!;
  const otherSeed = (await store.addSeeds(other.caller, ["secret topic"], "en", "us"))[0]!;
  const addCandidate = async (caller: string, seedId: number, phrase: string, count: number, visibility: "private" | "shared" = "private") => {
    const now = new Date().toISOString();
    const rows = await db.query<{ id: string }>(
      `INSERT INTO candidates (canonical_key, phrase, language, country, is_question, visibility, owner_caller, first_seen, last_seen, sighting_count)
       VALUES ($1,$2,'en','us',false,$3,$4,$5,$5,$6) RETURNING id`,
      [phrase, phrase, visibility, visibility === "shared" ? null : caller, now, count],
    );
    await db.query("INSERT INTO candidate_sightings (candidate_id, source, seed_id, count, first_seen, last_seen) VALUES ($1,'google_suggest',$2,$3,$4,$4)", [rows[0]!.id, seedId, count, now]);
  };
  for (const [p, n] of [["remote jobs no experience no degree", 9], ["remote jobs no experience needed", 7], ["remote jobs no experience part time", 3], ["work from home jobs for beginners", 2], ["remote jobs no experience texas", 1]] as const) await addCandidate(user.caller, seed.id, p, n);
  await addCandidate(other.caller, otherSeed.id, "secret topic phrase", 4);
  return { app, dash, get, makeKey, fullKey, provider, store, user, other, seed, otherSeed, service };
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
});

describe("overlap", () => {
  it("is the share of the seed's own words found in the phrase, ignoring plurals and filler words", () => {
    expect(overlapOf("competitor tracking software", "competitor tracking software free")).toBe(1);
    expect(overlapOf("competitor tracking software", "companies that are competitors")).toBeCloseTo(0.33, 2);
    expect(overlapOf("remote jobs no experience", "remote job with no experience")).toBe(1);
    expect(overlapOf("", "anything")).toBe(0);
  });
});

describe("measuring discovered phrases", () => {
  it("previews the cost without spending, then measures on confirm, and a second preview finds nothing left", async () => {
    const w = await world();
    w.provider.volumes = { "remote jobs no experience no degree": 2400, "remote jobs no experience needed": 1600, "remote jobs no experience part time": 480 };
    const preview = (await (await w.dash("/seeds/measure", { seed_ids: [w.seed.id] })).json()) as any;
    expect(preview.mode).toBe("preview");
    expect(preview.preview).toMatchObject({ phrases: 5, requests: 1, estimatedCostUsd: 0.09, paidLookups: "enabled" });
    expect(w.provider.calls).toHaveLength(0);
    const done = (await (await w.dash("/seeds/measure", { seed_ids: [w.seed.id], confirm: true })).json()) as any;
    expect(done.mode).toBe("measured");
    expect(done.result).toMatchObject({ measured: 3, noData: 2, costUsd: 0.09 });
    expect(w.provider.calls).toHaveLength(1);
    const again = (await (await w.dash("/seeds/measure", { seed_ids: [w.seed.id] })).json()) as any;
    expect(again.preview.phrases).toBe(0);
    const list = (await (await w.dash("/seeds")).json()) as any;
    expect(list.seeds[0]).toMatchObject({ phrase: "remote jobs no experience", discovered: 5, measured: 3 });
  });

  it("is refused cleanly when paid lookups are off", async () => {
    const off = await world({ paid: false });
    expect((await off.dash("/seeds/measure", { seed_ids: [off.seed.id], confirm: true })).status).toBe(409);
  });

  it("never touches another account's seeds", async () => {
    const w = await world();
    const preview = (await (await w.dash("/seeds/measure", { seed_ids: [w.otherSeed.id] })).json()) as any;
    expect(preview.preview.phrases).toBe(0);
  });
});

describe("GET /v1/seeds and /v1/seeds/{id}/phrases", () => {
  async function measured() {
    const w = await world();
    w.provider.volumes = { "remote jobs no experience no degree": 2400, "remote jobs no experience needed": 1600, "remote jobs no experience part time": 480, "work from home jobs for beginners": 90 };
    await w.dash("/seeds/measure", { seed_ids: [w.seed.id], confirm: true });
    return w;
  }

  it("returns discovered phrases with measured volumes, highest first, labelled, and only measured ones by default", async () => {
    const w = await measured();
    const key = await w.makeKey();
    const r = (await (await w.get(`/seeds/${w.seed.id}/phrases`, key)).json()) as any;
    expect(r.seed.phrase).toBe("remote jobs no experience");
    expect(r.phrases.map((p: any) => [p.phrase, p.volume])).toEqual([["remote jobs no experience no degree", 2400], ["remote jobs no experience needed", 1600], ["remote jobs no experience part time", 480], ["work from home jobs for beginners", 90]]);
    expect(r.phrases[0]).toMatchObject({ phraseLabel: "estimated", volumeLabel: "measured", volumeSource: "fake:google_ads", overlap: 1, sightings: 9 });
    expect(r.note).toContain("measured");
    const all = (await (await w.get(`/seeds/${w.seed.id}/phrases?include_unmeasured=true`, key)).json()) as any;
    expect(all.phrases).toHaveLength(5);
    expect(all.phrases[4]).toMatchObject({ phrase: "remote jobs no experience texas", volume: null, volumeLabel: null });
  });

  it("filters by volume, overlap and text, sorts, paginates and exports CSV", async () => {
    const w = await measured();
    const key = await w.makeKey();
    const big = (await (await w.get(`/seeds/${w.seed.id}/phrases?min_volume=500`, key)).json()) as any;
    expect(big.phrases.map((p: any) => p.volume)).toEqual([2400, 1600]);
    const onTopic = (await (await w.get(`/seeds/${w.seed.id}/phrases?min_overlap=0.9`, key)).json()) as any;
    expect(onTopic.phrases.map((p: any) => p.phrase)).not.toContain("work from home jobs for beginners");
    expect(((await (await w.get(`/seeds/${w.seed.id}/phrases?q=part%20time`, key)).json()) as any).phrases).toHaveLength(1);
    const page = (await (await w.get(`/seeds/${w.seed.id}/phrases?limit=2`, key)).json()) as any;
    expect(page.next_cursor).toBeTruthy();
    const next = (await (await w.get(`/seeds/${w.seed.id}/phrases?limit=2&cursor=${page.next_cursor}`, key)).json()) as any;
    expect(next.phrases.map((p: any) => p.volume)).toEqual([480, 90]);
    const csv = await (await w.get(`/seeds/${w.seed.id}/phrases?format=csv`, key)).text();
    expect(csv.split("\r\n")[0]).toBe("phrase,volume,difficulty,overlap,sightings,sources,isQuestion,volumeSource,volumeAsOf");
    expect((await w.get(`/seeds/${w.seed.id}/phrases?sort=drop`, key)).status).toBe(400);
  });

  it("lists seeds, needs the keywords:read scope, and refuses limited keys and other accounts' seeds", async () => {
    const w = await measured();
    const seeds = (await (await w.get("/seeds", await w.makeKey())).json()) as any;
    expect(seeds.seeds).toEqual([expect.objectContaining({ phrase: "remote jobs no experience", discovered: 5, measured: 4 })]);
    expect((await w.get("/seeds", await w.makeKey({ scopes: ["sites:read"] }))).status).toBe(403);
    const prop = await db.query<{ id: string }>("INSERT INTO properties (caller, site_url, use_gsc) VALUES ($1,'https://a.example.com/',true) RETURNING id", [w.user.caller]);
    const limited = await w.makeKey({ property_id: Number(prop[0]!.id) });
    expect((await w.get("/seeds", limited)).status).toBe(403);
    expect((await w.get(`/seeds/${w.seed.id}/phrases`, limited)).status).toBe(403);
    expect((await w.get(`/seeds/${w.otherSeed.id}/phrases`, w.fullKey)).status).toBe(404);
    expect((await w.get("/seeds/abc/phrases", w.fullKey)).status).toBe(400);
  });

  it("never spends: reading phrases does not call the provider", async () => {
    const w = await measured();
    const before = w.provider.calls.length;
    await w.get(`/seeds/${w.seed.id}/phrases?include_unmeasured=true`, await w.makeKey());
    expect(w.provider.calls.length).toBe(before);
  });
});

describe("POST /app/api/keywords/measure (pasted list)", () => {
  it("previews the cost without spending, measures on confirm, skips unusable keywords, and finds nothing left afterwards", async () => {
    const w = await world();
    w.provider.volumes = { "competitor price tracker": 140, "price monitoring tool": 480 };
    const list = ["competitor price tracker", "price monitoring tool", "no demand phrase", "x".repeat(400), "bad<script>"];
    const preview = (await (await w.dash("/keywords/measure", { keywords: list.slice(0, 3).concat(["bad<script>"]) })).json()) as any;
    expect(preview.mode).toBe("preview");
    expect(preview.preview).toMatchObject({ valid: 3, invalid: 1, cached: 0, toLookUp: 3, requests: 1, estimatedCostUsd: 0.09, paidLookups: "enabled" });
    expect(w.provider.calls).toHaveLength(0);
    const done = (await (await w.dash("/keywords/measure", { keywords: list.slice(0, 3).concat(["bad<script>"]), confirm: true })).json()) as any;
    expect(done.result).toMatchObject({ measured: 2, noData: 1, invalid: 1, costUsd: 0.09 });
    expect(w.provider.calls).toHaveLength(1);
    const again = (await (await w.dash("/keywords/measure", { keywords: list.slice(0, 3) })).json()) as any;
    expect(again.preview.toLookUp).toBe(0);
    // the data API now serves what was measured, free
    const key = ((await (await w.dash("/data-keys", { label: "t", scopes: ["keywords:read"] })).json()) as { key: string }).key;
    const got = (await (await w.get("/keywords?keyword=price%20monitoring%20tool", key)).json()) as any;
    expect(got.results[0]).toMatchObject({ status: "measured", searchVolume: 480, label: "measured" });
  });

  it("is refused when paid lookups are off, and validates its input", async () => {
    const off = await world({ paid: false });
    expect(((await (await off.dash("/keywords/measure", { keywords: ["a thing"], confirm: true })).json()) as any).error).toBe("paid_lookups_disabled");
    expect((await off.dash("/keywords/measure", { keywords: [] })).status).toBe(400);
    expect((await off.dash("/keywords/measure", { keywords: Array.from({ length: 1001 }, (_, i) => `k${i}`) })).status).toBe(400);
  });
});
