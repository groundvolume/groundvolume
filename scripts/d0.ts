// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * D0: measure autocomplete yield and blocking behaviour from THIS machine.
 *
 *   npx tsx scripts/d0.ts --limit 20 --label home                # dry run (default): prints the plan, sends nothing
 *   npx tsx scripts/d0.ts --limit 20 --label home --contact you@example.com --go
 *
 * Nothing is sent without --go. A contact address is required with --go so requests identify themselves honestly.
 * Stops an engine at the first HTTP 429/403, after repeated unusable responses, or when the canary query fails.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLAN_PRESETS, parseSeeds } from "../src/d0/expand";
import type { RequestRecord } from "../src/d0/metrics";
import { buildSummary, renderReport } from "../src/d0/report";
import { ENGINES, estimateRequests, runMeasurement, type RunOptions } from "../src/d0/runner";

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const str = (k: string, d: string) => (typeof args[k] === "string" ? (args[k] as string) : d);
const num = (k: string, d: number) => (typeof args[k] === "string" ? Number(args[k]) : d);

const seedsFile = str("seeds", "scripts/d0-seeds.txt");
const limit = num("limit", 20);
const engines = str("engines", "google,bing,youtube").split(",").map((s) => s.trim()).filter(Boolean);
const plan = str("plan", "pilot") as "pilot" | "full";
const label = str("label", "unlabelled");
const contact = str("contact", process.env.D0_CONTACT ?? "");
const go = args.go === true;

if (!(plan in PLAN_PRESETS)) {
  console.error(`--plan must be one of: ${Object.keys(PLAN_PRESETS).join(", ")}`);
  process.exit(2);
}
for (const e of engines) {
  if (!ENGINES[e]) {
    console.error(`unknown engine "${e}". Available: ${Object.keys(ENGINES).join(", ")} (duckduckgo, amazon and ebay are off: robots.txt disallows them)`);
    process.exit(2);
  }
}

const allSeeds = parseSeeds(readFileSync(seedsFile, "utf8"));
const skip = num("skip", 0);
const sample = num("sample", 0);
let seeds: typeof allSeeds;
if (sample > 0) {
  // Evenly spaced sample after skipping the first `skip` seeds, so every category is represented
  // (the seed file is grouped by category, so taking the first N would cover only early categories).
  const pool = allSeeds.slice(skip);
  const n = Math.min(sample, pool.length);
  const stride = pool.length / n;
  seeds = Array.from({ length: n }, (_, i) => pool[Math.floor(i * stride)]!);
} else {
  seeds = allSeeds.slice(skip, skip + limit);
}
const opts: RunOptions = {
  seeds,
  engines,
  techniques: PLAN_PRESETS[plan],
  spacingMs: num("spacing-ms", 1500),
  jitterMs: num("jitter-ms", 500),
  maxRequestsPerEngine: num("max-requests-per-engine", 2000),
  userAgent: `GroundvolumeD0/0.1 (+measurement script; contact: ${contact || "unset"})`,
  canaryEvery: num("canary-every", 200),
  breakerThreshold: num("breaker-threshold", 5),
};

const est = estimateRequests(opts);
const hosts = new Map<string, number>();
for (const e of engines) hosts.set(ENGINES[e]!.host, (hosts.get(ENGINES[e]!.host) ?? 0) + est.perEngine);
const secs = Math.max(...[...hosts.values()].map((n) => (n * (opts.spacingMs + opts.jitterMs / 2)) / 1000), 0);

console.log(`D0 plan`);
console.log(`  seeds:            ${seeds.length} (from ${seedsFile})`);
console.log(`  engines:          ${engines.join(", ")}`);
console.log(`  plan:             ${plan} (${PLAN_PRESETS[plan].join(", ")})`);
console.log(`  requests:         up to ${est.perEngine} per engine, ${est.total} total (plus robots and canary checks)`);
console.log(`  spacing:          ${opts.spacingMs} ms + up to ${opts.jitterMs} ms jitter, per host`);
console.log(`  estimated time:   about ${(secs / 60).toFixed(0)} minutes (engines on different hosts run in parallel; google and youtube share a host)`);
console.log(`  egress label:     ${label}`);

if (!go) {
  console.log(`\nDRY RUN. Nothing was sent. Add --go (and --contact you@example.com) to run it.`);
  process.exit(0);
}
if (!contact) {
  console.error(`\nRefusing to run without --contact (or D0_CONTACT). Requests must identify who is making them.`);
  process.exit(2);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = join(str("out", "d0-results"), `${stamp}-${label}`);
mkdirSync(outDir, { recursive: true });
const jsonl = join(outDir, "requests.jsonl");
const records: RequestRecord[] = [];
const startedAt = new Date().toISOString();
let done = 0;

const outcomes = await runMeasurement(opts, {
  fetchImpl: fetch,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  rng: Math.random,
  now: () => Date.now(),
  onRecord: (r) => {
    records.push(r);
    appendFileSync(jsonl, JSON.stringify(r) + "\n");
    if (++done % 100 === 0) console.log(`  ${done} requests done`);
  },
  log: (line) => console.log(line),
});

const { stats, overlaps } = buildSummary(records, engines);
const meta = { startedAt, finishedAt: new Date().toISOString(), label, spacingMs: opts.spacingMs, jitterMs: opts.jitterMs, plan, seedCount: seeds.length, userAgent: opts.userAgent };
writeFileSync(join(outDir, "summary.json"), JSON.stringify({ meta, outcomes, stats, overlaps }, null, 2));
writeFileSync(join(outDir, "report.md"), renderReport(meta, outcomes, stats, overlaps));
console.log(`\nDone. Report: ${join(outDir, "report.md")}`);
for (const o of outcomes) console.log(`  ${o.engine}: ${o.status}${o.reason ? ` (${o.reason})` : ""}, ${o.requests} requests`);
