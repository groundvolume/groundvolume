// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
/** How a value may be stored and served. Unknown terms default to no-cache. */
export type LicenceClass = "commercial-ok" | "internal-only" | "non-commercial" | "no-cache" | "no-resale" | "no_store_analyse";

/** measured: direct observation. modelled: derived by a calibrated model. estimated: heuristic, never gates decisions alone. */
export type Label = "measured" | "modelled" | "estimated";

export interface KeywordVolume {
  keyword: string;
  /** null means the provider was asked and has no data. That is an answer, not a failure. */
  searchVolume: number | null;
  cpc: number | null;
  competitionIndex: number | null;
  monthly: { year: number; month: number; searchVolume: number | null }[];
}

export interface KeywordVolumeRequest {
  keywords: string[];
  locationCode: number;
  languageCode: string;
}

export interface KeywordVolumeResult {
  items: KeywordVolume[];
  costUsd: number;
}

/** Raised when credentials are rejected. Never swallowed into "no data". */
export class ProviderAuthError extends Error {
  constructor(public provider: string, message: string) {
    super(message);
    this.name = "ProviderAuthError";
  }
}

export class ProviderError extends Error {
  constructor(public provider: string, message: string, public status?: number) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface KeywordVolumeProvider {
  readonly name: string;
  readonly source: string;
  readonly label: Label;
  readonly licenceClass: LicenceClass;
  readonly maxKeywordsPerRequest: number;
  /** Cost of one request, regardless of how many keywords it carries. */
  estimateCostUsd(keywordCount: number): number;
  fetchKeywordVolume(req: KeywordVolumeRequest): Promise<KeywordVolumeResult>;
}
