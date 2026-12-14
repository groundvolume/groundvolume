// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountService } from "../src/accounts";
import { createApp } from "../src/app";
import { ConnectionService } from "../src/connections";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { BlockedAddressError, createSafePost, isPrivateIp, type HttpPost } from "../src/net";
import { PropertyService } from "../src/properties";
import { KeywordService } from "../src/service";
import { Vault } from "../src/vault";
import { WebhookService, describeFailure } from "../src/webhooks";
import { createTestDb } from "./helpers/db";

describe("isPrivateIp: IPv6 forms that carry an IPv4 address", () => {
  it("blocks mapped, compatible, NAT64 and 6to4 forms in hex and dotted notation", () => {
    const blocked = [
      "::ffff:7f00:1", "::ffff:127.0.0.1", "::ffff:a00:1", "::ffff:c0a8:101", "::ffff:a9fe:a9fe", // mapped: loopback, 10/8, 192.168/16, metadata
      "::7f00:1", "::127.0.0.1", "::a00:1", // IPv4-compatible
      "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b::10.0.0.1", // NAT64
      "2002:7f00:1::1", "2002:a9fe:a9fe::1", // 6to4 of loopback / metadata
      "0:0:0:0:0:ffff:7f00:1", "0000:0000:0000:0000:0000:ffff:7f00:0001", // long forms
      "::ffff:0:7f00:1", "::ffff:0:a9fe:a9fe", "0:0:0:0:ffff:0:10.0.0.1", // IPv4-translated
      "64:ff9b:1::1", "64:ff9b:1:abcd::7f00:1", // local-use NAT64
      "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:db8::1", "100::1", // Teredo, documentation, discard
      "::1", "::", "fe80::1", "febf::1", "fec0::1", "fd00::1", "fc00::1", "ff02::1",
    ];
    for (const ip of blocked) expect(isPrivateIp(ip), ip).toBe(true);
    const allowed = ["::ffff:808:808", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:0:808:808"];
    for (const ip of allowed) expect(isPrivateIp(ip), ip).toBe(false);
  });

  it("agrees with how URL normalises literal addresses", () => {
    for (const raw of ["https://[::ffff:127.0.0.1]/", "https://[::127.0.0.1]/", "https://[64:ff9b::127.0.0.1]/", "https://[2002:7f00:1::1]/"]) {
      const host = new URL(raw).hostname.replace(/^\[|\]$/g, "");
      expect(isPrivateIp(host), `${raw} -> ${host}`).toBe(true);
    }
  });
});

describe("createSafePost hard deadline", () => {
  it("gives up on a receiver that drips one byte at a time, even though the socket is never idle", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      const t = setInterval(() => res.write("x"), 50);
      res.on("close", () => clearInterval(t));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const post = createSafePost({ allowPrivate: true, timeoutMs: 5_000, totalTimeoutMs: 400 });
    const started = Date.now();
    const e = await post(`http://127.0.0.1:${port}/`, "{}", {}).catch((x) => x);
    server.closeAllConnections();
    server.close();
    expect(String(e.message)).toMatch(/took longer than 400 ms/);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe("webhook hardening", () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
    await migrate(db);
  });

  async function setup(post: HttpPost) {
    let now = new Date("2026-10-23T10:00:00Z");
    const vault = new Vault(randomBytes(32));
    const webhooks = new WebhookService(db, vault, post, {}, () => now);
    const accounts = new AccountService(db, { allowSignup: true });
    const app = createApp({ db, service: new KeywordService(db, null), properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789", accountsApi: { accounts, connections: new ConnectionService(db, vault), webhooks } });
    const user = await accounts.register("me@example.com", "correct horse battery");
    const session = (await accounts.login("me@example.com", "correct horse battery"))!.token;
    const dash = (path: string, body?: unknown, method?: string) => app.request(`/app/api${path}`, { method: method ?? (body ? "POST" : "GET"), headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { webhooks, dash, user, tick: (ms: number) => (now = new Date(now.getTime() + ms)) };
  }

  it("refuses private addresses written as IPv6 literals", async () => {
    const w = await setup(async () => ({ status: 200, body: "" }));
    for (const url of ["https://[::ffff:127.0.0.1]/h", "https://[::ffff:7f00:1]/h", "https://[64:ff9b::a9fe:a9fe]/h", "https://[2002:7f00:1::1]/h", "https://[::1]/h", "https://10.0.0.5/h"]) {
      expect((await w.dash("/webhooks", { url })).status, url).toBe(400);
    }
  });

  it("tells the owner only a generic reason, never the resolved address or system error", async () => {
    expect(describeFailure(new BlockedAddressError("evil.example", "10.0.0.7"))).toBe("blocked: that address is not allowed");
    expect(describeFailure(new Error("connect ECONNREFUSED 10.0.0.7:443"))).toBe("could not connect to the receiver");
    expect(describeFailure(new Error("took longer than 15000 ms"))).toBe("timed out");
    const w = await setup(async () => {
      throw new BlockedAddressError("evil.example", "10.0.0.7");
    });
    const made = (await (await w.dash("/webhooks", { url: "https://evil.example/h" })).json()) as { id: number };
    const r = (await (await w.dash(`/webhooks/${made.id}/test`, {})).json()) as any;
    expect(r.delivered).toBe(false);
    expect(JSON.stringify(r)).not.toContain("10.0.0.7");
    const list = JSON.stringify(await (await w.dash(`/webhooks/${made.id}/deliveries`)).json());
    expect(list).not.toContain("10.0.0.7");
    expect(list).toContain("blocked");
  });

  it("limits how often a webhook can be tested", async () => {
    const w = await setup(async () => ({ status: 200, body: "" }));
    const made = (await (await w.dash("/webhooks", { url: "https://example.com/h" })).json()) as { id: number };
    let last: any;
    for (let i = 0; i < 11; i++) last = await (await w.dash(`/webhooks/${made.id}/test`, {})).json();
    expect(last.error).toContain("too many tests");
    w.tick(61_000);
    expect(((await (await w.dash(`/webhooks/${made.id}/test`, {})).json()) as any).delivered).toBe(true);
  });

  it("never sends a delivery that was queued before its webhook was switched off", async () => {
    const sent: string[] = [];
    const w = await setup(async (url) => {
      sent.push(url);
      return { status: 200, body: "" };
    });
    const made = (await (await w.dash("/webhooks", { url: "https://example.com/h" })).json()) as { id: number };
    await w.webhooks.emit(w.user.caller, "site.synced", null, { site: { id: 1, site: "x" }, results: [] });
    await db.query("UPDATE webhooks SET active = false WHERE id = $1", [made.id]);
    await w.webhooks.processDue();
    expect(sent).toEqual([]);
    const d = await w.webhooks.deliveries(w.user.caller, made.id);
    expect(d![0]).toMatchObject({ status: "failed", lastError: "the webhook is switched off" });
  });

  it("one slow receiver does not hold up the others", async () => {
    const order: string[] = [];
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<void>((r) => (releaseSlow = r));
    const w = await setup(async (url) => {
      if (url.includes("slow")) await slow;
      order.push(url);
      return { status: 200, body: "" };
    });
    await w.dash("/webhooks", { url: "https://slow.example.com/h" });
    await w.dash("/webhooks", { url: "https://fast.example.com/h" });
    await w.webhooks.emit(w.user.caller, "site.synced", null, { site: { id: 1, site: "x" }, results: [] });
    const run = w.webhooks.processDue();
    await new Promise((r) => setTimeout(r, 100));
    expect(order).toEqual(["https://fast.example.com/h"]);
    releaseSlow();
    await run;
    expect(order).toHaveLength(2);
  });
});
