// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Parsers for autocomplete endpoints. Blocking often arrives as HTTP 200 with HTML or an
 * empty list (2026-09-30 live tests), so every parser validates shape and reports WHY a
 * response was unusable instead of returning an empty array.
 */
export interface ParsedSuggestion {
  text: string;
  rank: number;
  relevance?: number;
  type?: string;
}

export type ParseResult =
  | { ok: true; suggestions: ParsedSuggestion[] }
  | { ok: false; reason: "html" | "not_json" | "shape" };

const TAGS = /<\/?[a-z][^>]*>/gi;
const stripTags = (s: string) => s.replace(TAGS, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim();

/** Remove the XSSI guard Google prepends when asked (`xssi=t`): a line starting `)]}'`. */
function stripXssi(text: string): string {
  return text.replace(/^\)\]\}'\s*/, "");
}

function looksLikeHtml(text: string): boolean {
  const head = text.trimStart().slice(0, 200).toLowerCase();
  return head.startsWith("<!doctype") || head.startsWith("<html") || head.startsWith("<head") || head.startsWith("<body");
}

function tryJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** `["query", ["s1","s2"], [], {"google:suggestrelevance":[...], "google:suggestsubtypes":[[..],..]}]` */
export function parseGoogleSuggest(raw: string): ParseResult {
  if (looksLikeHtml(raw)) return { ok: false, reason: "html" };
  const json = tryJson(stripXssi(raw.trim()));
  if (json === undefined) return { ok: false, reason: "not_json" };
  if (!Array.isArray(json) || !Array.isArray(json[1])) return { ok: false, reason: "shape" };
  // Live response (2026-09-30, client=chrome) is [query, suggestions, ["",...], [], {metadata}]: the metadata
  // object is at index 4. Older shapes put it at index 3, so take the first plain object after the suggestions.
  const meta = (json.slice(2).find((x) => x && typeof x === "object" && !Array.isArray(x)) ?? {}) as Record<string, unknown>;
  const relevance = Array.isArray(meta["google:suggestrelevance"]) ? (meta["google:suggestrelevance"] as unknown[]) : [];
  const types = Array.isArray(meta["google:suggesttype"]) ? (meta["google:suggesttype"] as unknown[]) : [];
  const suggestions: ParsedSuggestion[] = [];
  (json[1] as unknown[]).forEach((s, i) => {
    if (typeof s !== "string") return;
    const text = stripTags(s);
    if (!text) return;
    const rel = relevance[i];
    const ty = types[i];
    suggestions.push({
      text,
      rank: suggestions.length + 1,
      ...(typeof rel === "number" ? { relevance: rel } : {}),
      ...(typeof ty === "string" ? { type: ty } : {}),
    });
  });
  return { ok: true, suggestions };
}

/** Bing osjson: `["query", ["s1","s2", ...]]` (plain JSON). */
export function parseBingSuggest(raw: string): ParseResult {
  if (looksLikeHtml(raw)) return { ok: false, reason: "html" };
  const json = tryJson(raw.trim());
  if (json === undefined) return { ok: false, reason: "not_json" };
  if (!Array.isArray(json) || !Array.isArray(json[1])) return { ok: false, reason: "shape" };
  const suggestions: ParsedSuggestion[] = [];
  for (const s of json[1] as unknown[]) {
    if (typeof s !== "string") continue;
    const text = stripTags(s);
    if (text) suggestions.push({ text, rank: suggestions.length + 1 });
  }
  return { ok: true, suggestions };
}

/**
 * YouTube (`client=youtube&ds=yt`) answers JSONP, e.g. `window.google.ac.h(["q",[["s <b>x</b>",0,[512]],...],{...}])`,
 * with <b> tags inside suggestions.
 */
export function parseYoutubeSuggest(raw: string): ParseResult {
  if (looksLikeHtml(raw)) return { ok: false, reason: "html" };
  let body = raw.trim();
  const open = body.indexOf("(");
  const close = body.lastIndexOf(")");
  if (open !== -1 && close > open && !body.startsWith("[")) body = body.slice(open + 1, close);
  const json = tryJson(stripXssi(body));
  if (json === undefined) return { ok: false, reason: "not_json" };
  if (!Array.isArray(json) || !Array.isArray(json[1])) return { ok: false, reason: "shape" };
  const suggestions: ParsedSuggestion[] = [];
  for (const item of json[1] as unknown[]) {
    const s = Array.isArray(item) ? item[0] : item;
    if (typeof s !== "string") continue;
    const text = stripTags(s);
    if (text) suggestions.push({ text, rank: suggestions.length + 1 });
  }
  return { ok: true, suggestions };
}
