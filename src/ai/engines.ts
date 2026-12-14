// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * AI answer engines with live web search, behind one interface. Each is called through its official API with the operator's own key.
 * What is stored is what the engine returned: the answer text and the sources it cited. Nothing here claims to be real user prompt
 * volume, which no outside party can observe.
 */
export interface Citation {
  url: string;
  title: string | null;
}

export interface EngineAnswer {
  answer: string;
  citations: Citation[];
  /** How many web searches the engine ran for this prompt, when it says. */
  searches: number | null;
  /** Cost reported by the engine, or an estimate when it does not report one. */
  costUsd: number;
}

export interface AiEngine {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  /** Rough cost of one prompt, used to show a price before anything runs. */
  readonly estimateCostUsd: number;
  ask(prompt: string): Promise<EngineAnswer>;
}

/** Wrong or revoked key, or no access: retrying will not help, so a run stops using this engine. */
export class AiEngineAuthError extends Error {
  constructor(public engine: string, message: string) {
    super(message);
    this.name = "AiEngineAuthError";
  }
}

export class AiEngineError extends Error {
  constructor(public engine: string, message: string, public status?: number) {
    super(message);
    this.name = "AiEngineError";
  }
}

interface EngineConfig {
  apiKey: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const dedupe = (cs: Citation[]): Citation[] => {
  const seen = new Set<string>();
  return cs.filter((c) => {
    if (!/^https?:\/\//i.test(c.url) || seen.has(c.url)) return false;
    seen.add(c.url);
    return true;
  });
};

async function post(engine: string, url: string, key: string, body: unknown, f: typeof fetch, timeoutMs: number): Promise<any> {
  let res: Response;
  try {
    res = await f(url, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new AiEngineError(engine, `could not reach ${engine}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) throw new AiEngineAuthError(engine, `${engine} rejected the API key (HTTP ${res.status})`);
  if (!res.ok) throw new AiEngineError(engine, `${engine} answered HTTP ${res.status}: ${text.slice(0, 160)}`, res.status);
  try {
    return JSON.parse(text);
  } catch {
    throw new AiEngineError(engine, `${engine} did not return JSON`);
  }
}

/** Perplexity Sonar: a search-grounded model that returns its sources with every answer. */
export function perplexityEngine(cfg: EngineConfig): AiEngine {
  const model = cfg.model ?? "sonar";
  const f = cfg.fetchImpl ?? fetch;
  return {
    id: "perplexity",
    label: "Perplexity",
    model,
    estimateCostUsd: 0.008,
    async ask(prompt) {
      const j = await post("perplexity", "https://api.perplexity.ai/chat/completions", cfg.apiKey, { model, messages: [{ role: "user", content: prompt }] }, f, cfg.timeoutMs ?? 60_000);
      const answer = j?.choices?.[0]?.message?.content;
      if (typeof answer !== "string") throw new AiEngineError("perplexity", "the response had no answer text");
      const fromResults: Citation[] = Array.isArray(j.search_results) ? j.search_results.filter((r: any) => typeof r?.url === "string").map((r: any) => ({ url: r.url, title: typeof r.title === "string" ? r.title : null })) : [];
      const fromList: Citation[] = Array.isArray(j.citations) ? j.citations.filter((u: unknown) => typeof u === "string").map((u: string) => ({ url: u, title: null })) : [];
      const cost = typeof j?.usage?.cost?.total_cost === "number" ? j.usage.cost.total_cost : 0.008;
      return { answer, citations: dedupe(fromResults.length > 0 ? fromResults : fromList), searches: null, costUsd: cost };
    },
  };
}

/** OpenAI Responses API with the web search tool: answers carry url_citation annotations. */
export function openAiEngine(cfg: EngineConfig): AiEngine {
  const model = cfg.model ?? "gpt-4.1-mini";
  const f = cfg.fetchImpl ?? fetch;
  return {
    id: "openai",
    label: "OpenAI (ChatGPT search)",
    model,
    estimateCostUsd: 0.015,
    async ask(prompt) {
      const j = await post("openai", "https://api.openai.com/v1/responses", cfg.apiKey, { model, tools: [{ type: "web_search" }], input: prompt }, f, cfg.timeoutMs ?? 90_000);
      const output: any[] = Array.isArray(j?.output) ? j.output : [];
      let answer = "";
      const cites: Citation[] = [];
      let searches = 0;
      for (const item of output) {
        if (item?.type === "web_search_call") searches++;
        if (item?.type === "message" && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (typeof part?.text === "string") answer += (answer ? "\n" : "") + part.text;
            for (const a of Array.isArray(part?.annotations) ? part.annotations : []) {
              if (a?.type === "url_citation" && typeof a.url === "string") cites.push({ url: a.url, title: typeof a.title === "string" ? a.title : null });
            }
          }
        }
      }
      if (!answer) throw new AiEngineError("openai", "the response had no answer text");
      return { answer, citations: dedupe(cites), searches, costUsd: Math.round((0.002 + 0.01 * Math.max(searches, 1)) * 10_000) / 10_000 };
    },
  };
}
