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
import { KeywordService } from "../src/service";
import { Vault, parseEncryptionKey } from "../src/vault";
import { createTestDb } from "./helpers/db";

const ADMIN = "admin-key-0123456789";
const PW = "correct horse battery";
let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
});

function build(opts: { allowSignup?: boolean; vault?: boolean } = {}) {
  const vault = opts.vault === false ? null : new Vault(randomBytes(32));
  const accounts = new AccountService(db, { allowSignup: opts.allowSignup ?? false });
  const connections = new ConnectionService(db, vault);
  const app = createApp({ db, service: new KeywordService(db, null), properties: new PropertyService(db, {}), adminKey: ADMIN, accountsApi: { accounts, connections } });
  const call = (path: string, init: { method?: string; token?: string; body?: unknown } = {}) =>
    app.request(`/app/api${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: { "Content-Type": "application/json", ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
  return { app, call, accounts, connections, vault };
}

async function signUp(call: ReturnType<typeof build>["call"], email = "me@example.com") {
  const res = await call("/auth/register", { body: { email, password: PW } });
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

describe("vault", () => {
  it("round-trips, uses a fresh nonce each time and rejects tampering or a wrong key", () => {
    const v = new Vault(randomBytes(32));
    const a = v.seal("app-password");
    expect(a).not.toContain("app-password");
    expect(v.seal("app-password")).not.toBe(a);
    expect(v.open(a)).toBe("app-password");
    expect(() => v.open(a.slice(0, -2) + "AA")).toThrow();
    expect(() => new Vault(randomBytes(32)).open(a)).toThrow();
  });
  it("only accepts a 32-byte key", () => {
    expect(() => parseEncryptionKey("short")).toThrow(/32 bytes/);
    expect(parseEncryptionKey(randomBytes(32).toString("hex"))).toHaveLength(32);
  });
});

describe("accounts", () => {
  it("lets the first account in and closes sign-up afterwards unless allowed", async () => {
    const { call } = build();
    await signUp(call);
    const second = await call("/auth/register", { body: { email: "other@example.com", password: PW } });
    expect(second.status).toBe(403);
    expect(((await second.json()) as { error: string }).error).toBe("signup_closed");
    const open = build({ allowSignup: true });
    expect((await open.call("/auth/register", { body: { email: "other@example.com", password: PW } })).status).toBe(201);
  });

  it("rejects weak passwords and duplicate emails (case-insensitive)", async () => {
    const { call } = build({ allowSignup: true });
    expect((await call("/auth/register", { body: { email: "a@example.com", password: "short" } })).status).toBe(400);
    await signUp(call, "Dup@Example.com");
    expect((await call("/auth/register", { body: { email: "dup@example.com", password: PW } })).status).toBe(409);
  });

  it("logs in with the right password only, and never stores the password or token in clear", async () => {
    const { call } = build();
    await signUp(call);
    expect((await call("/auth/login", { body: { email: "me@example.com", password: "wrong password here" } })).status).toBe(401);
    expect((await call("/auth/login", { body: { email: "nobody@example.com", password: PW } })).status).toBe(401);
    const ok = await call("/auth/login", { body: { email: "ME@example.com", password: PW } });
    const { token } = (await ok.json()) as { token: string };
    const stored = JSON.stringify(await db.query("SELECT * FROM users")) + JSON.stringify(await db.query("SELECT * FROM sessions"));
    expect(stored).not.toContain(PW);
    expect(stored).not.toContain(token);
  });

  it("requires a valid session, expires it, and logout ends it", async () => {
    const t0 = new Date("2026-10-01T00:00:00Z");
    let now = t0;
    const accounts = new AccountService(db, { allowSignup: true, now: () => now });
    await accounts.register("a@example.com", PW);
    const s = (await accounts.login("a@example.com", PW))!;
    expect(await accounts.userForSession(s.token)).not.toBeNull();
    expect(await accounts.userForSession("gvs_nope")).toBeNull();
    now = new Date(t0.getTime() + 31 * 86_400_000);
    expect(await accounts.userForSession(s.token)).toBeNull();
    now = t0;
    expect(await accounts.userForSession(s.token)).not.toBeNull();
    await accounts.logout(s.token);
    expect(await accounts.userForSession(s.token)).toBeNull();

    const { call } = build();
    expect((await call("/connections")).status).toBe(401);
    expect((await call("/connections", { token: "gvs_bad" })).status).toBe(401);
  });

  it("mints an API key that works on /v1 and replaces the previous one", async () => {
    const { app, call } = build();
    const token = await signUp(call);
    const key1 = ((await (await call("/api-key", { token, method: "POST", body: {} })).json()) as { api_key: string }).api_key;
    const v1 = (k: string) => app.request("/v1/properties", { headers: { Authorization: `Bearer ${k}` } });
    expect((await v1(key1)).status).toBe(200);
    const key2 = ((await (await call("/api-key", { token, method: "POST", body: {} })).json()) as { api_key: string }).api_key;
    expect((await v1(key1)).status).toBe(401);
    expect((await v1(key2)).status).toBe(200);
  });
});

describe("connections", () => {
  const wp = { kind: "wordpress", label: "My blog", site_url: "https://blog.example.com", secret: "abcd efgh ijkl mnop", consent: true };

  it("lists connector kinds with the exact consent text", async () => {
    const { call } = build();
    const token = await signUp(call);
    const body = (await (await call("/connectors", { token })).json()) as { connectors: { kind: string; consent: string; scopes: string[] }[] };
    const w = body.connectors.find((c) => c.kind === "wordpress")!;
    expect(w.consent).toContain("cannot change anything");
    expect(w.scopes).toEqual(["read:posts", "read:seo-meta"]);
  });

  it("refuses to connect without consent, with an unknown kind, or without an encryption key", async () => {
    const { call } = build();
    const token = await signUp(call);
    expect((await call("/connections", { token, body: { ...wp, consent: false } })).status).toBe(400);
    expect((await call("/connections", { token, body: { ...wp, consent: undefined } })).status).toBe(400);
    expect((await call("/connections", { token, body: { ...wp, kind: "nonsense" } })).status).toBe(400);
    const noVault = build({ vault: false, allowSignup: true });
    const t2 = await signUp(noVault.call, "second@example.com");
    const res = await noVault.call("/connections", { token: t2, body: wp });
    expect(res.status).toBe(503);
    expect(await db.query("SELECT 1 FROM connections")).toHaveLength(0);
  });

  it("stores the credential encrypted, never returns it, and the worker can decrypt it", async () => {
    const { call, connections, accounts } = build();
    const token = await signUp(call);
    const res = await call("/connections", { token, body: wp });
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain("abcd efgh");
    expect(JSON.stringify(await (await call("/connections", { token })).json())).not.toContain("abcd efgh");
    const raw = JSON.stringify(await db.query("SELECT secret_enc FROM connections"));
    expect(raw).not.toContain("abcd efgh");
    const user = (await accounts.userForSession(token))!;
    const id = (await connections.list(user.caller))[0]!.id;
    expect(await connections.secretFor(user.caller, id)).toBe("abcd efgh ijkl mnop");
  });

  it("keeps each user's connections private", async () => {
    const { call, connections, accounts } = build({ allowSignup: true });
    const a = await signUp(call, "a@example.com");
    const b = await signUp(call, "b@example.com");
    const created = (await (await call("/connections", { token: a, body: wp })).json()) as { connection: { id: number } };
    expect(((await (await call("/connections", { token: b })).json()) as { connections: unknown[] }).connections).toHaveLength(0);
    expect((await call(`/connections/${created.connection.id}`, { token: b, method: "DELETE" })).status).toBe(404);
    const userB = (await accounts.userForSession(b))!;
    expect(await connections.secretFor(userB.caller, created.connection.id)).toBeNull();
    expect(((await (await call("/connections", { token: a })).json()) as { connections: unknown[] }).connections).toHaveLength(1);
  });

  it("disconnect deletes the connection and credential but keeps the consent record", async () => {
    const { call } = build();
    const token = await signUp(call);
    const created = (await (await call("/connections", { token, body: wp })).json()) as { connection: { id: number } };
    expect((await call(`/connections/${created.connection.id}`, { token, method: "DELETE" })).status).toBe(200);
    expect(await db.query("SELECT 1 FROM connections")).toHaveLength(0);
    const log = ((await (await call("/consent-log", { token })).json()) as { events: { event: string }[] }).events.map((e) => e.event);
    expect(log).toEqual(["disconnected", "connected"]);
  });

  it("records sync status so a broken connection is visible", async () => {
    const { call, connections, accounts } = build();
    const token = await signUp(call);
    const created = (await (await call("/connections", { token, body: wp })).json()) as { connection: { id: number; status: string } };
    expect(created.connection.status).toBe("pending");
    const user = (await accounts.userForSession(token))!;
    await connections.recordSync(user.caller, created.connection.id, "error", "site returned 401");
    const c = (await connections.list(user.caller))[0]!;
    expect(c).toMatchObject({ status: "error", lastStatus: "error", lastMessage: "site returned 401" });
  });
});
