// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Normalise a secret read from an environment variable.
 *
 * Env values arrive damaged in three ways: surrounding whitespace, surrounding
 * quotes, and a trailing escaped newline (the two characters backslash + "n", or
 * a real line break) left behind by `echo "value\n" | vercel env add` and by
 * dotenv expanding escapes. Any of these makes HTTP Basic auth send
 * `login\n:password\n` and the API answers 401, which callers then misreport
 * as "no data".
 */
const BACKSLASH = String.fromCharCode(92);
// Matches one or more trailing escape sequences: backslash followed by n, r or t.
const TRAILING_ESCAPES = new RegExp(`(?:${BACKSLASH}${BACKSLASH}[nrt])+$`);

export function normaliseSecret(raw: string | undefined | null): string {
  if (raw == null) return "";
  let v = raw.trim();
  for (let i = 0; i < 5; i++) {
    const before = v;
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
      v = v.slice(1, -1);
    }
    v = v.replace(TRAILING_ESCAPES, "").trim();
    if (v === before) break;
  }
  return v;
}

/** True when normalising changed the value, which means the stored secret is damaged. */
export function isDamagedSecret(raw: string | undefined | null): boolean {
  return raw != null && raw !== "" && normaliseSecret(raw) !== raw;
}
