// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only

/** Splits one CSV line, honouring double-quoted fields (with "" as an escaped quote). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else inQuotes = false;
      } else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

const ALIASES: Record<string, string[]> = {
  keyword: ["keyword", "keywords", "query", "term", "phrase"],
  search_volume: ["search_volume", "searchvolume", "volume", "monthly_searches", "avg_monthly_searches"],
  cpc: ["cpc", "avg_cpc"],
  competition_index: ["competition_index", "competition", "difficulty_index"],
  keyword_difficulty: ["keyword_difficulty", "kd", "difficulty"],
  location_code: ["location_code", "location"],
  language_code: ["language_code", "language"],
  measured_at: ["measured_at", "date", "fetched_at", "updated_at", "created_at"],
};

export interface CsvImportRow {
  keyword: string;
  search_volume: number | null;
  cpc?: number | null;
  competition_index?: number | null;
  keyword_difficulty?: number | null;
  location_code?: number;
  language_code?: string;
  measured_at?: string;
}

export interface CsvParseResult {
  rows: CsvImportRow[];
  /** Lines that could not be turned into a row, with the reason. */
  rejected: { line: number; reason: string }[];
  /** Which source column was used for each field. */
  columns: Record<string, string>;
}

const num = (v: string | undefined): number | null | undefined => {
  if (v === undefined || v === "") return undefined;
  const n = Number(v.replace(/,/g, ""));
  return Number.isFinite(n) ? n : undefined;
};

/**
 * Parses a CSV export (header row required) into import rows. Column names are matched case-insensitively against
 * common aliases, so an export from another tool usually works unchanged. A volume that is blank means "no data".
 */
export function parseVolumesCsv(text: string): CsvParseResult {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  const result: CsvParseResult = { rows: [], rejected: [], columns: {} };
  if (lines.length === 0) return result;
  const header = splitCsvLine(lines[0]!).map((h) => h.toLowerCase().replace(/[\s-]+/g, "_"));
  const idx: Record<string, number> = {};
  for (const [field, names] of Object.entries(ALIASES)) {
    const i = header.findIndex((h) => names.includes(h));
    if (i !== -1) {
      idx[field] = i;
      result.columns[field] = header[i]!;
    }
  }
  if (idx.keyword === undefined || idx.search_volume === undefined) {
    result.rejected.push({ line: 1, reason: "header must contain a keyword column and a search volume column" });
    return result;
  }
  for (let n = 1; n < lines.length; n++) {
    const cells = splitCsvLine(lines[n]!);
    const keyword = cells[idx.keyword!] ?? "";
    if (!keyword) {
      result.rejected.push({ line: n + 1, reason: "empty keyword" });
      continue;
    }
    const rawVolume = cells[idx.search_volume!];
    const volume = rawVolume === undefined || rawVolume === "" ? null : num(rawVolume);
    if (volume === undefined || (volume !== null && (!Number.isInteger(volume) || volume < 0))) {
      result.rejected.push({ line: n + 1, reason: `invalid search volume "${rawVolume}"` });
      continue;
    }
    const row: CsvImportRow = { keyword, search_volume: volume };
    const cpc = idx.cpc !== undefined ? num(cells[idx.cpc]) : undefined;
    if (cpc !== undefined && cpc !== null && cpc >= 0) row.cpc = cpc;
    const comp = idx.competition_index !== undefined ? num(cells[idx.competition_index]) : undefined;
    if (comp !== undefined && comp !== null && comp >= 0 && comp <= 100) row.competition_index = comp;
    const kd = idx.keyword_difficulty !== undefined ? num(cells[idx.keyword_difficulty]) : undefined;
    if (kd !== undefined && kd !== null && Number.isInteger(kd) && kd >= 0 && kd <= 100) row.keyword_difficulty = kd;
    const loc = idx.location_code !== undefined ? num(cells[idx.location_code]) : undefined;
    if (loc !== undefined && loc !== null && Number.isInteger(loc) && loc > 0) row.location_code = loc;
    const lang = idx.language_code !== undefined ? cells[idx.language_code] : undefined;
    if (lang && /^[a-z]{2,10}(-[a-z0-9]+)?$/i.test(lang)) row.language_code = lang;
    const when = idx.measured_at !== undefined ? cells[idx.measured_at] : undefined;
    if (when && !Number.isNaN(Date.parse(when))) row.measured_at = new Date(when).toISOString();
    result.rows.push(row);
  }
  return result;
}
