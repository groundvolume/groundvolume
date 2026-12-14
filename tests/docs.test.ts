// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { DATA_API_PATH } from "../src/dataApi";
import { specPaths } from "../src/dataApiSpec";
import type { Db } from "../src/db";
import { migrate } from "../src/db";
import { PropertyService } from "../src/properties";
import { KeywordService } from "../src/service";
import { createTestDb } from "./helpers/db";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await migrate(db);
});

const makeApp = () => createApp({ db, service: new KeywordService(db, null), properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789" });

describe("published data API contract", () => {
  it("describes exactly the data routes the server registers", () => {
    const app = makeApp();
    const registered = app.routes
      .filter((r) => r.method === "GET" && DATA_API_PATH.test(r.path))
      .map((r) => r.path.replace(/:(\w+)/g, "{$1}"))
      .sort();
    expect([...new Set(registered)]).toEqual([...specPaths()].sort());
  });

  it("serves the OpenAPI document and the developer page without a key", async () => {
    const app = makeApp();
    const spec = (await (await app.request("/docs/openapi.json")).json()) as any;
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.components.securitySchemes.bearer.scheme).toBe("bearer");
    expect(spec.paths["/v1/sites/{id}/suggestions"].get.parameters.some((p: any) => p.name === "min_priority")).toBe(true);
    const page = await app.request("/docs");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Groundvolume data API");
    expect(html).toContain("GET /v1/sites/{id}/report");
    expect(html).toContain("X-Groundvolume-Signature");
  });

  it("uses the public URL when one is configured", async () => {
    const app = createApp({ db, service: new KeywordService(db, null), properties: new PropertyService(db, {}), adminKey: "admin-key-0123456789", accountsApi: { accounts: null as never, connections: null as never, publicUrl: "https://app.example.org/" } });
    const spec = (await (await app.request("/docs/openapi.json")).json()) as any;
    expect(spec.servers[0].url).toBe("https://app.example.org");
  });
});
