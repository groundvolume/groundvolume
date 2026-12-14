// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { parseVolumesCsv, splitCsvLine } from "../src/importCsv";

describe("splitCsvLine", () => {
  it("handles quoted fields, commas inside quotes and escaped quotes", () => {
    expect(splitCsvLine('crm tools,5400,"a, b","say ""hi"""')).toEqual(["crm tools", "5400", "a, b", 'say "hi"']);
  });
  it("trims whitespace and keeps empty fields", () => {
    expect(splitCsvLine(" a , ,c")).toEqual(["a", "", "c"]);
  });
});

describe("parseVolumesCsv", () => {
  it("maps common column aliases case-insensitively and parses optional columns", () => {
    const csv = "Keyword,Search Volume,CPC,Competition,Location,Language,Date\ncrm tools,\"5,400\",12.3,61,2826,en-GB,2026-09-01\n";
    const r = parseVolumesCsv(csv);
    expect(r.columns).toMatchObject({ keyword: "keyword", search_volume: "search_volume", cpc: "cpc" });
    expect(r.rows).toEqual([{ keyword: "crm tools", search_volume: 5400, cpc: 12.3, competition_index: 61, location_code: 2826, language_code: "en-GB", measured_at: "2026-09-01T00:00:00.000Z" }]);
  });

  it("treats a blank volume as no data and rejects invalid ones with line numbers", () => {
    const r = parseVolumesCsv("keyword,volume\nblank volume,\nbad,abc\nnegative,-5\nfractional,1.5\n,10\nfine,10\n");
    expect(r.rows.map((x) => [x.keyword, x.search_volume])).toEqual([["blank volume", null], ["fine", 10]]);
    expect(r.rejected.map((x) => x.line)).toEqual([3, 4, 5, 6]);
    expect(r.rejected[0]!.reason).toContain("abc");
    expect(r.rejected[3]!.reason).toContain("empty keyword");
  });

  it("requires a keyword column and a volume column", () => {
    const r = parseVolumesCsv("foo,bar\n1,2\n");
    expect(r.rows).toEqual([]);
    expect(r.rejected[0]!.reason).toContain("header");
  });

  it("copes with a byte-order mark, CRLF line endings and blank lines", () => {
    const r = parseVolumesCsv("﻿keyword,volume\r\n\r\nalpha,1\r\nbeta,2\r\n");
    expect(r.rows.map((x) => x.keyword)).toEqual(["alpha", "beta"]);
  });

  it("ignores out-of-range optional fields instead of rejecting the row", () => {
    const r = parseVolumesCsv("keyword,volume,competition,language,date\nx y,10,500,not a lang!,never\n");
    expect(r.rows).toEqual([{ keyword: "x y", search_volume: 10 }]);
  });

  it("returns nothing for an empty file", () => {
    expect(parseVolumesCsv("").rows).toEqual([]);
  });
});
