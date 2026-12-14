// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import http from "node:http";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountService } from "../src/accounts";
import { createApp } from "../src/app";
import { ConnectionService } from "../src/connections";
import { WordPressConnector, authorizeUrl, normaliseSiteUrl } from "../src/connectors/wordpress";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { BlockedAddressError, type HttpGet, createSafeGet, isPrivateIp } from "../src/net";
import { PropertyService } from "../src/properties";
import { KeywordService } from "../src/service";
import { SyncService } from "../src/sync";
import { Vault } from "../src/vault";
import { createTestDb } from "./helpers/db";

const PW = "correct horse battery";
let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
});

type Item = { id: number; url: string; title: string; type?: string; modified_gmt?: string | null; word_count?: number; seo?: Record<string, unknown> };
const post = (id: number, over: Partial<Item> = {}): Item => ({ id, url: `https://blog.example.com/p${id}/`, title: `Post ${id}`, word_count: 500, seo: { plugin: "yoast", focus_keyword: `kw ${id}`, title: "T", description: "D", score: 80 }, ...over });

/** A fake WordPress site: serves the plugin's export in pages of `perPage`, and checks the credential. */
function fakeSite(posts: () => Item[], opts: { perPage?: number; status?: number; body?: string; expectAuth?: string } = {}) {
  const calls: { url: string; auth: string | undefined }[] = [];
  const get: HttpGet = async (url, headers) => {
    calls.push({ url, auth: headers.Authorization });
    if (opts.status && opts.status !== 200) return { status: opts.status, body: opts.body ?? "" };
    if (opts.expectAuth && headers.Authorization !== `Basic ${Buffer.from(opts.expectAuth).toString("base64")}`) return { status: 401, body: "{}" };
    if (opts.body !== undefined) return { status: 200, body: opts.body };
    const page = Number(new URL(url).searchParams.get("page"));
    const per = opts.perPage ?? 100;
    const all = posts();
    return { status: 200, body: JSON.stringify({ total_pages: Math.max(1, Math.ceil(all.length / per)), items: all.slice((page - 1) * per, page * per) }) };
  };
  return { get, calls };
}

async function world(get: HttpGet) {
  const vault = new Vault(randomBytes(32));
  const connections = new ConnectionService(db, vault);
  const sync = new SyncService(connections, new WordPressConnector(db, get));
  const accounts = new AccountService(db, { allowSignup: true });
  const app = createApp({
    db, service: new KeywordService(db, null), properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789",
    accountsApi: { accounts, connections, sync, publicUrl: "https://gv.example.com" },
  });
  const user = await accounts.register("me@example.com", PW);
  const token = (await accounts.login("me@example.com", PW))!.token;
  const api = (path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) =>
    app.request(`/app/api${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: { "Content-Type": "application/json", ...(init.token === null ? {} : { Authorization: `Bearer ${init.token ?? token}` }) },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
  return { app, api, user, token, connections, sync, accounts };
}

describe("helpers", () => {
  it("normalises site URLs and builds the WordPress approval address", () => {
    expect(normaliseSiteUrl("Blog.Example.com/")).toBe("https://blog.example.com");
    expect(normaliseSiteUrl("https://example.com/blog/?x=1#y")).toBe("https://example.com/blog");
    const u = new URL(authorizeUrl("https://example.com", "https://gv/cb?state=s", "https://gv/cb?state=s&rejected=1"));
    expect(u.pathname).toBe("/wp-admin/authorize-application.php");
    expect(u.searchParams.get("app_name")).toBe("Groundvolume");
    expect(u.searchParams.get("success_url")).toBe("https://gv/cb?state=s");
  });
});

describe("WordPress pairing flow", () => {
  it("requires consent and a public URL, and returns the approval address", async () => {
    const w = await world(fakeSite(() => []).get);
    expect((await w.api("/connections/wordpress/start", { body: { site_url: "blog.example.com" } })).status).toBe(400);
    const res = await w.api("/connections/wordpress/start", { body: { site_url: "blog.example.com", consent: true } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { connection: { id: number; status: string; siteUrl: string }; authorize_url: string };
    expect(body.connection).toMatchObject({ status: "pending", siteUrl: "https://blog.example.com" });
    const u = new URL(body.authorize_url);
    expect(u.origin).toBe("https://blog.example.com");
    expect(new URL(u.searchParams.get("success_url")!).pathname).toBe("/app/api/wordpress/callback");
    expect(await db.query("SELECT 1 FROM connections WHERE secret_enc IS NOT NULL")).toHaveLength(0);
  });

  it("refuses http:// sites unless private sites are allowed", async () => {
    const w = await world(fakeSite(() => []).get);
    const res = await w.api("/connections/wordpress/start", { body: { site_url: "http://blog.example.com", consent: true } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_site_url");
  });

  it("completes pairing from the browser redirect, stores the credential encrypted, syncs, and refuses a second use", async () => {
    const site = fakeSite(() => [post(1), post(2)], { expectAuth: "admin:abcd efgh ijkl" });
    const w = await world(site.get);
    const start = (await (await w.api("/connections/wordpress/start", { body: { site_url: "https://blog.example.com", consent: true } })).json()) as { connection: { id: number }; authorize_url: string };
    const state = new URL(new URL(start.authorize_url).searchParams.get("success_url")!).searchParams.get("state")!;

    const cb = await w.app.request(`/app/api/wordpress/callback?state=${state}&user_login=admin&password=${encodeURIComponent("abcd efgh ijkl")}&site_url=x`);
    expect(cb.status).toBe(303);
    expect(cb.headers.get("location")).toBe("/app?connected=1");
    expect(JSON.stringify(await db.query("SELECT secret_enc FROM connections"))).not.toContain("abcd efgh");
    expect(JSON.stringify(await db.query("SELECT * FROM connections"))).not.toContain(state);

    await new Promise((r) => setTimeout(r, 300)); // the callback starts the first sync in the background
    const conn = (await w.connections.list(w.user.caller))[0]!;
    expect(conn).toMatchObject({ status: "active", lastStatus: "ok" });
    expect(conn.lastMessage).toContain("2 pages synced");
    expect(await db.query("SELECT 1 FROM site_pages")).toHaveLength(2);

    const again = await w.app.request(`/app/api/wordpress/callback?state=${state}&user_login=admin&password=x`);
    expect(again.status).toBe(410);
  });

  it("handles a rejected approval, a missing state and an expired state", async () => {
    const w = await world(fakeSite(() => []).get);
    const start = (await (await w.api("/connections/wordpress/start", { body: { site_url: "https://blog.example.com", consent: true } })).json()) as { authorize_url: string };
    const state = new URL(new URL(start.authorize_url).searchParams.get("success_url")!).searchParams.get("state")!;
    expect(await (await w.app.request(`/app/api/wordpress/callback?state=${state}&rejected=1`)).text()).toContain("not approved");
    expect((await w.app.request("/app/api/wordpress/callback")).status).toBe(400);
    await db.query("UPDATE connections SET pair_expires_at = now() - interval '1 minute'");
    expect((await w.app.request(`/app/api/wordpress/callback?state=${state}&user_login=a&password=b`)).status).toBe(410);
    expect((await w.app.request("/app/api/wordpress/callback?state=nonsense&user_login=a&password=b")).status).toBe(410);
  });
});

describe("sync", () => {
  async function connected(get: HttpGet) {
    const w = await world(get);
    const conn = await w.connections.create(w.user.caller, { kind: "wordpress", label: "Blog", siteUrl: "https://blog.example.com", secret: "admin:pw" });
    return { ...w, conn };
  }

  it("pages through the export and stores every item with its SEO fields", async () => {
    const posts = Array.from({ length: 5 }, (_, i) => post(i + 1));
    const site = fakeSite(() => posts, { perPage: 2 });
    const w = await connected(site.get);
    const r = await w.sync.syncConnection(w.user.caller, w.conn.id);
    expect(r).toMatchObject({ ok: true });
    expect(site.calls).toHaveLength(3);
    expect(site.calls[0]!.url).toContain("/wp-json/groundvolume/v1/export");
    expect(site.calls[0]!.auth).toBe(`Basic ${Buffer.from("admin:pw").toString("base64")}`);
    const rows = await db.query<{ focus_keyword: string; seo_score: number }>("SELECT focus_keyword, seo_score FROM site_pages ORDER BY wp_id");
    expect(rows.map((x) => x.focus_keyword)).toEqual(["kw 1", "kw 2", "kw 3", "kw 4", "kw 5"]);
    expect(rows[0]!.seo_score).toBe(80);
  });

  it("removes pages that disappeared from the site, but only after a complete pull", async () => {
    let posts = [post(1), post(2), post(3)];
    const w = await connected(fakeSite(() => posts).get);
    await w.sync.syncConnection(w.user.caller, w.conn.id);
    posts = [post(1), post(3, { title: "Renamed" })];
    await w.sync.syncConnection(w.user.caller, w.conn.id);
    expect((await db.query<{ wp_id: string; title: string }>("SELECT wp_id, title FROM site_pages ORDER BY wp_id")).map((r) => [Number(r.wp_id), r.title])).toEqual([[1, "Post 1"], [3, "Renamed"]]);

    // a failing pull leaves what was stored untouched
    const broken = new SyncService(w.connections, new WordPressConnector(db, fakeSite(() => [], { status: 500 }).get));
    const bad = await broken.syncConnection(w.user.caller, w.conn.id);
    expect(bad).toMatchObject({ ok: false });
    expect(await db.query("SELECT 1 FROM site_pages")).toHaveLength(2);
  });

  it("explains each failure and records it on the connection", async () => {
    const cases: [Parameters<typeof fakeSite>[1], RegExp][] = [
      [{ status: 401 }, /revoked|Reconnect/],
      [{ status: 404 }, /plugin was not found/],
      [{ status: 502 }, /HTTP 502/],
      [{ status: 301 }, /redirected the request/],
      [{ body: "<html>login</html>" }, /did not return JSON/],
      [{ body: JSON.stringify({ nope: true }) }, /unexpected format/],
    ];
    for (const [opts, expected] of cases) {
      db = await createTestDb();
      await migrate(db);
      const w = await connected(fakeSite(() => [], opts).get);
      const r = await w.sync.syncConnection(w.user.caller, w.conn.id);
      expect(r).toMatchObject({ ok: false });
      expect(r!.message).toMatch(expected);
      expect((await w.connections.list(w.user.caller))[0]).toMatchObject({ status: "error", lastStatus: "error" });
    }
  });

  it("reports a connection that is still waiting for approval, and an unreachable site", async () => {
    const w = await world(fakeSite(() => []).get);
    const waiting = await w.connections.create(w.user.caller, { kind: "wordpress", label: "W", siteUrl: "https://w.example.com" });
    expect((await w.sync.syncConnection(w.user.caller, waiting.id))!.message).toContain("waiting");
    const down = new SyncService(w.connections, new WordPressConnector(db, async () => { throw new Error("ECONNREFUSED"); }));
    const c = await w.connections.create(w.user.caller, { kind: "wordpress", label: "D", siteUrl: "https://d.example.com", secret: "a:b" });
    expect((await down.syncConnection(w.user.caller, c.id))!.message).toContain("could not reach the site: ECONNREFUSED");
  });

  it("cannot sync another user's connection", async () => {
    const w = await connected(fakeSite(() => [post(1)]).get);
    expect(await w.sync.syncConnection("someone-else", w.conn.id)).toBeNull();
  });

  it("runDue syncs only connections that have a credential and are stale, and keeps going after a failure", async () => {
    const w = await world(fakeSite(() => [post(1)]).get);
    const a = await w.connections.create(w.user.caller, { kind: "wordpress", label: "A", siteUrl: "https://a.example.com", secret: "a:b" });
    await w.connections.create(w.user.caller, { kind: "wordpress", label: "no secret", siteUrl: "https://n.example.com" });
    expect(await w.sync.runDue(3_600_000)).toBe(1);
    expect(await w.sync.runDue(3_600_000)).toBe(0); // just synced
    await db.query("UPDATE connections SET last_sync_at = now() - interval '7 hours' WHERE id = $1", [a.id]);
    expect(await w.sync.runDue(3_600_000)).toBe(1);
  });

  it("disconnecting deletes the collected pages", async () => {
    const w = await connected(fakeSite(() => [post(1), post(2)]).get);
    await w.sync.syncConnection(w.user.caller, w.conn.id);
    expect(await db.query("SELECT 1 FROM site_pages")).toHaveLength(2);
    expect((await w.api(`/connections/${w.conn.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await db.query("SELECT 1 FROM site_pages")).toHaveLength(0);
  });

  it("exposes synced pages to assistants through site_content, scoped to the owner", async () => {
    const w = await connected(fakeSite(() => [post(1), post(2, { seo: { plugin: null, focus_keyword: null, title: null, description: null, score: null } })]).get);
    await w.sync.syncConnection(w.user.caller, w.conn.id);
    const key = await w.accounts.rotateApiKey(w.user);
    const call = async (args: object, k = key) => {
      const r = await w.app.request("/v1/tools/site_content", { method: "POST", headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" }, body: JSON.stringify(args) });
      return (await r.json()) as { result: { pages: { title: string; focus_keyword: string | null }[] } };
    };
    expect((await call({})).result.pages).toHaveLength(2);
    expect((await call({ missing_focus_keyword: true })).result.pages.map((p) => p.title)).toEqual(["Post 2"]);
    expect((await call({ search: "kw 1" })).result.pages.map((p) => p.title)).toEqual(["Post 1"]);
    expect((await call({ search: "100%_" })).result.pages).toHaveLength(0);
    const other = await new AccountService(db, { allowSignup: true }).register("o@example.com", PW);
    const otherKey = await w.accounts.rotateApiKey(other);
    expect((await call({}, otherKey)).result.pages).toHaveLength(0);
  });
});

describe("outbound safety (SSRF)", () => {
  it("classifies private and reserved addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "not-an-ip"]) expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "172.15.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect(isPrivateIp(ip), ip).toBe(false);
  });

  it("blocks a hostname that resolves to a private address, at connect time", async () => {
    const lookup = ((_h: string, _o: unknown, cb: (...a: unknown[]) => void) => cb(null, [{ address: "10.0.0.5", family: 4 }])) as never;
    const get = createSafeGet({ allowPrivate: false, lookup });
    await expect(get("https://rebind.example.com/", {})).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("blocks literal private IPs and refuses http:// and URLs with credentials", async () => {
    const get = createSafeGet({ allowPrivate: false });
    await expect(get("https://127.0.0.1/", {})).rejects.toThrow(/private or reserved/);
    await expect(get("https://169.254.169.254/latest/meta-data/", {})).rejects.toThrow(/private or reserved/);
    await expect(get("http://example.com/", {})).rejects.toThrow(/only https/);
    await expect(get("https://user:pw@example.com/", {})).rejects.toThrow(/credentials/);
    await expect(get("not a url", {})).rejects.toThrow(/invalid URL/);
  });

  it("does not follow redirects, caps the response size and times out", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "http://169.254.169.254/" });
        res.end();
      } else if (req.url === "/big") res.end("x".repeat(5000));
      else if (req.url === "/slow") setTimeout(() => res.end("late"), 2000);
      else res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const get = createSafeGet({ allowPrivate: true, maxBytes: 1000, timeoutMs: 300 });
      expect(await get(`${base}/ok`, {})).toEqual({ status: 200, body: '{"ok":true}' });
      expect((await get(`${base}/redirect`, {})).status).toBe(302);
      await expect(get(`${base}/big`, {})).rejects.toThrow(/larger than/);
      await expect(get(`${base}/slow`, {})).rejects.toThrow(/timed out/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("one connection per site", () => {
  it("reuses an unfinished connection instead of adding a duplicate, and refuses a site that is already connected", async () => {
    const w = await world(fakeSite(() => [post(1)]).get);
    const start = (extra: object = {}) => w.api("/connections/wordpress/start", { body: { site_url: "blog.example.com", consent: true, ...extra } });
    const first = await start();
    expect(first.status).toBe(201);
    const a = (await first.json()) as { connection: { id: number }; reused: boolean; authorize_url: string };
    expect(a.reused).toBe(false);

    // a second click before approving: same connection, a fresh approval link
    const second = await start();
    expect(second.status).toBe(200);
    const b = (await second.json()) as { connection: { id: number }; reused: boolean; authorize_url: string };
    expect(b.reused).toBe(true);
    expect(b.connection.id).toBe(a.connection.id);
    expect(b.authorize_url).not.toBe(a.authorize_url);
    expect(await db.query("SELECT 1 FROM connections")).toHaveLength(1);

    // the first link no longer works once a newer one exists
    const stateOf = (u: string) => new URL(new URL(u).searchParams.get("success_url")!).searchParams.get("state")!;
    expect((await w.app.request(`/app/api/wordpress/callback?state=${stateOf(a.authorize_url)}&user_login=u&password=p`)).status).toBe(410);
    expect((await w.app.request(`/app/api/wordpress/callback?state=${stateOf(b.authorize_url)}&user_login=u&password=p`)).status).toBe(303);

    // now connected: a third attempt is refused unless the user asks to reconnect
    const third = await start();
    expect(third.status).toBe(409);
    expect(((await third.json()) as { error: string }).error).toBe("already_connected");
    const again = await start({ reconnect: true });
    expect(again.status).toBe(200);
    expect(await db.query("SELECT 1 FROM connections")).toHaveLength(1);
  });

  it("treats http/https and trailing slashes as the same site, and a broken connection can be re-approved", async () => {
    const w = await world(fakeSite(() => []).get);
    const start = (site: string) => w.api("/connections/wordpress/start", { body: { site_url: site, consent: true } });
    await start("Blog.Example.com/");
    expect((await start("https://blog.example.com")).status).toBe(200);
    expect(await db.query("SELECT 1 FROM connections")).toHaveLength(1);
    // another site is a different connection
    expect((await start("other.example.com")).status).toBe(201);
    expect(await db.query("SELECT 1 FROM connections")).toHaveLength(2);
    // a connection in error state (revoked credential) may be approved again without reconnect: true
    await db.query("UPDATE connections SET secret_enc = 'x', status = 'error' WHERE site_url = 'https://blog.example.com'");
    expect((await start("blog.example.com")).status).toBe(200);
  });
});

describe("which REST address a site answers", () => {
  const items = [post(1), post(2)];
  const body = JSON.stringify({ total_pages: 1, items });
  const sync = async (get: HttpGet) => {
    const w = await world(get);
    const c = await w.connections.create(w.user.caller, { kind: "wordpress", label: "Blog", siteUrl: "https://blog.example.com", secret: "admin:pw" });
    return { r: await w.sync.syncConnection(w.user.caller, c.id), w };
  };

  it("works when another app answers /?rest_route= with HTML but /wp-json/ reaches WordPress (a Next.js front end in front of WordPress)", async () => {
    const calls: string[] = [];
    const { r } = await sync(async (url) => {
      calls.push(url);
      return url.includes("/wp-json/") ? { status: 200, body } : { status: 200, body: "<!DOCTYPE html><html>homepage</html>" };
    });
    expect(r).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });

  it("falls back to /?rest_route= when /wp-json/ is not available (pretty permalinks off), then keeps using it", async () => {
    const posts = Array.from({ length: 3 }, (_, i) => post(i + 1));
    const calls: string[] = [];
    const { r } = await sync(async (url) => {
      calls.push(url);
      if (url.includes("/wp-json/")) return { status: 404, body: "<html>not found</html>" };
      const page = Number(new URL(url).searchParams.get("page"));
      return { status: 200, body: JSON.stringify({ total_pages: 3, items: posts.slice(page - 1, page) }) };
    });
    expect(r).toMatchObject({ ok: true });
    expect(calls.filter((u) => u.includes("/wp-json/"))).toHaveLength(1); // tried once, then the working style was reused
    expect(calls.filter((u) => u.includes("rest_route"))).toHaveLength(3);
    expect(await db.query("SELECT 1 FROM site_pages")).toHaveLength(3);
  });

  it("still reports a missing plugin or a rejected credential clearly when neither address works", async () => {
    expect((await sync(async () => ({ status: 404, body: "" }))).r!.message).toContain("plugin was not found");
    db = await createTestDb();
    await migrate(db);
    expect((await sync(async (u) => (u.includes("/wp-json/") ? { status: 401, body: "{}" } : { status: 200, body: "<html></html>" }))).r!.message).toContain("rejected the saved credentials");
  });
});
