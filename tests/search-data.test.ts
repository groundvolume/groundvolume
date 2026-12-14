// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountService } from "../src/accounts";
import { createApp } from "../src/app";
import { ConnectionService } from "../src/connections";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { PropertyService } from "../src/properties";
import { ProviderAuthError } from "../src/providers/types";
import { KeywordService } from "../src/service";
import type { SiteQueryRow, SiteQuerySource } from "../src/sources/types";
import { Vault } from "../src/vault";
import { createTestDb } from "./helpers/db";

const PW = "correct horse battery";
let db: Db;

class FakeGsc implements SiteQuerySource {
  readonly name = "gsc";
  calls: string[] = [];
  rows: SiteQueryRow[] = [
    { query: "klue alternatives", impressions: 900, clicks: 12, position: 8.4 },
    { query: "competitive intelligence tools", impressions: 400, clicks: 30, position: 14.2 },
    { query: "brand name", impressions: 50, clicks: 40, position: 1.1 },
  ];
  fail = false;
  async fetchQueries(siteUrl: string): Promise<SiteQueryRow[]> {
    this.calls.push(siteUrl);
    if (this.fail) throw new ProviderAuthError("gsc", "403 forbidden: add the service account as a user");
    return this.rows;
  }
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
});

async function world(opts: { gsc?: boolean; bing?: boolean } = { gsc: true }) {
  const gsc = new FakeGsc();
  const properties = new PropertyService(db, opts.gsc === false ? {} : { gsc });
  const accounts = new AccountService(db, { allowSignup: true });
  const connections = new ConnectionService(db, new Vault(randomBytes(32)));
  const app = createApp({
    db, service: new KeywordService(db, null), properties, adminKey: "admin-key-0123456789",
    searchSources: { gscClientEmail: opts.gsc === false ? null : "gv@project.iam.gserviceaccount.com", bing: opts.bing === true },
    accountsApi: { accounts, connections },
  });
  const user = await accounts.register("me@example.com", PW);
  const token = (await accounts.login("me@example.com", PW))!.token;
  const api = (path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) =>
    app.request(`/app/api${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: { "Content-Type": "application/json", ...(init.token === null ? {} : { Authorization: `Bearer ${init.token ?? token}` }) },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
  return { api, gsc, user, token, connections, accounts };
}

describe("search data from the dashboard", () => {
  it("tells the user what to do next: the address to add in Search Console", async () => {
    const w = await world();
    const info = (await (await w.api("/search")).json()) as { sources: { gsc: { configured: boolean; clientEmail: string }; bing: { configured: boolean } }; consent: { search_console: string }; properties: unknown[] };
    expect(info.sources.gsc).toEqual({ configured: true, clientEmail: "gv@project.iam.gserviceaccount.com" });
    expect(info.sources.bing.configured).toBe(false);
    expect(info.consent.search_console).toContain("cannot change anything");
    expect(info.properties).toEqual([]);
  });

  it("says the operator must set it up when no source is configured", async () => {
    const none = await world({ gsc: false });
    const i2 = (await (await none.api("/search")).json()) as { sources: { gsc: { configured: boolean; clientEmail: string | null } } };
    expect(i2.sources.gsc).toEqual({ configured: false, clientEmail: null });
  });

  it("requires consent, adds a site, syncs it, shows the top queries, and records the consent", async () => {
    const w = await world();
    expect((await w.api("/search/properties", { body: { site_url: "https://blog.example.com/" } })).status).toBe(400);
    const add = await w.api("/search/properties", { body: { site_url: "https://blog.example.com/", gsc: true, consent: true } });
    expect(add.status).toBe(201);
    const { property } = (await add.json()) as { property: { id: number; siteUrl: string; useGsc: boolean } };
    expect(property).toMatchObject({ siteUrl: "https://blog.example.com/", useGsc: true });

    const sync = (await (await w.api(`/search/properties/${property.id}/sync`, { body: {} })).json()) as { results: { source: string; status: string; rows: number }[] };
    expect(sync.results[0]).toMatchObject({ source: "gsc", status: "ok", rows: 3 });
    expect(w.gsc.calls).toEqual(["https://blog.example.com/"]);

    const q = (await (await w.api(`/search/properties/${property.id}/queries?limit=2`)).json()) as { queries: { query: string; impressions: number; position: number }[] };
    expect(q.queries.map((r) => r.query)).toEqual(["klue alternatives", "competitive intelligence tools"]);
    expect(q.queries[0]).toMatchObject({ impressions: 900, position: 8.4 });

    const log = ((await (await w.api("/consent-log")).json()) as { events: { event: string; detail: string }[] }).events;
    expect(log[0]).toMatchObject({ event: "connected" });
    expect(log[0]!.detail).toContain("Search Console: https://blog.example.com/");
  });

  it("explains a failed sync, refuses an unconfigured source or a bad address, and needs at least one source", async () => {
    const w = await world();
    const add = (body: object) => w.api("/search/properties", { body: { consent: true, ...body } });
    const ok = (await (await add({ site_url: "https://blog.example.com/" })).json()) as { property: { id: number } };
    w.gsc.fail = true;
    const failed = (await (await w.api(`/search/properties/${ok.property.id}/sync`, { body: {} })).json()) as { results: { status: string; message: string }[] };
    expect(failed.results[0]!.status).toBe("auth_failed");
    expect(failed.results[0]!.message).toContain("add the service account");

    const bing = await add({ site_url: "https://blog.example.com/", gsc: false, bing: true });
    expect(bing.status).toBe(409);
    expect(((await bing.json()) as { error: string; message: string }).message).toContain("not set up on this server");
    expect((await add({ site_url: "not a site", gsc: true })).status).toBe(400);
    expect((await add({ site_url: "https://blog.example.com/", gsc: false, bing: false })).status).toBe(400);
    expect((await w.api("/search/properties/9999/sync", { body: {} })).status).toBe(404);
    expect((await w.api("/search/properties/9999/queries")).status).toBe(404);
  });

  it("removing a site deletes everything synced from it, and the consent record stays", async () => {
    const w = await world();
    const { property } = (await (await w.api("/search/properties", { body: { site_url: "https://blog.example.com/", consent: true } })).json()) as { property: { id: number } };
    await w.api(`/search/properties/${property.id}/sync`, { body: {} });
    expect(await db.query("SELECT 1 FROM site_queries")).toHaveLength(3);
    expect((await w.api(`/search/properties/${property.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await db.query("SELECT 1 FROM site_queries")).toHaveLength(0);
    expect(await db.query("SELECT 1 FROM properties")).toHaveLength(0);
    const events = ((await (await w.api("/consent-log")).json()) as { events: { event: string }[] }).events.map((e) => e.event);
    expect(events).toEqual(["disconnected", "connected"]);
  });

  it("keeps each user's sites and queries private and requires sign-in", async () => {
    const w = await world();
    const { property } = (await (await w.api("/search/properties", { body: { site_url: "https://blog.example.com/", consent: true } })).json()) as { property: { id: number } };
    await w.api(`/search/properties/${property.id}/sync`, { body: {} });
    await w.accounts.register("o@example.com", PW);
    const other = (await w.accounts.login("o@example.com", PW))!.token;
    expect(((await (await w.api("/search", { token: other })).json()) as { properties: unknown[] }).properties).toHaveLength(0);
    expect((await w.api(`/search/properties/${property.id}/queries`, { token: other })).status).toBe(404);
    expect((await w.api(`/search/properties/${property.id}/sync`, { token: other, body: {} })).status).toBe(404);
    expect((await w.api(`/search/properties/${property.id}`, { token: other, method: "DELETE" })).status).toBe(404);
    expect((await w.api("/search", { token: null })).status).toBe(401);
  });
});
