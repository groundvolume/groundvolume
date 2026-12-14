// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { engineOverlap, summariseEngine, type EngineStats, type RequestRecord } from "./metrics";
import type { EngineOutcome } from "./runner";

export interface RunMeta {
  startedAt: string;
  finishedAt: string;
  label: string;
  spacingMs: number;
  jitterMs: number;
  plan: string;
  seedCount: number;
  userAgent: string;
}

const f = (n: number | null | undefined, digits = 1) => (n === null || n === undefined ? "n/a" : n.toFixed(digits));
const p = (n: number | null | undefined) => (n === null || n === undefined ? "n/a" : `${(n * 100).toFixed(1)}%`);

export function buildSummary(records: RequestRecord[], engines: string[]) {
  const stats: EngineStats[] = engines.map((e) => summariseEngine(e, records));
  const overlaps: { a: string; b: string; jaccard: number | null }[] = [];
  for (let i = 0; i < engines.length; i++) {
    for (let j = i + 1; j < engines.length; j++) overlaps.push({ a: engines[i]!, b: engines[j]!, jaccard: engineOverlap(records, engines[i]!, engines[j]!) });
  }
  return { stats, overlaps };
}

/**
 * Human-readable report. It states the numbers the design assumed, next to what was
 * measured, so the design can be corrected instead of trusting guesses.
 */
export function renderReport(meta: RunMeta, outcomes: EngineOutcome[], stats: EngineStats[], overlaps: { a: string; b: string; jaccard: number | null }[]): string {
  const L: string[] = [];
  L.push(`# D0 autocomplete measurement`, "");
  L.push(`- Egress label: **${meta.label}** (home, datacenter, ...). Compare runs from different hosts before concluding anything about blocking.`);
  L.push(`- Started ${meta.startedAt}, finished ${meta.finishedAt}`);
  L.push(`- Plan: ${meta.plan}, seeds: ${meta.seedCount}, spacing ${meta.spacingMs} ms + up to ${meta.jitterMs} ms jitter per host`);
  L.push(`- User-Agent: \`${meta.userAgent}\``, "");

  L.push(`## Engine outcomes`, "", `| Engine | Status | Requests | Reason |`, `|---|---|---|---|`);
  for (const o of outcomes) L.push(`| ${o.engine} | ${o.status} | ${o.requests} | ${o.reason ?? ""} |`);
  L.push("");

  L.push(`## Yield and quality`, "", `| Engine | Requests | ok | empty | malformed | blocked/http/net | Avg suggestions per ok request | Unique (canonical) | Duplicate rate | Question share | p50 / p95 latency ms |`, `|---|---|---|---|---|---|---|---|---|---|---|`);
  for (const s of stats) {
    const bad = (s.outcomes.blocked ?? 0) + (s.outcomes.http_error ?? 0) + (s.outcomes.network_error ?? 0);
    L.push(`| ${s.engine} | ${s.requests} | ${s.outcomes.ok ?? 0} | ${s.outcomes.empty ?? 0} | ${s.outcomes.malformed ?? 0} | ${bad} | ${f(s.avgSuggestionsPerOkRequest)} | ${s.uniqueCanonical} | ${p(s.duplicateRate)} | ${p(s.questionShare)} | ${s.latencyMs.p50 ?? "n/a"} / ${s.latencyMs.p95 ?? "n/a"} |`);
  }
  L.push("");

  L.push(`## Unique keywords per seed (canonical)`, "", `| Engine | mean | median | p10 | p90 |`, `|---|---|---|---|---|`);
  for (const s of stats) L.push(`| ${s.engine} | ${f(s.perSeedUnique.mean)} | ${f(s.perSeedUnique.median, 0)} | ${f(s.perSeedUnique.p10, 0)} | ${f(s.perSeedUnique.p90, 0)} |`);
  L.push("");

  L.push(`## Yield by technique`, "");
  for (const s of stats) {
    L.push(`### ${s.engine}`, "", `| Technique | Requests | Avg suggestions | New canonical keys per request |`, `|---|---|---|---|`);
    for (const [t, v] of Object.entries(s.byTechnique)) L.push(`| ${t} | ${v.requests} | ${f(v.avgSuggestions)} | ${f(v.newCanonicalPerRequest, 2)} |`);
    L.push("");
  }

  L.push(`## Saturation (new canonical keys per block of 50 requests)`, "");
  for (const s of stats) L.push(`- **${s.engine}**: ${s.saturation.join(", ") || "n/a"}`);
  L.push("", `A curve that falls quickly means extra requests mostly rediscover known keywords; that is where to stop.`, "");

  L.push(`## Empty results by seed category`, "", `Sensitive categories legitimately return empty lists with HTTP 200.`, "", `| Engine | Category | Requests | Empty | Empty rate |`, `|---|---|---|---|---|`);
  for (const s of stats) for (const [c, v] of Object.entries(s.emptyBySeedCategory)) L.push(`| ${s.engine} | ${c} | ${v.requests} | ${v.empty} | ${p(v.requests ? v.empty / v.requests : null)} |`);
  L.push("");

  if (overlaps.length > 0) {
    L.push(`## Engine overlap (mean per-seed Jaccard on canonical keys)`, "");
    for (const o of overlaps) L.push(`- ${o.a} vs ${o.b}: ${f(o.jaccard, 3)}`);
    L.push("", `Low overlap means engines add different candidates; high overlap means a second engine adds little.`, "");
  }

  L.push(`## Design assumptions to check against these numbers`, "");
  L.push(`- Design 2.1 assumed about 10 suggestions per Google \`client=firefox\` request and about 15 for \`client=chrome\`. Measured above: **${f(stats.find((s) => s.engine === "google")?.avgSuggestionsPerOkRequest)}**.`);
  L.push(`- Design 6.3 assumed 1.5 s spacing is polite. Blocked/http/network counts above say whether it held from this host.`);
  L.push(`- Design 6.1 assumed about 70 requests per seed per engine at level 1. Compare "unique keywords per seed" with the cost in requests to decide the real depth and technique mix.`);
  L.push(`- Design 7.3 assumed silent blocks look like HTTP 200 with HTML or empty lists. \`malformed\` with \`parseFailure = html\` in requests.jsonl would confirm it happened.`);
  L.push(`- Design 9 assumed autocomplete presence is a demand proxy. This run cannot test that; it needs measured volumes (phase D3).`, "");
  return L.join("\n");
}
