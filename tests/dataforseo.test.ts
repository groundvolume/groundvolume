// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { DataForSeoProvider, LIVE_REQUEST_COST_USD } from "../src/providers/dataforseo";
import { ProviderAuthError, ProviderError } from "../src/providers/types";

function fakeFetch(handler: (url: string, init: RequestInit) => { status?: number; body: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const { status = 200, body } = handler(url, init);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const okTask = (result: unknown[]) => ({
  status_code: 20000,
  tasks: [{ status_code: 20000, cost: 0.09, result }],
});

describe("DataForSeoProvider", () => {
  it("sends Basic auth built from CLEANED credentials (literal \\n and quotes stripped)", async () => {
    const { impl, calls } = fakeFetch(() => ({ body: okTask([]) }));
    const p = new DataForSeoProvider({ login: '"me@x.com\\n"', password: "secret\\n", fetchImpl: impl });
    await p.fetchKeywordVolume({ keywords: ["crm"], locationCode: 2840, languageCode: "en" });
    const auth = (calls[0]!.init.headers as Record<string, string>).Authorization!;
    expect(Buffer.from(auth.replace("Basic ", ""), "base64").toString()).toBe("me@x.com:secret");
  });

  it("refuses to construct without credentials", () => {
    expect(() => new DataForSeoProvider({ login: "", password: "x" })).toThrow(ProviderAuthError);
    expect(() => new DataForSeoProvider({ login: "x", password: "  " })).toThrow(ProviderAuthError);
  });

  it("maps HTTP 401 to ProviderAuthError, never to 'no data'", async () => {
    const { impl } = fakeFetch(() => ({ status: 401, body: {} }));
    const p = new DataForSeoProvider({ login: "a", password: "b", fetchImpl: impl });
    await expect(p.fetchKeywordVolume({ keywords: ["crm"], locationCode: 2840, languageCode: "en" })).rejects.toBeInstanceOf(ProviderAuthError);
  });

  it("maps an in-body 40101 status to ProviderAuthError", async () => {
    const { impl } = fakeFetch(() => ({ body: { status_code: 40101, status_message: "Authentication failed" } }));
    const p = new DataForSeoProvider({ login: "a", password: "b", fetchImpl: impl });
    await expect(p.fetchKeywordVolume({ keywords: ["crm"], locationCode: 2840, languageCode: "en" })).rejects.toBeInstanceOf(ProviderAuthError);
  });

  it("parses volumes, cpc, competition index and monthly history", async () => {
    const { impl } = fakeFetch(() => ({
      body: okTask([
        {
          keyword: "crm tools",
          search_volume: 5400,
          cpc: 12.3,
          competition_index: 61,
          monthly_searches: [{ year: 2026, month: 8, search_volume: 5000 }],
        },
      ]),
    }));
    const p = new DataForSeoProvider({ login: "a", password: "b", fetchImpl: impl });
    const r = await p.fetchKeywordVolume({ keywords: ["crm tools"], locationCode: 2840, languageCode: "en" });
    expect(r.items[0]).toEqual({
      keyword: "crm tools",
      searchVolume: 5400,
      cpc: 12.3,
      competitionIndex: 61,
      monthly: [{ year: 2026, month: 8, searchVolume: 5000 }],
    });
    expect(r.costUsd).toBe(0.09);
  });

  it("returns no-data items for keywords the provider omitted or nulled", async () => {
    const { impl } = fakeFetch(() => ({ body: okTask([{ keyword: "a b", search_volume: null }]) }));
    const p = new DataForSeoProvider({ login: "a", password: "b", fetchImpl: impl });
    const r = await p.fetchKeywordVolume({ keywords: ["a b", "missing kw"], locationCode: 2840, languageCode: "en" });
    expect(r.items.map((i) => i.searchVolume)).toEqual([null, null]);
    expect(r.items.map((i) => i.keyword)).toEqual(["a b", "missing kw"]);
  });

  it("raises ProviderError when the task itself fails", async () => {
    const { impl } = fakeFetch(() => ({ body: { status_code: 20000, tasks: [{ status_code: 40501, status_message: "Invalid Field" }] } }));
    const p = new DataForSeoProvider({ login: "a", password: "b", fetchImpl: impl });
    await expect(p.fetchKeywordVolume({ keywords: ["x"], locationCode: 2840, languageCode: "en" })).rejects.toBeInstanceOf(ProviderError);
  });

  it("prices a request flat regardless of keyword count", () => {
    const p = new DataForSeoProvider({ login: "a", password: "b" });
    expect(p.estimateCostUsd(1)).toBe(LIVE_REQUEST_COST_USD);
    expect(p.estimateCostUsd(1000)).toBe(LIVE_REQUEST_COST_USD);
  });

  it("rejects batches over the 1,000 keyword limit", async () => {
    const p = new DataForSeoProvider({ login: "a", password: "b" });
    const kws = Array.from({ length: 1001 }, (_, i) => `kw ${i}`);
    await expect(p.fetchKeywordVolume({ keywords: kws, locationCode: 2840, languageCode: "en" })).rejects.toBeInstanceOf(ProviderError);
  });

  it("reads the prepaid balance from the free account endpoint", async () => {
    const { impl, calls } = fakeFetch(() => ({ body: { tasks: [{ result: [{ money: { balance: 12.34 } }] }] } }));
    const p = new DataForSeoProvider({ login: "a", password: "b", fetchImpl: impl });
    expect(await p.balance()).toEqual({ balanceUsd: 12.34 });
    expect(calls[0]!.url).toContain("/appendix/user_data");
    expect(calls[0]!.init.method).toBe("GET");
  });
});
