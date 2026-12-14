// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ProviderAuthError, ProviderError } from "../src/providers/types";
import { BingOwnSiteSource, parseBingDate } from "../src/sources/bing";
import { SearchConsoleSource, parseServiceAccount } from "../src/sources/searchconsole";

const BS = String.fromCharCode(92);
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const KEY = { client_email: "signal@proj.iam.gserviceaccount.com", private_key: privateKey };

type Handler = (url: string, init: RequestInit) => { status?: number; body: unknown };
function fakeFetch(handler: Handler) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const { status = 200, body } = handler(url, init);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("parseServiceAccount", () => {
  const json = JSON.stringify({ client_email: "a@b.iam.gserviceaccount.com", private_key: "KEY" });
  it("accepts raw JSON and base64 JSON", () => {
    expect(parseServiceAccount(json)?.client_email).toBe("a@b.iam.gserviceaccount.com");
    expect(parseServiceAccount(Buffer.from(json).toString("base64"))?.client_email).toBe("a@b.iam.gserviceaccount.com");
  });
  it("restores real line breaks when the key carries literal backslash-n", () => {
    const damaged = JSON.stringify({ client_email: "a@b", private_key: `line1${BS}nline2` });
    // JSON.stringify escapes the backslash, so after parse the key holds a literal backslash-n
    expect(parseServiceAccount(damaged)?.private_key).toBe("line1\nline2");
  });
  it("returns null when unset and throws a clear error when malformed", () => {
    expect(parseServiceAccount(undefined)).toBeNull();
    expect(parseServiceAccount("   ")).toBeNull();
    expect(() => parseServiceAccount("{not json")).toThrow(/valid JSON/);
    expect(() => parseServiceAccount(JSON.stringify({ client_email: "x" }))).toThrow(/private_key/);
  });
});

describe("SearchConsoleSource", () => {
  const tokenBody = { access_token: "tok123", expires_in: 3600 };

  it("signs a valid RS256 JWT for the read-only scope and exchanges it for a token", async () => {
    const { impl, calls } = fakeFetch((url) =>
      url.includes("oauth2") ? { body: tokenBody } : { body: { rows: [] } },
    );
    const src = new SearchConsoleSource({ key: KEY, fetchImpl: impl, now: () => new Date("2026-10-01T00:00:00Z") });
    await src.fetchQueries("sc-domain:example.com", { startDate: "2026-07-01", endDate: "2026-09-28" });

    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [h, c, s] = form.get("assertion")!.split(".") as [string, string, string];
    const claims = JSON.parse(Buffer.from(c, "base64url").toString());
    expect(claims).toMatchObject({ iss: KEY.client_email, scope: "https://www.googleapis.com/auth/webmasters.readonly", aud: "https://oauth2.googleapis.com/token" });
    expect(claims.exp - claims.iat).toBe(3600);
    const ok = createVerify("RSA-SHA256").update(`${h}.${c}`).verify(createPublicKey(publicKey), Buffer.from(s, "base64url"));
    expect(ok).toBe(true);
  });

  it("fetches query-by-page rows with both dimensions", async () => {
    const { impl, calls } = fakeFetch((url) =>
      url.includes("oauth2")
        ? { body: tokenBody }
        : { body: { rows: [{ keys: ["crm tools", "https://example.com/crm"], clicks: 4, impressions: 120, position: 8.2 }, { keys: ["bad"], clicks: 1, impressions: 2 }] } },
    );
    const src = new SearchConsoleSource({ key: KEY, fetchImpl: impl });
    const rows = await src.fetchQueryPages("sc-domain:example.com", { startDate: "2026-07-01", endDate: "2026-09-28" });
    expect(rows).toEqual([{ query: "crm tools", page: "https://example.com/crm", impressions: 120, clicks: 4, position: 8.2 }]);
    expect(JSON.parse(String(calls[1]!.init.body))).toMatchObject({ dimensions: ["query", "page"] });
  });

  it("queries by query dimension, encodes the site URL, and maps rows", async () => {
    const { impl, calls } = fakeFetch((url) =>
      url.includes("oauth2")
        ? { body: tokenBody }
        : { body: { rows: [{ keys: ["crm tools"], clicks: 4, impressions: 120, ctr: 0.03, position: 8.2 }] } },
    );
    const src = new SearchConsoleSource({ key: KEY, fetchImpl: impl });
    const rows = await src.fetchQueries("sc-domain:example.com", { startDate: "2026-07-01", endDate: "2026-09-28" });
    expect(rows).toEqual([{ query: "crm tools", impressions: 120, clicks: 4, position: 8.2 }]);
    const api = calls[1]!;
    expect(api.url).toContain("/sites/sc-domain%3Aexample.com/searchAnalytics/query");
    expect((api.init.headers as Record<string, string>).Authorization).toBe("Bearer tok123");
    expect(JSON.parse(String(api.init.body))).toMatchObject({ dimensions: ["query"], startDate: "2026-07-01", endDate: "2026-09-28", startRow: 0 });
  });

  it("pages until a short page and reuses the cached token", async () => {
    const full = Array.from({ length: 25_000 }, (_, i) => ({ keys: [`q${i}`], clicks: 1, impressions: 2, position: 5 }));
    let apiCalls = 0;
    const { impl, calls } = fakeFetch((url) => {
      if (url.includes("oauth2")) return { body: tokenBody };
      apiCalls++;
      return { body: { rows: apiCalls === 1 ? full : [{ keys: ["last"], clicks: 0, impressions: 1, position: 9 }] } };
    });
    const src = new SearchConsoleSource({ key: KEY, fetchImpl: impl });
    const rows = await src.fetchQueries("https://example.com/", { startDate: "2026-07-01", endDate: "2026-09-28" });
    expect(rows).toHaveLength(25_001);
    expect(calls.filter((c) => c.url.includes("oauth2"))).toHaveLength(1);
    expect(JSON.parse(String(calls[2]!.init.body)).startRow).toBe(25_000);
  });

  it("tells you exactly what to do on 403 (add the service account as a user)", async () => {
    const { impl } = fakeFetch((url) => (url.includes("oauth2") ? { body: tokenBody } : { status: 403, body: {} }));
    const src = new SearchConsoleSource({ key: KEY, fetchImpl: impl });
    const err = await src.fetchQueries("sc-domain:example.com", { startDate: "2026-07-01", endDate: "2026-09-28" }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderAuthError);
    expect(err.message).toContain(KEY.client_email);
    expect(err.message).toContain("Search Console");
  });

  it("maps a rejected token request to ProviderAuthError and a missing property to ProviderError", async () => {
    const bad = fakeFetch(() => ({ status: 400, body: { error: "invalid_grant" } }));
    await expect(new SearchConsoleSource({ key: KEY, fetchImpl: bad.impl }).fetchQueries("sc-domain:x.com", { startDate: "2026-07-01", endDate: "2026-09-28" })).rejects.toBeInstanceOf(ProviderAuthError);
    const nf = fakeFetch((url) => (url.includes("oauth2") ? { body: tokenBody } : { status: 404, body: {} }));
    await expect(new SearchConsoleSource({ key: KEY, fetchImpl: nf.impl }).fetchQueries("sc-domain:x.com", { startDate: "2026-07-01", endDate: "2026-09-28" })).rejects.toBeInstanceOf(ProviderError);
  });

  it("reports an unusable private key as an auth error, not a crash", async () => {
    const src = new SearchConsoleSource({ key: { client_email: "a@b", private_key: "not a key" }, fetchImpl: fakeFetch(() => ({ body: {} })).impl });
    await expect(src.fetchQueries("sc-domain:x.com", { startDate: "2026-07-01", endDate: "2026-09-28" })).rejects.toBeInstanceOf(ProviderAuthError);
  });
});

describe("parseBingDate", () => {
  it("parses /Date(ms)/ with and without an offset", () => {
    expect(parseBingDate("/Date(1790000000000)/")?.getTime()).toBe(1790000000000);
    expect(parseBingDate("/Date(1790000000000-0800)/")?.getTime()).toBe(1790000000000);
  });
  it("returns null for junk", () => {
    expect(parseBingDate("2026-01-01")).toBeNull();
    expect(parseBingDate(undefined)).toBeNull();
  });
});

describe("BingOwnSiteSource", () => {
  const day = (iso: string) => `/Date(${new Date(`${iso}T12:00:00Z`).getTime()})/`;

  it("requires an API key", () => {
    expect(() => new BingOwnSiteSource({ apiKey: "" })).toThrow(ProviderAuthError);
  });

  it("aggregates daily rows per query inside the window, weighting position by impressions", async () => {
    const { impl, calls } = fakeFetch(() => ({
      body: {
        d: [
          { Query: "crm tools", Date: day("2026-09-10"), Impressions: 100, Clicks: 2, AvgImpressionPosition: 4 },
          { Query: "crm tools", Date: day("2026-09-11"), Impressions: 300, Clicks: 6, AvgImpressionPosition: 8 },
          { Query: "crm tools", Date: day("2026-05-01"), Impressions: 999, Clicks: 9, AvgImpressionPosition: 1 }, // before window
          { Query: "other", Date: day("2026-09-12"), Impressions: 10, Clicks: 0, AvgImpressionPosition: -1 },
        ],
      },
    }));
    const src = new BingOwnSiteSource({ apiKey: "K", fetchImpl: impl });
    const rows = await src.fetchQueries("https://example.com/", { startDate: "2026-07-01", endDate: "2026-09-28" });
    expect(calls[0]!.url).toContain("GetQueryStats");
    expect(calls[0]!.url).toContain("siteUrl=https%3A%2F%2Fexample.com%2F");
    const crm = rows.find((r) => r.query === "crm tools")!;
    expect(crm).toMatchObject({ impressions: 400, clicks: 8 });
    expect(crm.position).toBeCloseTo((4 * 100 + 8 * 300) / 400);
    expect(rows.find((r) => r.query === "other")!.position).toBeNull(); // -1 means no position
  });

  it("maps bad-key responses to ProviderAuthError and other failures to ProviderError", async () => {
    const auth = fakeFetch(() => ({ status: 400, body: JSON.stringify({ ErrorCode: 14, Message: "InvalidApiKey" }) }));
    await expect(new BingOwnSiteSource({ apiKey: "K", fetchImpl: auth.impl }).fetchQueries("https://x.com/", { startDate: "2026-07-01", endDate: "2026-09-28" })).rejects.toBeInstanceOf(ProviderAuthError);
    const boom = fakeFetch(() => ({ status: 500, body: "oops" }));
    await expect(new BingOwnSiteSource({ apiKey: "K", fetchImpl: boom.impl }).fetchQueries("https://x.com/", { startDate: "2026-07-01", endDate: "2026-09-28" })).rejects.toBeInstanceOf(ProviderError);
  });
});
