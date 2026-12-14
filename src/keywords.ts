// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
/** Zero-width and bidirectional control characters: invisible, but a provider rejects the whole batch over one. */
const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;

/** Lowercase, trim, collapse whitespace, drop invisible characters. Every cache key, ledger unit and site-query row uses this form. */
export function normaliseKeyword(k: string): string {
  return k.normalize("NFKC").replace(INVISIBLE, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Provider limits: 80 characters, 10 words. Invalid keywords are never sent and never billed. */
export function isValidKeyword(k: string): boolean {
  return k.length > 0 && k.length <= 80 && k.split(" ").length <= 10;
}

/** Letters, digits, spaces and a few plain marks. Anything else (symbols, control characters) makes the provider reject the whole batch. */
const ALLOWED = /^[\p{L}\p{M}\p{N} '.,?-]+$/u;
/** Safe to send to the paid provider: valid length AND only plain characters. Anything else is skipped, never billed. */
export function isSendableKeyword(k: string): boolean {
  return isValidKeyword(k) && ALLOWED.test(k);
}
