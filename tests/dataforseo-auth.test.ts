// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { DataForSeoProvider } from "../src/providers/dataforseo";

const BS = String.fromCharCode(92);
const LITERAL_N = `${BS}n`;

it("builds Basic auth from CLEANED credentials (literal backslash-n and quotes stripped)", async () => {
  let seen = "";
  const impl = (async (_url: string, init: RequestInit) => {
    seen = (init.headers as Record<string, string>).Authorization!;
    return new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, result: [] }] }));
  }) as unknown as typeof fetch;

  const p = new DataForSeoProvider({ login: `"me@x.com${LITERAL_N}"`, password: `secret${LITERAL_N}`, fetchImpl: impl });
  await p.fetchKeywordVolume({ keywords: ["crm"], locationCode: 2840, languageCode: "en" });

  const decoded = Buffer.from(seen.replace("Basic ", ""), "base64").toString();
  expect(decoded).toBe("me@x.com:secret");
});
