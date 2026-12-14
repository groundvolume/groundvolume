// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Load keyword volumes that were measured or bought elsewhere into Groundvolume's cache, so they never cost again.
 *
 *   npx tsx scripts/import-volumes.ts export.csv --label app-export --dry-run
 *   ADMIN_KEY=... npx tsx scripts/import-volumes.ts export.csv --label app-export --url http://localhost:8787
 *
 * CSV needs a header row with a keyword column and a search-volume column. Optional columns: cpc, competition_index,
 * location_code, language_code, measured_at (give the real measurement date so staleness stays visible).
 * IMPORTANT: imported volumes are served as `measured`. Import only numbers a data provider really measured, and confirm it
 * with --attest-measured. Do not import estimated or model-generated volumes.
 * Uses the operator key, so run it yourself; nothing is sent anywhere except the Groundvolume instance you name.
 */
import { readFileSync } from "node:fs";
import { parseVolumesCsv } from "../src/importCsv";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const opt = (name: string, d: string) => {
  const i = args.indexOf(`--${name}`);
  return i !== -1 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1]! : d;
};
const dry = args.includes("--dry-run");
const label = opt("label", "");
const url = opt("url", "http://localhost:8787").replace(/\/$/, "");
const location = Number(opt("location", "2840"));
const language = opt("language", "en");
const ttlDays = Number(opt("ttl-days", "365"));
const includeNoData = args.includes("--include-no-data");
const attest = args.includes("--attest-measured");

if (!file || !label) {
  console.error("usage: npx tsx scripts/import-volumes.ts <file.csv> --label <name> --attest-measured [--url http://localhost:8787] [--location 2840] [--language en] [--ttl-days 365] [--include-no-data] [--dry-run]");
  process.exit(2);
}

const parsed = parseVolumesCsv(readFileSync(file, "utf8"));
console.log(`columns used: ${JSON.stringify(parsed.columns)}`);
console.log(`rows ready: ${parsed.rows.length}, rejected: ${parsed.rejected.length}`);
for (const r of parsed.rejected.slice(0, 10)) console.log(`  line ${r.line}: ${r.reason}`);
if (parsed.rejected.length > 10) console.log(`  ... and ${parsed.rejected.length - 10} more`);
if (parsed.rows.length === 0) process.exit(1);
if (dry) {
  console.log("DRY RUN: nothing was sent.");
  process.exit(0);
}

if (!attest) {
  console.error("Refusing to import without --attest-measured. Imported volumes are served as `measured`, so only import numbers a data provider really measured. Never import estimated, guessed or model-generated volumes (filter them out of the export first).");
  process.exit(2);
}

const adminKey = process.env.ADMIN_KEY;
if (!adminKey) {
  console.error("Set ADMIN_KEY in the environment (the operator key of the instance at --url).");
  process.exit(2);
}

let sent = 0;
const total = { received: 0, imported: 0, skippedInvalid: 0, skippedNoData: 0, keptNewer: 0 };
const BATCH = 5000;
for (let i = 0; i < parsed.rows.length; i += BATCH) {
  const res = await fetch(`${url}/admin/keywords/import`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ label, attest_measured: true, location_code: location, language_code: language, ttl_days: ttlDays, include_no_data: includeNoData, rows: parsed.rows.slice(i, i + BATCH) }),
  });
  if (!res.ok) {
    console.error(`import failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
    process.exit(1);
  }
  const r = (await res.json()) as typeof total;
  for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += r[k];
  sent += Math.min(BATCH, parsed.rows.length - i);
  console.log(`  sent ${sent}/${parsed.rows.length}`);
}
console.log(`done: ${JSON.stringify(total)}`);
