// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { isDamagedSecret, normaliseSecret } from "../src/secrets";

// Build the damaging characters explicitly so the tests cannot be silently
// weakened by an editor or shell collapsing escape sequences.
const BS = String.fromCharCode(92); // backslash
const LITERAL_N = `${BS}n`; // two characters: backslash, n
const LITERAL_RN = `${BS}r${BS}n`;
const REAL_NEWLINE = String.fromCharCode(10);

describe("normaliseSecret", () => {
  it("sanity: the fixtures really are what they claim", () => {
    expect(LITERAL_N).toHaveLength(2);
    expect(LITERAL_N.charCodeAt(0)).toBe(92);
    expect(REAL_NEWLINE).toHaveLength(1);
    expect(REAL_NEWLINE.charCodeAt(0)).toBe(10);
  });
  it("leaves a clean value alone", () => {
    expect(normaliseSecret("abc123")).toBe("abc123");
  });
  it("trims whitespace and real newlines", () => {
    expect(normaliseSecret(`  abc123${REAL_NEWLINE}`)).toBe("abc123");
  });
  it("strips a trailing literal backslash-n (the Vercel/dotenv bug)", () => {
    expect(normaliseSecret(`abc123${LITERAL_N}`)).toBe("abc123");
    expect(normaliseSecret(`abc123${LITERAL_RN}`)).toBe("abc123");
  });
  it("strips surrounding quotes, then trailing escapes inside them", () => {
    expect(normaliseSecret(`"abc123${LITERAL_N}"`)).toBe("abc123");
    expect(normaliseSecret("'abc123'")).toBe("abc123");
  });
  it("handles a real newline inside quotes", () => {
    expect(normaliseSecret(`"abc123${REAL_NEWLINE}"`)).toBe("abc123");
  });
  it("does not damage a value that legitimately contains backslash-n mid-string", () => {
    const mid = `ab${LITERAL_N}cd`;
    expect(normaliseSecret(mid)).toBe(mid);
  });
  it("returns empty string for null/undefined", () => {
    expect(normaliseSecret(undefined)).toBe("");
    expect(normaliseSecret(null)).toBe("");
  });
});

describe("isDamagedSecret", () => {
  it("flags secrets that needed cleaning", () => {
    expect(isDamagedSecret(`abc${LITERAL_N}`)).toBe(true);
    expect(isDamagedSecret('"abc"')).toBe(true);
    expect(isDamagedSecret("abc")).toBe(false);
    expect(isDamagedSecret(undefined)).toBe(false);
  });
});
