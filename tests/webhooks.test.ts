// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountService } from "../src/accounts";
import { createApp } from "../src/app";
import { ConnectionService } from "../src/connections";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import type { HttpPost } from "../src/net";
import { PropertyService } from "../src/properties";
import type { SiteQuerySource } from "../src/sources/types";
import { KeywordService } from "../src/service";
import { Vault } from "../src/vault";
import { WebhookService, signPayload, siteSyncedData } from "../src/webhooks";
import { createTestDb } from "./helpers/db";

const PW = "correct horse battery";
let db: Db;

type Sent = { url: string; body: string; headers: Record<string, string> };

async function world(opts: { status?: () => number; fail?: () => boolean } = {}) {
  let now = new Date("2026-10-23T10:00:00Z");
  const sent: Sent[] = [];
  const post: HttpPost = async (url, body, headers) => {
    if (opts.fail?.()) throw new Error("ECONNREFUSED");
    sent.push({ url, body, headers });
    return { status: opts.status?.() ?? 200, body: "ok" };
  };
  const vault = new Vault(randomBytes(32));
  const webhooks = new WebhookService(db, vault, post, {}, () => now);
  const gsc: SiteQuerySource = { name: "gsc", fetchQueries: async () => [{ query: "klue alternatives", impressions: 100, clicks: 1, position: 8 }] };
  const properties = new PropertyService(db, { gsc });
  properties.onSynced = (caller, site, results) => void webhooks.emit(caller, "site.synced", site.id, siteSyncedData(site, results));
  const accounts = new AccountService(db, { allowSignup: true });
  const app = createApp({
    db, service: new KeywordService(db, null), properties, adminKey: "admin-key-0123456789",
    accountsApi: { accounts, connections: new ConnectionService(db, vault), webhooks },
  });
  const user = await accounts.register("me@example.com", PW);
  const other = await accounts.register("o@example.com", PW);
  const session = (await accounts.login("me@example.com", PW))!.token;
  const dash = (path: string, init: { method?: string; body?: unknown } = {}) =>
    app.request(`/app/api${path}`, { method: init.method ?? (init.body ? "POST" : "GET"), headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) });
  const prop = await properties.register(user.caller, "sc-domain:a.example.com", { gsc: true, bing: false });
  const otherProp = await properties.register(other.caller, "sc-domain:b.example.com", { gsc: true, bing: false });
  return { webhooks, properties, dash, sent, user, other, prop, otherProp, tick: (ms: number) => (now = new Date(now.getTime() + ms)), vault };
}

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
});

describe("webhooks", () => {
  it("creates a webhook with a secret shown once, validates the URL, and lists it without the secret", async () => {
    const w = await world();
    const bad = await w.dash("/webhooks", { body: { url: "http://example.com/hook" } });
    expect(bad.status).toBe(400);
    expect((await w.dash("/webhooks", { body: { url: "https://127.0.0.1/hook" } })).status).toBe(400);
    expect((await w.dash("/webhooks", { body: { url: "https://user:pw@example.com/hook" } })).status).toBe(400);
    const made = (await (await w.dash("/webhooks", { body: { url: "https://example.com/hook", label: "n8n" } })).json()) as { id: number; secret: string };
    expect(made.secret.startsWith("whsec_")).toBe(true);
    const listed = JSON.stringify(await (await w.dash("/webhooks")).json());
    expect(listed).toContain("n8n");
    expect(listed).not.toContain(made.secret);
    const stored = await db.query<{ secret_enc: string }>("SELECT secret_enc FROM webhooks");
    expect(stored[0]!.secret_enc).not.toContain(made.secret);
    expect((await w.dash("/webhooks", { body: { url: "https://example.com/h", property_id: w.otherProp.id } })).status).toBe(404);
  });

  it("sends a signed site.synced event after a sync, and the signature verifies with the secret", async () => {
    const w = await world();
    const made = (await (await w.dash("/webhooks", { body: { url: "https://example.com/hook" } })).json()) as { secret: string };
    await w.properties.sync(w.user.caller, w.prop.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(await w.webhooks.processDue()).toBe(1);
    expect(w.sent).toHaveLength(1);
    const s = w.sent[0]!;
    const payload = JSON.parse(s.body);
    expect(payload).toMatchObject({ event: "site.synced", data: { site: { id: w.prop.id, site: "sc-domain:a.example.com" }, results: [{ source: "gsc", status: "ok", rows: 1 }] } });
    expect(payload.id).toMatch(/^evt_/);
    expect(s.headers["X-Groundvolume-Event"]).toBe("site.synced");
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(s.headers["X-Groundvolume-Signature"]!);
    expect(m).toBeTruthy();
    expect(signPayload(made.secret, Number(m![1]), s.body)).toBe(m![2]);
    expect(signPayload("whsec_wrong", Number(m![1]), s.body)).not.toBe(m![2]);
  });

  it("only notifies the right owner, and a site-limited webhook ignores other sites", async () => {
    const w = await world();
    await w.dash("/webhooks", { body: { url: "https://example.com/all" } });
    const second = await w.properties.register(w.user.caller, "https://second.example.com/", { gsc: true, bing: false });
    await w.dash("/webhooks", { body: { url: "https://example.com/only-second", property_id: second.id } });
    await w.properties.sync(w.user.caller, w.prop.id);
    await w.properties.sync(w.other.caller, w.otherProp.id);
    await new Promise((r) => setTimeout(r, 50));
    await w.webhooks.processDue();
    expect(w.sent.map((s) => s.url)).toEqual(["https://example.com/all"]);
  });

  it("retries a failing receiver with backoff, then gives up and records why", async () => {
    let failing = true;
    const w = await world({ fail: () => failing });
    await w.dash("/webhooks", { body: { url: "https://example.com/hook" } });
    await w.properties.sync(w.user.caller, w.prop.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(await w.webhooks.processDue()).toBe(1);
    expect(await w.webhooks.processDue()).toBe(0); // not due again yet
    w.tick(61_000);
    expect(await w.webhooks.processDue()).toBe(1);
    failing = false;
    w.tick(5 * 60_000 + 1000);
    expect(await w.webhooks.processDue()).toBe(1);
    expect(w.sent).toHaveLength(1);
    const d = (await (await w.dash(`/webhooks/${(await w.webhooks.list(w.user.caller))[0]!.id}/deliveries`)).json()) as any;
    expect(d.deliveries[0]).toMatchObject({ status: "delivered", attempts: 3 });
  });

  it("marks a delivery failed after the last retry and switches a dead webhook off", async () => {
    const w = await world({ status: () => 500 });
    await w.dash("/webhooks", { body: { url: "https://example.com/hook" } });
    for (let i = 0; i < 10; i++) {
      await w.properties.sync(w.user.caller, w.prop.id);
      await new Promise((r) => setTimeout(r, 20));
      for (const ms of [0, 61_000, 5 * 60_000 + 1000, 30 * 60_000 + 1000]) {
        w.tick(ms);
        await w.webhooks.processDue();
      }
    }
    const hook = (await w.webhooks.list(w.user.caller))[0]!;
    expect(hook).toMatchObject({ active: false, lastStatus: "failed" });
    const d = await w.webhooks.deliveries(w.user.caller, hook.id);
    expect(d![0]).toMatchObject({ status: "failed", attempts: 4 });
    expect(d![0]!.lastError).toContain("HTTP 500");
    // a switched-off webhook receives nothing new
    const before = w.sent.length;
    await w.properties.sync(w.user.caller, w.prop.id);
    await new Promise((r) => setTimeout(r, 20));
    await w.webhooks.processDue();
    expect(w.sent.length).toBe(before);
  });

  it("the Test button sends a ping and reports the outcome", async () => {
    const w = await world();
    const made = (await (await w.dash("/webhooks", { body: { url: "https://example.com/hook" } })).json()) as { id: number };
    const r = (await (await w.dash(`/webhooks/${made.id}/test`, { method: "POST" })).json()) as any;
    expect(r).toMatchObject({ delivered: true, status: 200, error: null });
    expect(JSON.parse(w.sent[0]!.body).event).toBe("ping");
    expect((await w.dash("/webhooks/99999/test", { method: "POST" })).status).toBe(404);
  });

  it("can be deleted, and not by someone else", async () => {
    const w = await world();
    const made = (await (await w.dash("/webhooks", { body: { url: "https://example.com/hook" } })).json()) as { id: number };
    expect(await w.webhooks.remove(w.other.caller, made.id)).toBe(false);
    expect((await w.dash(`/webhooks/${made.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await w.webhooks.list(w.user.caller)).toEqual([]);
  });
});
