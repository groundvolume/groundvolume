// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { PropertyService } from "../src/properties";
import { ProviderError } from "../src/providers/types";
import { SyncService } from "../src/sync";
import type { SiteQueryPageRow, SiteQueryRow, SiteQuerySource } from "../src/sources/types";
import { createTestDb } from "./helpers/db";

let db: Db;

class FakeGsc implements SiteQuerySource {
  readonly name = "gsc";
  queryCalls = 0;
  failPages = false;
  rows: SiteQueryRow[] = [
    { query: "klue alternatives", impressions: 900, clicks: 12, position: 8.4 },
    { query: "competitive intelligence tools", impressions: 400, clicks: 30, position: 14.2 },
    { query: "brand name", impressions: 50, clicks: 40, position: 1.1 },
    { query: "tiny phrase", impressions: 3, clicks: 0, position: 12 },
  ];
  pages: SiteQueryPageRow[] = [
    { query: "klue alternatives", page: "https://blog.example.com/klue-alternatives/", impressions: 800, clicks: 11, position: 8 },
    { query: "klue alternatives", page: "https://blog.example.com/", impressions: 100, clicks: 1, position: 10 },
    { query: "Competitive  Intelligence Tools", page: "https://blog.example.com/ci-tools/", impressions: 400, clicks: 30, position: 14.2 },
  ];
  async fetchQueries(): Promise<SiteQueryRow[]> {
    this.queryCalls++;
    return this.rows;
  }
  async fetchQueryPages(): Promise<SiteQueryPageRow[]> {
    if (this.failPages) throw new ProviderError("gsc", "boom");
    return this.pages;
  }
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
  for (const id of ["u1", "u2"]) await db.query("INSERT INTO callers (id, key_hash) VALUES ($1,$2)", [id, `h-${id}`]);
});

describe("ranking page per query and quick wins", () => {
  it("stores the page that ranks and lists page-one/two queries with it", async () => {
    const props = new PropertyService(db, { gsc: new FakeGsc() });
    const p = await props.register("u1", "https://blog.example.com/", { gsc: true, bing: false });
    const r = (await props.sync("u1", p.id))!;
    expect(r[0]).toMatchObject({ status: "ok", rows: 4, message: null });
    const wins = (await props.quickWins("u1", p.id))!;
    // positions 4-20 with at least 10 impressions: brand name (1.1) and tiny phrase (3 impressions) are out
    expect(wins.map((w) => w.query)).toEqual(["klue alternatives", "competitive intelligence tools"]);
    expect(wins[0]).toMatchObject({ page: "https://blog.example.com/klue-alternatives/", position: 8.4, upside: 78 });
    expect(wins[1]!.page).toBe("https://blog.example.com/ci-tools/");
  });

  it("a failed page fetch keeps the query data and says so", async () => {
    const gsc = new FakeGsc();
    gsc.failPages = true;
    const props = new PropertyService(db, { gsc });
    const p = await props.register("u1", "https://blog.example.com/", { gsc: true, bing: false });
    const r = (await props.sync("u1", p.id))!;
    expect(r[0]).toMatchObject({ status: "ok", rows: 4 });
    expect(r[0]!.message).toContain("ranking pages unavailable");
    const wins = (await props.quickWins("u1", p.id))!;
    expect(wins).toHaveLength(2);
    expect(wins[0]!.page).toBeNull();
  });

  it("never shows another caller's property", async () => {
    const props = new PropertyService(db, { gsc: new FakeGsc() });
    const p = await props.register("u1", "https://blog.example.com/", { gsc: true, bing: false });
    expect(await props.quickWins("u2", p.id)).toBeNull();
  });
});

describe("automatic search sync", () => {
  it("syncs properties that were never synced or are older than the interval, and skips fresh ones", async () => {
    let now = new Date("2026-10-10T00:00:00Z");
    const gsc = new FakeGsc();
    const props = new PropertyService(db, { gsc }, () => now);
    const p = await props.register("u1", "https://blog.example.com/", { gsc: true, bing: false });
    const sync = new SyncService(null as never, null as never, () => undefined, props);
    const day = 24 * 3_600_000;

    expect(await sync.runDueSearch(day)).toBe(1);
    expect(gsc.queryCalls).toBe(1);

    now = new Date(now.getTime() + 3_600_000);
    expect(await sync.runDueSearch(day)).toBe(0);
    expect(gsc.queryCalls).toBe(1);

    now = new Date(now.getTime() + day);
    expect(await sync.runDueSearch(day)).toBe(1);
    expect(gsc.queryCalls).toBe(2);
    expect((await props.get("u1", p.id))!.sync[0]!.status).toBe("ok");
  });

  it("one failing property does not stop the next", async () => {
    const gsc = new FakeGsc();
    const props = new PropertyService(db, { gsc });
    await props.register("u1", "https://a.example.com/", { gsc: true, bing: false });
    await props.register("u1", "https://b.example.com/", { gsc: true, bing: false });
    const real = props.sync.bind(props);
    let n = 0;
    props.sync = (async (...a: Parameters<typeof real>) => {
      if (n++ === 0) throw new Error("db hiccup");
      return real(...a);
    }) as typeof props.sync;
    const logs: string[] = [];
    const sync = new SyncService(null as never, null as never, (l) => logs.push(l), props);
    expect(await sync.runDueSearch(1000)).toBe(2);
    expect(logs.some((l) => l.includes("failed: db hiccup"))).toBe(true);
    expect(gsc.queryCalls).toBe(1);
  });
});
