// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import type { ConnectionService } from "./connections";
import type { Db } from "./db";
import type { DiscoveryStore } from "./discovery/store";
import type { AiObservatory } from "./ai/observatory";
import type { ProfileService } from "./profile/service";
import type { PropertyService } from "./properties";
import { ProviderAuthError, ProviderError } from "./providers/types";
import { BudgetExceededError, type KeywordService, UnknownCallerError } from "./service";

/**
 * The single definition of what an AI assistant can do with Groundvolume. The MCP server, the OpenAPI document, the
 * OpenAI-style function list and POST /v1/tools/:name are all generated from this list, so they cannot drift apart.
 * Descriptions come in English and Chinese for models and clients that work better in Chinese.
 */
export interface ToolDeps {
  service: KeywordService;
  properties: PropertyService;
  discovery?: { store: DiscoveryStore };
  connections?: ConnectionService;
  db?: Db;
  projects?: ProfileService;
  ai?: AiObservatory;
}

export type Lang = "en" | "zh";

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  title: Record<Lang, string>;
  description: Record<Lang, string>;
  input: S;
  /** True when the tool only reads. Clients can use this to skip confirmation prompts. */
  readOnly: boolean;
  run(deps: ToolDeps, caller: string, args: z.infer<S>): Promise<unknown>;
}

const defineTool = <S extends z.ZodType>(t: Tool<S>) => t;

const LABELS_EN = "Every number carries a label: measured (a provider measured it), modelled, or estimated. Never present estimated values as measured.";
const LABELS_ZH = "每个数值都带有标签：measured（数据商实测）、modelled（模型推算）或 estimated（估算）。不要把 estimated 当作 measured 呈现。";

export const TOOLS: Tool[] = [
  defineTool({
    name: "keyword_metrics",
    title: { en: "Keyword metrics", zh: "关键词指标" },
    description: {
      en: `Get search volume, CPC and competition for up to 200 keywords, from the shared cache and the user's own site data. Keywords not yet known come back as not_looked_up unless the server has paid lookups switched on. ${LABELS_EN}`,
      zh: `查询最多 200 个关键词的搜索量、CPC 和竞争度，数据来自共享缓存和用户自己网站的数据。若服务器未开启付费查询，未收录的关键词会返回 not_looked_up。${LABELS_ZH}`,
    },
    readOnly: true,
    input: z.object({
      keywords: z.array(z.string().min(1).max(200)).min(1).max(200).describe("Keywords to look up"),
      location_code: z.number().int().positive().default(2840).describe("Google Ads location code; 2840 is the United States"),
      language_code: z.string().min(2).max(10).default("en").describe("Language code such as en, zh, de"),
      mode: z.enum(["auto", "skip_if_site_demand", "free_only"]).default("free_only").describe("free_only never spends money (default); auto may buy missing volumes if the server allows it"),
    }),
    run: (d, caller, a) => d.service.keywordMetrics(caller, a.keywords, { locationCode: a.location_code, languageCode: a.language_code, mode: a.mode, minSiteImpressions: 1 }),
  }),
  defineTool({
    name: "list_sites",
    title: { en: "List connected sites", zh: "列出已连接的网站" },
    description: {
      en: "List the user's own sites that Groundvolume reads search data for, with the last sync status of each. Impressions from these sites are demand evidence for the site, not search volume.",
      zh: "列出 Groundvolume 读取搜索数据的用户自有网站及其最近同步状态。这些网站的展示次数只是该网站的需求证据，不是搜索量。",
    },
    readOnly: true,
    input: z.object({}),
    run: (d, caller) => d.properties.list(caller),
  }),
  defineTool({
    name: "list_connections",
    title: { en: "List connections", zh: "列出连接" },
    description: {
      en: "List everything the user has connected (WordPress sites, Search Console, apps, assistants) with status and what each is allowed to read. Credentials are never shown.",
      zh: "列出用户已连接的所有来源（WordPress 网站、Search Console、应用、AI 助手）及其状态和读取范围。不会显示任何凭据。",
    },
    readOnly: true,
    input: z.object({}),
    run: async (d, caller) => ({ connections: d.connections ? await d.connections.list(caller) : [] }),
  }),
  defineTool({
    name: "site_content",
    title: { en: "Connected site content and SEO fields", zh: "已连接网站的内容和 SEO 字段" },
    description: {
      en: "List pages and posts read from the user's connected WordPress sites, with the SEO plugin's focus keyword, SEO title, meta description and score. Use missing_focus_keyword to find pages with no target keyword.",
      zh: "列出从用户已连接的 WordPress 网站读取的页面和文章，包括 SEO 插件中的焦点关键词、SEO 标题、元描述和评分。使用 missing_focus_keyword 可找出没有目标关键词的页面。",
    },
    readOnly: true,
    input: z.object({
      missing_focus_keyword: z.boolean().default(false),
      search: z.string().max(100).optional().describe("Only pages whose title, URL or focus keyword contains this text"),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    run: async (d, caller, a) => {
      if (!d.db) return { pages: [] };
      const where = ["caller = $1"];
      const params: unknown[] = [caller];
      if (a.missing_focus_keyword) where.push("(focus_keyword IS NULL OR focus_keyword = '')");
      if (a.search) {
        params.push(`%${a.search.replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
        where.push(`(title ILIKE $${params.length} OR url ILIKE $${params.length} OR focus_keyword ILIKE $${params.length})`);
      }
      params.push(a.limit);
      const rows = await d.db.query(
        `SELECT url, title, post_type AS type, status, modified_at AS modified, word_count, seo_plugin, focus_keyword, seo_title, seo_description, seo_score
         FROM site_pages WHERE ${where.join(" AND ")} ORDER BY modified_at DESC NULLS LAST LIMIT $${params.length}`,
        params,
      );
      return { pages: rows };
    },
  }),
  defineTool({
    name: "quick_wins",
    title: { en: "Quick wins from your own search data", zh: "基于自有搜索数据的快速提升机会" },
    description: {
      en: "Queries where the user's own site already ranks on page one or two (positions 4 to 20) with real impressions, each with the page that ranks, its impressions, clicks and average position, and a rough count of extra clicks if it reached the top three (assumes about a 10% click rate, a guide not a forecast). Comes from the user's connected Search Console and Bing data, so it describes this site only. Impressions are demand evidence for the site, not search volume. Improving the ranking page is usually the cheapest traffic to win.",
      zh: "用户自己的网站已在第一页或第二页（第 4 至 20 位）排名且有实际展示的查询，附带排名页面、展示次数、点击次数和平均排名，以及若进入前三位可能增加的点击数（按约 10% 点击率粗略估算，仅供参考，不是预测）。数据来自用户已连接的 Search Console 和 Bing，仅反映该网站。展示次数只是该网站的需求证据，不是搜索量。优化排名页面通常是最便宜的流量增长方式。",
    },
    readOnly: true,
    input: z.object({
      site_url: z.string().max(300).optional().describe("Which connected property, exactly as list_sites shows it; defaults to all of them"),
      min_impressions: z.number().int().min(1).max(100000).default(10),
      limit: z.number().int().min(1).max(200).default(30),
    }),
    run: async (d, caller, a) => {
      const props = (await d.properties.list(caller)).filter((p) => !a.site_url || p.siteUrl === a.site_url);
      const sites = [];
      for (const p of props) {
        const wins = (await d.properties.quickWins(caller, p.id, a.limit, a.min_impressions)) ?? [];
        sites.push({ siteUrl: p.siteUrl, sources: [p.useGsc ? "gsc" : null, p.useBing ? "bing_own" : null].filter(Boolean), quickWins: wins });
      }
      return { label: "measured", note: "Impressions and positions are measured by the search engines for this site. They are not search volume.", sites };
    },
  }),
  defineTool({
    name: "project_profile",
    title: { en: "Project profiles", zh: "项目档案" },
    description: {
      en: "List what Groundvolume has learned about each connected project: its name, summary, main topics and named competitors, and whether the owner has confirmed it. A draft profile is a guess to be treated with care; a confirmed one is what the owner says the project is.",
      zh: "列出 Groundvolume 对每个已连接项目的了解：名称、简介、主要主题和已识别的竞争对手，以及所有者是否已确认。草稿档案只是推测，请谨慎对待；已确认的档案才是所有者认可的项目描述。",
    },
    readOnly: true,
    input: z.object({}),
    run: async (d, caller) => ({ profiles: d.projects ? await d.projects.list(caller) : [] }),
  }),
  defineTool({
    name: "project_opportunities",
    title: { en: "Content and keyword opportunities for a project", zh: "项目的内容与关键词机会" },
    description: {
      en: "Rank discovered keywords and questions by how much they matter to a specific project (not by raw frequency): relevance to its topics and competitors, search intent (comparison, buyer, how-to, definition) and whether the project's own pages already cover them (uncovered, thin, covered). Phrases come from autocomplete discovery, so they show what people type. Where a measured volume is already cached (imported or bought earlier) it is included with its source and date, with keyword difficulty when known; otherwise volume is null. Phrases are labelled estimated, volumes measured.",
      zh: "按对特定项目的重要性（而非原始出现频率）对已发现的关键词和问题排序：与其主题和竞争对手的相关度、搜索意图（比较、购买、方法、定义），以及项目自身页面是否已覆盖（未覆盖、较少、已覆盖）。短语来自自动补全发现，反映人们输入了什么。若缓存中已有实测搜索量（来自导入或此前购买），会连同来源、日期和已知的关键词难度一并返回，否则搜索量为 null。短语标签为 estimated，搜索量为 measured。",
    },
    readOnly: true,
    input: z.object({
      connection_id: z.number().int().positive().optional().describe("Which connected project; defaults to the first one with a profile"),
      intent: z.enum(["comparison", "buyer", "resource", "how-to", "definition", "career", "other"]).optional(),
      min_relevance: z.number().min(0).max(1).default(0.3),
      limit: z.number().int().min(1).max(100).default(30),
    }),
    run: async (d, caller, a) => {
      if (!d.projects) return { label: "estimated", items: [] };
      const id = a.connection_id ?? (await d.projects.list(caller))[0]?.connectionId;
      if (!id) return { label: "estimated", items: [], note: "no project profile yet: generate one in the dashboard first" };
      const r = await d.projects.opportunities(caller, id, { limit: a.limit, minRelevance: a.min_relevance, ...(a.intent ? { intent: a.intent } : {}) });
      return r ? { label: "estimated", profileStatus: r.profile.status, project: r.profile.name, considered: r.considered, items: r.items } : { label: "estimated", items: [], note: "no profile for that project" };
    },
  }),
  defineTool({
    name: "ai_visibility",
    title: { en: "AI visibility of a project", zh: "项目的 AI 可见度" },
    description: {
      en: "How often AI answer engines (with web search) name a project and its competitors, and which sites they cite, based on the questions already asked for that project. Reports mention rate, share of voice, average order of mention and top cited domains, with the number of answers behind them. Small samples are anecdotes, so check 'answered'. This reads stored results and never runs new AI queries or spends money.",
      zh: "基于已为该项目提问的问题，统计带联网搜索的 AI 回答引擎提到项目及其竞争对手的频率，以及引用了哪些网站。包含提及率、声量占比、平均提及顺序和被引用最多的域名，并给出样本量。样本很小时只是个例，请查看 answered。本工具只读取已存储的结果，不会发起新的 AI 查询，也不会产生费用。",
    },
    readOnly: true,
    input: z.object({ connection_id: z.number().int().positive().optional().describe("Which connected project; defaults to the first one with a profile"), days: z.number().int().min(1).max(365).default(90) }),
    run: async (d, caller, a) => {
      if (!d.ai || !d.projects) return { answered: 0, note: "AI visibility is not enabled on this server" };
      const id = a.connection_id ?? (await d.projects.list(caller))[0]?.connectionId;
      if (!id) return { answered: 0, note: "no project profile yet" };
      return (await d.ai.visibility(caller, id, { days: a.days })) ?? { answered: 0, note: "no such project" };
    },
  }),
  defineTool({
    name: "list_discovery_seeds",
    title: { en: "List discovery seeds", zh: "列出发现种子词" },
    description: {
      en: "List the seed phrases the user registered for keyword and question discovery.",
      zh: "列出用户为关键词和问题发现注册的种子词。",
    },
    readOnly: true,
    input: z.object({}),
    run: async (d, caller) => ({ seeds: d.discovery ? await d.discovery.store.listSeeds(caller) : [] }),
  }),
  defineTool({
    name: "add_discovery_seeds",
    title: { en: "Add discovery seeds", zh: "添加发现种子词" },
    description: {
      en: "Register seed phrases for keyword and question discovery. This only stores the phrases; starting a discovery run is a separate step done in the dashboard.",
      zh: "为关键词和问题发现注册种子词。仅保存这些词；启动发现任务需要在控制台中单独操作。",
    },
    readOnly: false,
    input: z.object({
      phrases: z.array(z.string().min(1).max(200)).min(1).max(100),
      language: z.string().min(2).max(10).default("en"),
      country: z.string().min(2).max(10).default("us"),
    }),
    run: async (d, caller, a) => {
      if (!d.discovery) throw new ToolUnavailableError("keyword discovery is not enabled on this server");
      return { seeds: await d.discovery.store.addSeeds(caller, a.phrases, a.language, a.country) };
    },
  }),
  defineTool({
    name: "discovery_candidates",
    title: { en: "Discovered keywords and questions", zh: "已发现的关键词和问题" },
    description: {
      en: "List keyword and question candidates found by discovery (for example what people ask search engines). They are hints, not search volume: look volumes up with keyword_metrics. Labelled estimated.",
      zh: "列出发现任务找到的关键词和问题候选（例如人们在搜索引擎中提出的问题）。它们只是线索，不是搜索量；请用 keyword_metrics 查询搜索量。标签为 estimated。",
    },
    readOnly: true,
    input: z.object({
      is_question: z.boolean().optional(),
      language: z.string().min(2).max(10).optional(),
      min_sources: z.number().int().min(1).max(10).optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    run: async (d, caller, a) => ({
      label: "estimated",
      candidates: d.discovery
        ? await d.discovery.store.listCandidates(caller, {
            limit: a.limit,
            offset: 0,
            ...(a.is_question !== undefined ? { isQuestion: a.is_question } : {}),
            ...(a.language ? { language: a.language } : {}),
            ...(a.min_sources ? { minSources: a.min_sources } : {}),
          })
        : [],
    }),
  }),
];

export class ToolUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolUnavailableError";
  }
}

export const findTool = (name: string) => TOOLS.find((t) => t.name === name);

/** JSON Schema for a tool's input, with defaults, descriptions and bounds, for MCP, OpenAPI and function calling. */
export function inputSchema(t: Tool): Record<string, unknown> {
  const s = z.toJSONSchema(t.input, { io: "input" }) as Record<string, unknown>;
  delete s.$schema;
  return s;
}

/** OpenAI-style function definitions (also accepted by Qwen, DeepSeek, Kimi, GLM, Doubao and other compatible APIs). */
export function openAiFunctions(lang: Lang) {
  return TOOLS.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description[lang], parameters: inputSchema(t) } }));
}

export function mcpTools(lang: Lang) {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title[lang],
    description: t.description[lang],
    inputSchema: inputSchema(t),
    annotations: { readOnlyHint: t.readOnly, destructiveHint: false, openWorldHint: false },
  }));
}

export type ToolResult = { ok: true; value: unknown } | { ok: false; status: number; error: string; message: string; issues?: unknown };

/** Validates and runs a tool, turning every known failure into a clear message the assistant can relay to the user. */
export async function runTool(deps: ToolDeps, caller: string, name: string, rawArgs: unknown): Promise<ToolResult> {
  const tool = findTool(name);
  if (!tool) return { ok: false, status: 404, error: "unknown_tool", message: `no tool named "${name}"` };
  const parsed = tool.input.safeParse(rawArgs ?? {});
  if (!parsed.success) return { ok: false, status: 400, error: "bad_arguments", message: parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; "), issues: parsed.error.issues };
  try {
    return { ok: true, value: await tool.run(deps, caller, parsed.data) };
  } catch (e) {
    if (e instanceof BudgetExceededError) return { ok: false, status: 402, error: "budget_exceeded", message: e.message };
    if (e instanceof ProviderAuthError) return { ok: false, status: 502, error: "provider_auth_failed", message: e.message };
    if (e instanceof ProviderError) return { ok: false, status: 502, error: "provider_error", message: e.message };
    if (e instanceof UnknownCallerError) return { ok: false, status: 401, error: "invalid_api_key", message: "invalid API key" };
    if (e instanceof ToolUnavailableError) return { ok: false, status: 503, error: "unavailable", message: e.message };
    throw e;
  }
}
