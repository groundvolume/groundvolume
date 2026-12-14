// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import type { SeedLine } from "../src/d0/expand";
import type { RequestRecord } from "../src/d0/metrics";
import { estimateRequests, runMeasurement, type RunDeps, type RunOptions } from "../src/d0/runner";

const SEEDS: SeedLine[] = [
  { phrase: "standing desk", language: "en", country: "us", category: "general" },
  { phrase: "crm software", language: "en", country: "us", category: "b2b" },
];

const good = (q: string) => JSON.stringify([q, [`${q} one`, `${q} two`, `${q} three`, `${q} four`, `${q} five`, `${q} six`]]);

interface Harness {
  deps: RunDeps;
  records: RequestRecord[];
  requests: { url: string; at: number }[];
  clock: { t: number };
}

function harness(handler: (url: string, n: number) => { status?: number; body: string }): Harness {
  const clock = { t: 1_000 };
  const requests: { url: string; at: number }[] = [];
  const records: RequestRecord[] = [];
  let n = 0;
  const fetchImpl = (async (url: string) => {
    clock.t += 10; // each request takes 10ms
    requests.push({ url, at: clock.t });
    if (url.endsWith("/robots.txt")) {
      const r = handler(url, n);
      return new Response(r.body, { status: r.status ?? 200 });
    }
    n++;
    const r = handler(url, n);
    return new Response(r.body, { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  const deps: RunDeps = {
    fetchImpl,
    sleep: async (ms) => {
      clock.t += ms;
    },
    rng: () => 0,
    now: () => clock.t,
    onRecord: (r) => records.push(r),
    log: () => {},
  };
  return { deps, records, requests, clock };
}

const baseOpts = (over: Partial<RunOptions> = {}): RunOptions => ({
  seeds: SEEDS,
  engines: ["google"],
  techniques: ["direct", "questions"], // 13 requests per seed
  spacingMs: 1500,
  jitterMs: 0,
  maxRequestsPerEngine: 1000,
  userAgent: "GroundvolumeD0/0.1 (test)",
  canaryEvery: 1000,
  breakerThreshold: 5,
  ...over,
});

const okHandler = (url: string) => {
  if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
  const q = new URL(url).searchParams.get("q") ?? new URL(url).searchParams.get("query") ?? "";
  return { body: good(q) };
};

describe("runMeasurement: happy path", () => {
  it("runs robots check, canary, then every planned query, recording suggestions", async () => {
    const h = harness(okHandler);
    const out = await runMeasurement(baseOpts(), h.deps);
    expect(out).toEqual([{ engine: "google", status: "completed", reason: null, requests: 12 }]);
    expect(h.records).toHaveLength(12);
    expect(h.records[0]).toMatchObject({ engine: "google", seed: "standing desk", technique: "direct", outcome: "ok" });
    expect(h.records[0]!.suggestions).toHaveLength(6);
    expect(h.requests[0]!.url).toContain("/robots.txt");
    expect(h.requests[1]!.url).toContain("q=weather"); // canary
  });

  it("spaces requests to the same host by at least spacingMs", async () => {
    const h = harness(okHandler);
    await runMeasurement(baseOpts(), h.deps);
    const suggest = h.requests.filter((r) => !r.url.endsWith("/robots.txt"));
    for (let i = 1; i < suggest.length; i++) expect(suggest[i]!.at - suggest[i - 1]!.at).toBeGreaterThanOrEqual(1500);
  });

  it("makes google and youtube (same host) share one lane, so the combined rate stays polite", async () => {
    const h = harness(okHandler);
    await runMeasurement(baseOpts({ engines: ["google", "youtube"] }), h.deps);
    const suggest = h.requests.filter((r) => !r.url.endsWith("/robots.txt"));
    for (let i = 1; i < suggest.length; i++) expect(suggest[i]!.at - suggest[i - 1]!.at).toBeGreaterThanOrEqual(1500);
  });

  it("identifies itself and uses the requested locale", async () => {
    const h = harness(okHandler);
    await runMeasurement(baseOpts({ seeds: [{ phrase: "escritorio", language: "es", country: "mx", category: "es" }], techniques: ["direct"] }), h.deps);
    const call = h.requests.find((r) => r.url.includes("q=escritorio"))!;
    expect(call.url).toContain("hl=es");
    expect(call.url).toContain("gl=mx");
  });

  it("uses Bing's market format (language-COUNTRY)", async () => {
    const h = harness(okHandler);
    await runMeasurement(baseOpts({ engines: ["bing"], techniques: ["direct"], seeds: [SEEDS[0]!] }), h.deps);
    expect(h.requests.some((r) => r.url.includes("api.bing.com/osjson.aspx") && r.url.includes("mkt=en-US"))).toBe(true);
  });
});

describe("runMeasurement: safety", () => {
  it("skips an engine whose robots.txt disallows the path, and makes no suggest requests", async () => {
    const h = harness((url) => (url.endsWith("/robots.txt") ? { body: "User-agent: *\nDisallow: /complete/search\n" } : okHandler(url)));
    const out = await runMeasurement(baseOpts(), h.deps);
    expect(out[0]).toMatchObject({ engine: "google", status: "skipped", requests: 0 });
    expect(out[0]!.reason).toContain("DISALLOWS");
    expect(h.requests.every((r) => r.url.endsWith("/robots.txt"))).toBe(true);
  });

  it("treats an unreachable robots.txt (5xx or 429) as NOT allowed (fail closed)", async () => {
    for (const status of [500, 503, 429]) {
      const h = harness((url) => (url.endsWith("/robots.txt") ? { status, body: "" } : okHandler(url)));
      const out = await runMeasurement(baseOpts(), h.deps);
      expect(out[0], `status ${status}`).toMatchObject({ status: "skipped", requests: 0 });
    }
  });

  it("treats an unavailable robots.txt (4xx, e.g. an API host answering 400) as allowed, per RFC 9309", async () => {
    for (const status of [400, 403, 404, 410]) {
      const h = harness((url) => (url.endsWith("/robots.txt") ? { status, body: "" } : okHandler(url)));
      const out = await runMeasurement(baseOpts(), h.deps);
      expect(out[0], `status ${status}`).toMatchObject({ status: "completed" });
    }
  });

  it("aborts immediately on HTTP 429, after recording it", async () => {
    let served = 0;
    const h = harness((url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      if (url.includes("q=weather")) return { body: good("weather") };
      return ++served <= 3 ? { body: good("x") } : { status: 429, body: "Too Many Requests" };
    });
    const out = await runMeasurement(baseOpts(), h.deps);
    expect(out[0]).toMatchObject({ status: "aborted", requests: 4 });
    expect(out[0]!.reason).toContain("429");
    expect(h.records[3]).toMatchObject({ outcome: "blocked", httpStatus: 429 });
  });

  it("opens the breaker after consecutive unusable responses (HTML served with HTTP 200)", async () => {
    let served = 0;
    const h = harness((url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      if (url.includes("q=weather")) return { body: good("weather") };
      return ++served <= 2 ? { body: good("x") } : { body: "<!doctype html><html>unusual traffic</html>" };
    });
    const out = await runMeasurement(baseOpts({ breakerThreshold: 3 }), h.deps);
    expect(out[0]).toMatchObject({ status: "aborted", requests: 5 });
    expect(out[0]!.reason).toContain("3 consecutive");
    expect(h.records[2]).toMatchObject({ outcome: "malformed", parseFailure: "html" });
  });

  it("does NOT trip the breaker on empty results, which are legitimate (sensitive or odd queries)", async () => {
    let served = 0;
    const h = harness((url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      if (url.includes("q=weather")) return { body: good("weather") };
      return ++served % 2 === 0 ? { body: JSON.stringify(["q", []]) } : { body: good("x") };
    });
    const out = await runMeasurement(baseOpts({ breakerThreshold: 2 }), h.deps);
    expect(out[0]).toMatchObject({ status: "completed", requests: 12 });
  });

  it("refuses to start when the canary fails", async () => {
    const h = harness((url) => (url.endsWith("/robots.txt") ? { status: 404, body: "" } : { body: JSON.stringify(["weather", []]) }));
    const out = await runMeasurement(baseOpts(), h.deps);
    expect(out[0]).toMatchObject({ status: "aborted", requests: 0 });
    expect(out[0]!.reason).toContain("canary");
    expect(h.records).toHaveLength(0);
  });

  it("detects a SILENT block mid-run: real queries look fine, but the periodic canary starts failing", async () => {
    let canaries = 0;
    const h = harness((url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      if (url.includes("q=weather")) return ++canaries === 1 ? { body: good("weather") } : { body: JSON.stringify(["weather", []]) };
      return { body: good("x") };
    });
    const out = await runMeasurement(baseOpts({ canaryEvery: 5 }), h.deps);
    expect(out[0]).toMatchObject({ status: "aborted", requests: 5 });
    expect(out[0]!.reason).toContain("silent block");
  });

  it("stops at the per-engine request cap", async () => {
    const h = harness(okHandler);
    const out = await runMeasurement(baseOpts({ maxRequestsPerEngine: 7 }), h.deps);
    expect(out[0]).toMatchObject({ status: "capped", requests: 7 });
    expect(h.records).toHaveLength(7);
  });

  it("one engine aborting does not stop the others", async () => {
    const h = harness((url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "" };
      if (url.includes("api.bing.com")) return { status: 429, body: "" };
      return okHandler(url);
    });
    const out = await runMeasurement(baseOpts({ engines: ["google", "bing"] }), h.deps);
    expect(out.find((o) => o.engine === "bing")!.status).toBe("aborted");
    expect(out.find((o) => o.engine === "google")!.status).toBe("completed");
  });

  it("rejects an unknown engine, including ones deliberately left out", async () => {
    const h = harness(okHandler);
    await expect(runMeasurement(baseOpts({ engines: ["duckduckgo"] }), h.deps)).rejects.toThrow(/unknown engine/);
    await expect(runMeasurement(baseOpts({ engines: ["amazon"] }), h.deps)).rejects.toThrow(/unknown engine/);
  });
});

describe("estimateRequests", () => {
  it("multiplies seeds by queries per seed by engines, honouring the cap", () => {
    expect(estimateRequests({ seeds: SEEDS, techniques: ["direct", "questions"], engines: ["google", "bing"], maxRequestsPerEngine: 1000 })).toEqual({ perEngine: 12, total: 24 });
    expect(estimateRequests({ seeds: SEEDS, techniques: ["direct", "questions"], engines: ["google"], maxRequestsPerEngine: 10 })).toEqual({ perEngine: 10, total: 10 });
  });
});
