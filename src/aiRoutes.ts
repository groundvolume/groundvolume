// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import type { Db } from "./db";
import { TOOLS, type Lang, type ToolDeps, inputSchema, mcpTools, openAiFunctions, runTool } from "./tools";
import { createHash } from "node:crypto";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const SUPPORTED_MCP = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "groundvolume", title: "Groundvolume", version: "0.1.0" };

const INSTRUCTIONS = {
  en: "Groundvolume gives search and AI-demand data for the user's own sites and keywords. Every number is labelled measured, modelled or estimated; relay the label, never upgrade estimated to measured. keyword_metrics defaults to free_only and spends nothing.",
  zh: "Groundvolume 提供用户自有网站和关键词的搜索与 AI 需求数据。每个数值都标有 measured、modelled 或 estimated；转述时必须保留标签，不得把 estimated 说成 measured。keyword_metrics 默认 free_only，不产生任何费用。",
} as const;

function langOf(queryLang: string | undefined, acceptLanguage: string | undefined): Lang {
  const l = (queryLang ?? acceptLanguage ?? "").toLowerCase();
  return l.startsWith("zh") ? "zh" : "en";
}

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * Registers the universal AI connector:
 *   POST /mcp              Model Context Protocol (Streamable HTTP, JSON responses) for Claude, Antigravity, Cursor, Qwen/Kimi/GLM/DeepSeek
 *                          clients and any other MCP client. Add ?lang=zh for Chinese tool descriptions.
 *   GET  /openapi.json     OpenAPI 3.1 document (OpenAI custom actions and any OpenAPI-capable tool). ?lang=zh for Chinese.
 *   GET  /tools.json       Function definitions: ?format=openai (default, works with every OpenAI-compatible API, including
 *                          Qwen, DeepSeek, Kimi, GLM and Doubao) or ?format=mcp.
 *   POST /v1/tools/:name   Runs a tool with JSON arguments (the call half of function calling).
 */
export function registerAiRoutes(app: Hono<{ Variables: { caller: string } }>, deps: { db: Db; tools: ToolDeps }) {
  const { db } = deps;

  const callerFor = async (authorization: string | undefined): Promise<string | null> => {
    const token = (authorization ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return null;
    const rows = await db.query<{ id: string }>("SELECT id FROM callers WHERE key_hash = $1", [sha256(token)]);
    return rows[0]?.id ?? null;
  };

  // Function definitions and the OpenAPI document are public: they describe the interface and contain no data.
  app.get("/tools.json", (c) => {
    const lang = langOf(c.req.query("lang"), c.req.header("accept-language"));
    return c.json(c.req.query("format") === "mcp" ? { tools: mcpTools(lang) } : { tools: openAiFunctions(lang) });
  });

  app.get("/openapi.json", (c) => {
    const lang = langOf(c.req.query("lang"), c.req.header("accept-language"));
    const origin = new URL(c.req.url).origin;
    const paths: Record<string, unknown> = {};
    for (const t of TOOLS) {
      paths[`/v1/tools/${t.name}`] = {
        post: {
          operationId: t.name,
          summary: t.title[lang],
          description: t.description[lang],
          "x-openai-isConsequential": !t.readOnly,
          security: [{ bearerAuth: [] }],
          requestBody: { required: true, content: { "application/json": { schema: inputSchema(t) } } },
          responses: {
            "200": { description: "Tool result", content: { "application/json": { schema: { type: "object", properties: { result: {} } } } } },
            "400": { description: "Invalid arguments" },
            "401": { description: "Missing or invalid API key" },
            "402": { description: "Spend cap reached" },
          },
        },
      };
    }
    return c.json({
      openapi: "3.1.0",
      info: { title: "Groundvolume", version: SERVER_INFO.version, description: INSTRUCTIONS[lang] },
      servers: [{ url: origin }],
      paths,
      components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", description: "Groundvolume API key (starts with gv_)" } } },
    });
  });

  app.post("/v1/tools/:name", async (c) => {
    const result = await runTool(deps.tools, c.get("caller"), c.req.param("name"), await c.req.json().catch(() => ({})));
    if (!result.ok) return c.json({ error: result.error, message: result.message, ...(result.issues ? { issues: result.issues } : {}) }, result.status as 400);
    return c.json({ result: result.value });
  });

  // ── MCP ───────────────────────────────────────────────────────────────────
  // Stateless Streamable HTTP: every POST is self-contained and answered with application/json.
  app.get("/mcp", (c) => c.json({ error: "method_not_allowed", message: "This MCP endpoint answers POST requests (Streamable HTTP, JSON responses)." }, 405, { Allow: "POST" }));
  app.delete("/mcp", (c) => c.body(null, 405, { Allow: "POST" }));

  app.post("/mcp", async (c) => {
    const caller = await callerFor(c.req.header("authorization"));
    if (!caller) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Missing or invalid API key. Send Authorization: Bearer gv_..." } }, 401, { "WWW-Authenticate": 'Bearer realm="groundvolume"' });
    }
    const lang = langOf(c.req.query("lang"), c.req.header("accept-language"));
    const body = (await c.req.json().catch(() => undefined)) as RpcMessage | RpcMessage[] | undefined;
    if (body === undefined || body === null || typeof body !== "object") {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }

    const handle = async (m: RpcMessage): Promise<object | null> => {
      const isNotification = m.id === undefined;
      const reply = (result: unknown) => ({ jsonrpc: "2.0", id: m.id ?? null, result });
      const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: m.id ?? null, error: { code, message } });
      if (m.jsonrpc !== "2.0" || typeof m.method !== "string") return isNotification ? null : fail(-32600, "Invalid Request");
      if (isNotification) return null; // notifications/initialized, notifications/cancelled, ...
      switch (m.method) {
        case "initialize": {
          const asked = typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : "";
          return reply({
            protocolVersion: SUPPORTED_MCP.includes(asked) ? asked : SUPPORTED_MCP[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions: INSTRUCTIONS[lang],
          });
        }
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: mcpTools(lang) });
        case "tools/call": {
          const name = typeof m.params?.name === "string" ? m.params.name : "";
          if (!name) return fail(-32602, "tools/call needs a tool name");
          const r = await runTool(deps.tools, caller, name, m.params?.arguments);
          if (r.ok) return reply({ content: [{ type: "text", text: JSON.stringify(r.value) }], structuredContent: wrap(r.value), isError: false });
          // Unknown tools are protocol errors; everything else is a tool error the model can read and react to.
          if (r.error === "unknown_tool") return fail(-32602, r.message);
          return reply({ content: [{ type: "text", text: `${r.error}: ${r.message}` }], isError: true });
        }
        default:
          return fail(-32601, `Method not found: ${m.method}`);
      }
    };

    try {
      if (Array.isArray(body)) {
        const out = (await Promise.all(body.map(handle))).filter((x): x is object => x !== null);
        return out.length === 0 ? c.body(null, 202) : c.json(out);
      }
      const out = await handle(body);
      return out === null ? c.body(null, 202) : c.json(out);
    } catch (e) {
      console.error("[groundvolume] mcp error:", e instanceof Error ? e.message : e);
      return c.json({ jsonrpc: "2.0", id: Array.isArray(body) ? null : (body.id ?? null), error: { code: -32603, message: "Internal error" } }, 500);
    }
  });
}

/** structuredContent must be an object; arrays and scalars are wrapped. */
const wrap = (v: unknown) => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : { value: v });
