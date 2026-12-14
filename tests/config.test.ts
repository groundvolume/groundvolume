// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

/** .env.example as a new user has it after filling in only what the quick start asks for. */
function exampleEnv(filled: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of readFileSync(new URL("../.env.example", import.meta.url), "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) env[m[1]!] = m[2]!;
  }
  return { ...env, ...filled };
}

describe("a first run from .env.example", () => {
  it("starts with only the quick start's values filled in; blank settings count as not set", () => {
    const cfg = loadConfig(exampleEnv({ ADMIN_KEY: "a".repeat(32), ENCRYPTION_KEY: "b".repeat(64) }));
    expect(cfg.publicUrl).toBeNull();
    expect(cfg.databaseUrl).toBeNull();
    expect(cfg.dataforseoEnabled).toBe(false);
    expect(cfg.allowSignup).toBe(false);
    expect(cfg.port).toBe(8787);
  });

  it("falls back to defaults for blank numbers, and still says plainly that ADMIN_KEY is missing", () => {
    const cfg = loadConfig(exampleEnv({ ADMIN_KEY: "a".repeat(32), PORT: "", SYNC_INTERVAL_HOURS: "  ", CACHE_TTL_DAYS: "" }));
    expect([cfg.port, cfg.syncIntervalHours, cfg.cacheTtlDays]).toEqual([8787, 6, 30]);
    expect(() => loadConfig(exampleEnv({}))).toThrow(/ADMIN_KEY is required/);
  });

  it("still rejects a value that is filled in wrongly", () => {
    expect(() => loadConfig(exampleEnv({ ADMIN_KEY: "a".repeat(32), PUBLIC_URL: "not a url" }))).toThrow(/PUBLIC_URL/);
  });
});
