// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountService } from "../src/accounts";
import { createApp } from "../src/app";
import { ConnectionService } from "../src/connections";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { PropertyService } from "../src/properties";
import { KeywordService } from "../src/service";
import { Vault } from "../src/vault";
import { createTestDb } from "./helpers/db";

let db: Db;
let app: ReturnType<typeof createApp>;
let accounts: AccountService;

beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
  accounts = new AccountService(db, { allowSignup: true });
  app = createApp({
    db, service: new KeywordService(db, null), properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789",
    accountsApi: { accounts, connections: new ConnectionService(db, new Vault(randomBytes(32))) },
  });
});

describe("dashboard files", () => {
  it("serves the page, script and stylesheet with a strict content security policy", async () => {
    for (const [path, type] of [["/app", "text/html"], ["/app/", "text/html"], ["/app/app.js", "text/javascript"], ["/app/style.css", "text/css"]] as const) {
      const r = await app.request(path);
      expect(r.status, path).toBe(200);
      expect(r.headers.get("content-type"), path).toContain(type);
      const csp = r.headers.get("content-security-policy")!;
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain("unsafe-inline");
      expect(csp).not.toContain("unsafe-eval");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("the page loads only its own script and stylesheet, with no inline code", async () => {
    const html = await (await app.request("/app")).text();
    expect(html).toContain('<script src="/app/app.js" defer>');
    expect(html).not.toMatch(/<script(?![^>]*src=)/);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/https?:\/\//);
  });

  it("is not served when accounts are not enabled", async () => {
    const bare = createApp({ db, service: new KeywordService(db, null), properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789" });
    expect((await bare.request("/app")).status).toBe(404);
  });

  it("never writes untrusted text as HTML or evaluates strings as code", () => {
    const js = readFileSync(new URL("../src/dashboard/app.js", import.meta.url), "utf8");
    const forbidden = ["inner" + "HTML", "outer" + "HTML", "insertAdjacent" + "HTML", "document." + "write", "ev" + "al(", "new " + "Func" + "tion"];
    for (const token of forbidden) expect(js.includes(token), token).toBe(false);
  });
});

describe("dashboard tools endpoint", () => {
  it("runs tools as the signed-in user and rejects anonymous calls", async () => {
    await accounts.register("a@example.com", "correct horse battery");
    const token = (await accounts.login("a@example.com", "correct horse battery"))!.token;
    const run = (auth?: string) => app.request("/app/api/tools/keyword_metrics", { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify({ keywords: ["crm tools"] }) });
    expect((await run()).status).toBe(401);
    const ok = await run(token);
    expect(ok.status).toBe(200);
    expect(JSON.stringify(await ok.json())).toContain("not_looked_up");
    const bad = await app.request("/app/api/tools/keyword_metrics", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ keywords: [] }) });
    expect(bad.status).toBe(400);
  });
});
