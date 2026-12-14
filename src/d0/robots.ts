// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Minimal robots.txt evaluation for ONE user-agent group (`*`), enough to decide whether
 * a path may be fetched. Longest matching rule wins; Allow wins ties, per the usual convention.
 * Supports `*` wildcards and a trailing `$`.
 */
export interface RobotsRules {
  allow: string[];
  disallow: string[];
}

export function parseRobots(text: string, userAgent = "*"): RobotsRules {
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let cur: { agents: string[]; allow: string[]; disallow: string[] } | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === "user-agent") {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], allow: [], disallow: [] };
        groups.push(cur);
      }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if (key === "allow" && cur) {
      if (value) cur.allow.push(value);
      lastWasAgent = false;
    } else if (key === "disallow" && cur) {
      if (value) cur.disallow.push(value); // empty Disallow means allow everything
      lastWasAgent = false;
    } else {
      lastWasAgent = false;
    }
  }
  const ua = userAgent.toLowerCase();
  const specific = groups.filter((g) => g.agents.some((a) => a !== "*" && ua.includes(a)));
  const chosen = specific.length > 0 ? specific : groups.filter((g) => g.agents.includes("*"));
  return { allow: chosen.flatMap((g) => g.allow), disallow: chosen.flatMap((g) => g.disallow) };
}

function ruleMatches(rule: string, path: string): boolean {
  const anchored = rule.endsWith("$");
  const body = anchored ? rule.slice(0, -1) : rule;
  const pattern = "^" + body.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + (anchored ? "$" : "");
  return new RegExp(pattern).test(path);
}

export function isAllowed(rules: RobotsRules, pathAndQuery: string): boolean {
  let bestAllow = -1;
  let bestDisallow = -1;
  for (const r of rules.allow) if (ruleMatches(r, pathAndQuery)) bestAllow = Math.max(bestAllow, r.length);
  for (const r of rules.disallow) if (ruleMatches(r, pathAndQuery)) bestDisallow = Math.max(bestDisallow, r.length);
  if (bestDisallow === -1) return true;
  return bestAllow >= bestDisallow;
}
