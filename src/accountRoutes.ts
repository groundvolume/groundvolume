// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { z } from "zod";
import { AccountService, EmailTakenError, SignupClosedError, WeakPasswordError, type User } from "./accounts";
import { authorizeUrl, newPairingState, normaliseSiteUrl } from "./connectors/wordpress";
import type { SyncService } from "./sync";
import { ConfirmedProfileExistsError, PaidLookupsDisabledError, type ProfileService } from "./profile/service";
import { BudgetExceededError } from "./service";
import { PaidLookupsOffError, type SeedService } from "./seeds";
import { OverMaxCostError, ProfileNotConfirmedError, type AiObservatory } from "./ai/observatory";
import { InvalidSiteUrlError, SourceNotConfiguredError, type PropertyService } from "./properties";
import { ApiKeyLimitError, SCOPES, type ApiKeyService } from "./apiKeys";
import type { EditorService } from "./editor";
import { InvalidWebhookUrlError, WEBHOOK_EVENTS, WebhookVaultMissingError, type WebhookService } from "./webhooks";
import { runTool, type ToolDeps } from "./tools";
import { CONNECTOR_KINDS, ConnectionService, VaultMissingError, isConnectorKind } from "./connections";

export interface AccountDeps {
  accounts: AccountService;
  connections: ConnectionService;
  /** Pulls data from connected sources. Optional: without it, connections are recorded but not synced. */
  sync?: SyncService;
  /** Public https URL of this server, used for the return address of the WordPress approval flow. */
  publicUrl?: string | null;
  /** Allow http:// and private-network site URLs. For local development only. */
  allowPrivateSites?: boolean;
  /** Tokens for the editor panel in the WordPress plugin. */
  editor?: EditorService;
  /** Read-only scoped keys for the data API. */
  apiKeys?: ApiKeyService;
  /** Signed notifications to the owner's own tools. */
  webhooks?: WebhookService;
  /** What discovery found per seed, with measured volumes. */
  seeds?: SeedService;
  /** Lets the dashboard run the same tools assistants use, as the signed-in user. */
  tools?: ToolDeps;
  /** What Groundvolume has learned about each connected project. Optional: without it the /projects routes answer 503. */
  profiles?: ProfileService;
  /** Search Console and Bing properties for the dashboard's Search data tab. */
  properties?: PropertyService;
  /** AI visibility (answers and citations from AI engines). Optional. */
  ai?: AiObservatory;
  /** What the operator has configured, so the dashboard can say what to do next. */
  searchSources?: { gscClientEmail: string | null; bing: boolean };
}

const credentials = z.object({ email: z.string().email().max(200), password: z.string().min(1).max(200) });
const connectionBody = z.object({
  kind: z.string().refine(isConnectorKind, "unknown connector kind"),
  label: z.string().min(1).max(100),
  site_url: z.string().url().max(300).optional(),
  secret: z.string().min(1).max(5000).optional(),
  /** The user must explicitly agree to the consent text for this kind. */
  consent: z.literal(true, { message: "consent must be true: the user has to agree to what the connection reads" }),
});

/** Dashboard API: sign-in with a session token, then manage connections. Mounted under /app/api. */
export function registerAccountRoutes(app: Hono<{ Variables: { caller: string } }>, deps: AccountDeps) {
  const { accounts, connections, sync, profiles, properties, ai, editor, apiKeys, webhooks, seeds } = deps;
  const page = (title: string, body: string) =>
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font:16px system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem"><h1>${title}</h1><p>${body}</p>`;
  const sub = new Hono<{ Variables: { user: User; token: string } }>();

  sub.post("/auth/register", async (c) => {
    const parsed = credentials.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    try {
      const user = await accounts.register(parsed.data.email, parsed.data.password);
      const session = await accounts.login(parsed.data.email, parsed.data.password);
      return c.json({ user, token: session?.token }, 201);
    } catch (e) {
      if (e instanceof SignupClosedError) return c.json({ error: "signup_closed", message: e.message }, 403);
      if (e instanceof EmailTakenError) return c.json({ error: "email_taken" }, 409);
      if (e instanceof WeakPasswordError) return c.json({ error: "weak_password", message: e.message }, 400);
      throw e;
    }
  });

  sub.post("/auth/login", async (c) => {
    const parsed = credentials.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request" }, 400);
    const session = await accounts.login(parsed.data.email, parsed.data.password);
    if (!session) return c.json({ error: "invalid_credentials" }, 401);
    return c.json({ user: session.user, token: session.token });
  });

  sub.use("*", async (c, next) => {
    if (c.req.path.endsWith("/auth/login") || c.req.path.endsWith("/auth/register") || c.req.path.endsWith("/wordpress/callback")) return next();
    const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const user = token ? await accounts.userForSession(token) : null;
    if (!user) return c.json({ error: "not_signed_in" }, 401);
    c.set("user", user);
    c.set("token", token);
    await next();
  });

  sub.post("/auth/logout", async (c) => {
    await accounts.logout(c.get("token"));
    return c.json({ ok: true });
  });
  sub.get("/me", (c) => c.json({ user: c.get("user") }));

  /** Mints an API key for MCP servers, OpenAPI tools and apps. Replaces the previous key. Shown once. */
  sub.post("/api-key", async (c) => c.json({ api_key: await accounts.rotateApiKey(c.get("user")), note: "Store this key now. It cannot be shown again, and creating another replaces it." }, 201));

  /** Webhooks: a signed notification to a URL the owner chose when something happens. The signing secret is shown once. */
  sub.get("/webhooks", async (c) => (webhooks ? c.json({ webhooks: await webhooks.list(c.get("user").caller), events: WEBHOOK_EVENTS }) : c.json({ error: "not_enabled" }, 503)));
  sub.post("/webhooks", async (c) => {
    if (!webhooks) return c.json({ error: "not_enabled" }, 503);
    const body = z
      .object({ url: z.string().trim().min(8).max(500), label: z.string().trim().min(1).max(80).default("Webhook"), events: z.array(z.string()).min(1).default([...WEBHOOK_EVENTS]), property_id: z.number().int().positive().nullable().default(null) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    try {
      const made = await webhooks.create(c.get("user").caller, { url: body.data.url, label: body.data.label, events: body.data.events, propertyId: body.data.property_id });
      if (!made) return c.json({ error: "not_found", message: "that site is not one of yours" }, 404);
      return c.json({ id: made.id, secret: made.secret, note: "Store this signing secret now. It cannot be shown again. Use it to check the X-Groundvolume-Signature header." }, 201);
    } catch (e) {
      if (e instanceof InvalidWebhookUrlError) return c.json({ error: "bad_request", message: e.message }, 400);
      if (e instanceof WebhookVaultMissingError) return c.json({ error: "vault_missing", message: e.message }, 503);
      throw e;
    }
  });
  sub.post("/webhooks/:id/test", async (c) => {
    const id = Number(c.req.param("id"));
    if (!webhooks || !Number.isInteger(id) || id <= 0) return c.json({ error: webhooks ? "bad_request" : "not_enabled" }, webhooks ? 400 : 503);
    const r = await webhooks.test(c.get("user").caller, id);
    return r ? c.json(r) : c.json({ error: "not_found" }, 404);
  });
  sub.get("/webhooks/:id/deliveries", async (c) => {
    const id = Number(c.req.param("id"));
    if (!webhooks || !Number.isInteger(id) || id <= 0) return c.json({ error: webhooks ? "bad_request" : "not_enabled" }, webhooks ? 400 : 503);
    const r = await webhooks.deliveries(c.get("user").caller, id);
    return r ? c.json({ deliveries: r }) : c.json({ error: "not_found" }, 404);
  });
  sub.delete("/webhooks/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!webhooks || !Number.isInteger(id) || id <= 0) return c.json({ error: webhooks ? "bad_request" : "not_enabled" }, webhooks ? 400 : 503);
    return (await webhooks.remove(c.get("user").caller, id)) ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
  });

  /** Read-only keys for other tools (the data API). Shown once, stored hashed, revocable. */
  sub.get("/data-keys", async (c) => (apiKeys ? c.json({ keys: await apiKeys.list(c.get("user").caller), scopes: SCOPES }) : c.json({ error: "not_enabled" }, 503)));
  sub.post("/data-keys", async (c) => {
    if (!apiKeys) return c.json({ error: "not_enabled" }, 503);
    const body = z
      .object({
        label: z.string().trim().min(1).max(80),
        scopes: z.array(z.enum(SCOPES)).min(1),
        property_id: z.number().int().positive().nullable().default(null),
        connection_id: z.number().int().positive().nullable().default(null),
        expires_in_days: z.number().int().min(1).max(3650).nullable().default(null),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    try {
      const made = await apiKeys.create(c.get("user").caller, {
        label: body.data.label,
        scopes: [...new Set(body.data.scopes)],
        propertyId: body.data.property_id,
        connectionId: body.data.connection_id,
        expiresAt: body.data.expires_in_days ? new Date(Date.now() + body.data.expires_in_days * 86_400_000) : null,
      });
      return c.json({ id: made.id, key: made.token, note: "Store this key now. It cannot be shown again. It is read-only." }, 201);
    } catch (e) {
      if (e instanceof ApiKeyLimitError) return c.json({ error: "bad_request", message: e.message }, 400);
      throw e;
    }
  });
  sub.delete("/data-keys/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!apiKeys || !Number.isInteger(id) || id <= 0) return c.json({ error: apiKeys ? "bad_request" : "not_enabled" }, apiKeys ? 400 : 503);
    return (await apiKeys.revoke(c.get("user").caller, id)) ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
  });

  /** Editor panel tokens for the WordPress plugin: one keyword in, insights out. Shown once, revocable, stored hashed. */
  sub.get("/editor-tokens", async (c) => (editor ? c.json({ tokens: await editor.list(c.get("user").caller) }) : c.json({ error: "not_enabled" }, 503)));
  sub.post("/editor-tokens", async (c) => {
    if (!editor) return c.json({ error: "not_enabled" }, 503);
    const body = z.object({ label: z.string().trim().min(1).max(80).default("WordPress editor panel"), property_id: z.number().int().positive().nullable().default(null) }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    const made = await editor.create(c.get("user").caller, body.data.label, body.data.property_id);
    if (!made) return c.json({ error: "not_found", message: "that property is not one of yours" }, 404);
    return c.json({ id: made.id, token: made.token, note: "Paste this into the plugin under Tools > Groundvolume Connect. It cannot be shown again." }, 201);
  });
  sub.delete("/editor-tokens/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!editor || !Number.isInteger(id) || id <= 0) return c.json({ error: editor ? "bad_request" : "not_enabled" }, editor ? 400 : 503);
    return (await editor.revoke(c.get("user").caller, id)) ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
  });

  /** What each kind of connection reads, so the dashboard can show it before the user agrees. */
  sub.get("/connectors", (c) => c.json({ connectors: Object.entries(CONNECTOR_KINDS).map(([kind, d]) => ({ kind, title: d.title, scopes: d.scopes, consent: d.consent })) }));

  sub.get("/connections", async (c) => c.json({ connections: await connections.list(c.get("user").caller) }));

  sub.post("/connections", async (c) => {
    const parsed = connectionBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    const { kind, label, site_url, secret } = parsed.data;
    if (!isConnectorKind(kind)) return c.json({ error: "bad_request" }, 400);
    try {
      const conn = await connections.create(c.get("user").caller, { kind, label, ...(site_url ? { siteUrl: site_url } : {}), ...(secret ? { secret } : {}) });
      return c.json({ connection: conn }, 201);
    } catch (e) {
      if (e instanceof VaultMissingError) return c.json({ error: "encryption_not_configured", message: e.message }, 503);
      throw e;
    }
  });

  /**
   * Connect a WordPress site without copying any password: records the user's consent, then returns the address on their own
   * site where they approve access. WordPress sends the browser back to /wordpress/callback with a credential only for this app.
   */
  sub.post("/connections/wordpress/start", async (c) => {
    const parsed = z
      .object({ site_url: z.string().min(4).max(300), label: z.string().min(1).max(100).optional(), consent: connectionBody.shape.consent, reconnect: z.boolean().optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    if (!deps.publicUrl) return c.json({ error: "public_url_not_configured", message: "Set PUBLIC_URL to this server's public https address so WordPress can send the user back." }, 503);
    let site: string;
    try {
      site = normaliseSiteUrl(parsed.data.site_url);
      if (new URL(site).protocol !== "https:" && !deps.allowPrivateSites) throw new Error("only https:// sites can be connected");
    } catch (e) {
      return c.json({ error: "invalid_site_url", message: e instanceof Error ? e.message : "invalid site URL" }, 400);
    }
    const caller = c.get("user").caller;
    // One connection per site. A second click (or a retry) reuses the unfinished one instead of adding a duplicate, and a site that
    // is already connected and working is refused unless the user asks to reconnect it (for example after revoking access).
    const existing = await connections.findBySite(caller, "wordpress", site);
    if (existing && existing.hasSecret && existing.connection.status !== "error" && !parsed.data.reconnect) {
      return c.json({ error: "already_connected", message: "This site is already connected.", connection: existing.connection }, 409);
    }
    const conn = existing ? existing.connection : await connections.create(caller, { kind: "wordpress", label: parsed.data.label ?? new URL(site).host, siteUrl: site });
    const state = newPairingState();
    await connections.startPairing(caller, conn.id, state);
    const back = `${deps.publicUrl.replace(/\/+$/, "")}/app/api/wordpress/callback`;
    return c.json(
      {
        reused: Boolean(existing),
        connection: conn,
        authorize_url: authorizeUrl(site, `${back}?state=${state}`, `${back}?state=${state}&rejected=1`),
        note: "Open authorize_url in a browser where you are signed in to the site as an administrator or editor, then click Yes, approve this connection.",
      },
      existing ? 200 : 201,
    );
  });

  /** WordPress sends the user's browser here after they approve. The one-time state identifies the pending connection. */
  sub.get("/wordpress/callback", async (c) => {
    const q = c.req.query();
    const state = q.state ?? "";
    if (!state) return c.html(page("Link not valid", "This address is only used when WordPress sends you back after approving a connection."), 400);
    if (q.rejected === "1" || !q.password || !q.user_login) return c.html(page("Connection not approved", "No access was granted. You can close this tab and delete the pending connection in Groundvolume, or try again."), 200);
    let done;
    try {
      done = await connections.completePairing(state, `${q.user_login}:${q.password}`);
    } catch (e) {
      return c.html(page("Server not ready", e instanceof Error ? e.message : "credential storage is not configured"), 503);
    }
    if (!done) return c.html(page("Link expired", "This approval link has already been used or has expired. Start the connection again in Groundvolume."), 410);
    if (sync) void sync.syncConnection(done.caller, done.id).catch(() => undefined);
    // Send the browser on to the dashboard so the credential WordPress put in this address is not left in the address bar or history.
    return c.redirect("/app?connected=1", 303);
  });

  sub.post("/connections/:id/sync", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id)) return c.json({ error: "bad_request" }, 400);
    if (!sync) return c.json({ error: "sync_not_enabled" }, 503);
    const r = await sync.syncConnection(c.get("user").caller, id);
    return r ? c.json({ ok: r.ok, message: r.message }) : c.json({ error: "not_found" }, 404);
  });

  sub.delete("/connections/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id)) return c.json({ error: "bad_request" }, 400);
    return (await connections.disconnect(c.get("user").caller, id)) ? c.json({ ok: true, note: "Connection and everything collected through it were deleted." }) : c.json({ error: "not_found" }, 404);
  });

  /** The dashboard runs the same tools assistants use, so what you see is what your assistants see. */
  sub.post("/tools/:name", async (c) => {
    if (!deps.tools) return c.json({ error: "tools_not_enabled" }, 503);
    const r = await runTool(deps.tools, c.get("user").caller, c.req.param("name"), await c.req.json().catch(() => ({})));
    if (!r.ok) return c.json({ error: r.error, message: r.message }, r.status as 400);
    return c.json({ result: r.value });
  });

  // ── projects: what Groundvolume has learned about a connected site, and what to do with it ───────────────
  const connId = (v: string) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const profilePatch = z.object({
    name: z.string().min(1).max(80).optional(),
    summary: z.string().max(600).optional(),
    audience: z.array(z.string().min(1).max(100)).max(10).optional(),
    topics: z.array(z.object({ topic: z.string().min(2).max(80), weight: z.number().min(0).max(1).optional() })).max(30).optional(),
    competitors: z.array(z.object({ name: z.string().min(2).max(60) })).max(30).optional(),
  });

  sub.get("/projects", async (c) => {
    if (!profiles) return c.json({ error: "projects_not_enabled" }, 503);
    const caller = c.get("user").caller;
    const [conns, list] = await Promise.all([connections.list(caller), profiles.list(caller)]);
    const byId = new Map(list.map((p) => [p.connectionId, p]));
    return c.json({ projects: conns.filter((x) => x.kind === "wordpress").map((x) => ({ connection: x, profile: byId.get(x.id) ?? null })) });
  });

  sub.post("/connections/:id/profile/generate", async (c) => {
    const id = connId(c.req.param("id"));
    if (!id || !profiles) return c.json({ error: id ? "projects_not_enabled" : "bad_request" }, id ? 503 : 400);
    const body = z.object({ force: z.boolean().optional() }).safeParse(await c.req.json().catch(() => ({})));
    try {
      const p = await profiles.generate(c.get("user").caller, id, { force: body.success ? body.data.force === true : false });
      return p ? c.json({ profile: p }) : c.json({ error: "not_found", message: "no connected site with that id, or it has no site address" }, 404);
    } catch (e) {
      if (e instanceof ConfirmedProfileExistsError) return c.json({ error: "profile_confirmed", message: e.message }, 409);
      throw e;
    }
  });

  sub.put("/connections/:id/profile", async (c) => {
    const id = connId(c.req.param("id"));
    if (!id || !profiles) return c.json({ error: id ? "projects_not_enabled" : "bad_request" }, id ? 503 : 400);
    const parsed = profilePatch.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    const p = await profiles.confirm(c.get("user").caller, id, parsed.data);
    return p ? c.json({ profile: p }) : c.json({ error: "not_found", message: "generate a profile first" }, 404);
  });

  sub.get("/connections/:id/profile/seed-plan", async (c) => {
    const id = connId(c.req.param("id"));
    if (!id || !profiles) return c.json({ error: id ? "projects_not_enabled" : "bad_request" }, id ? 503 : 400);
    const plan = await profiles.seedPlan(c.get("user").caller, id);
    return plan ? c.json({ seeds: plan }) : c.json({ error: "not_found", message: "generate a profile first" }, 404);
  });

  sub.post("/discovery/start", async (c) => {
    if (!profiles) return c.json({ error: "projects_not_enabled" }, 503);
    const parsed = z.object({ phrases: z.array(z.string().min(3).max(100)).min(1).max(80) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    try {
      return c.json(await profiles.startDiscovery(c.get("user").caller, parsed.data.phrases), 202);
    } catch (e) {
      return c.json({ error: "discovery_unavailable", message: e instanceof Error ? e.message : "discovery is not available" }, 503);
    }
  });

  /**
   * Measure a pasted list of keywords. Without confirm:true this is a preview that shows the cost and spends nothing.
   * Deliberately not an API-key call: spending money needs a person's click. Goes through the same budget check and ledger
   * as every other paid lookup, and what is measured lands in the shared cache the data API reads.
   */
  sub.post("/keywords/measure", async (c) => {
    const service = deps.tools?.service;
    if (!service) return c.json({ error: "not_enabled" }, 503);
    const body = z
      .object({ keywords: z.array(z.string().max(300)).min(1).max(1000), confirm: z.boolean().optional(), location_code: z.number().int().positive().default(2840), language_code: z.string().min(2).max(10).default("en") })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    const opts = { locationCode: body.data.location_code, languageCode: body.data.language_code };
    try {
      const preview = await service.preview(body.data.keywords, opts);
      if (body.data.confirm !== true) return c.json({ mode: "preview", preview });
      if (!service.canBuy) return c.json({ error: "paid_lookups_disabled", message: "paid volume lookups are switched off on this server, so nothing can be measured" }, 409);
      const out = await service.keywordMetrics(c.get("user").caller, body.data.keywords, { ...opts, mode: "auto" });
      return c.json({ mode: "measured", preview, result: { measured: out.results.filter((r) => r.status === "measured").length, noData: out.results.filter((r) => r.status === "no_data").length, invalid: out.results.filter((r) => r.status === "invalid").length, costUsd: out.summary.costUsd } });
    } catch (e) {
      if (e instanceof BudgetExceededError) return c.json({ error: "budget_exceeded", message: e.message }, 402);
      return c.json({ error: "measure_failed", message: e instanceof Error ? e.message : "measuring failed" }, 502);
    }
  });

  /** The discovery seeds with how many phrases each found and how many have a measured volume. */
  sub.get("/seeds", async (c) => (seeds ? c.json({ seeds: await seeds.list(c.get("user").caller) }) : c.json({ error: "not_enabled" }, 503)));

  /**
   * Measure the discovered phrases that have no volume yet. Without confirm:true this is a preview that shows the cost and
   * spends nothing. Deliberately not an API-key call: spending money needs a person's click.
   */
  sub.post("/seeds/measure", async (c) => {
    if (!seeds) return c.json({ error: "not_enabled" }, 503);
    const body = z.object({ seed_ids: z.array(z.number().int().positive()).max(50).default([]), limit: z.number().int().min(1).max(1000).optional(), confirm: z.boolean().optional() }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    try {
      return c.json(await seeds.measure(c.get("user").caller, body.data.seed_ids, { ...(body.data.limit ? { limit: body.data.limit } : {}), confirm: body.data.confirm === true }));
    } catch (e) {
      if (e instanceof PaidLookupsOffError) return c.json({ error: "paid_lookups_disabled", message: e.message }, 409);
      if (e instanceof BudgetExceededError) return c.json({ error: "budget_exceeded", message: e.message }, 402);
      return c.json({ error: "measure_failed", message: e instanceof Error ? e.message : "measuring failed" }, 502);
    }
  });

  /**
   * Measure volumes for the project's shortlist. Without confirm:true this is a preview that shows the cost and spends nothing.
   * Deliberately not an assistant tool: spending money needs a person's click.
   */
  sub.post("/connections/:id/measure", async (c) => {
    const id = connId(c.req.param("id"));
    if (!id || !profiles) return c.json({ error: id ? "projects_not_enabled" : "bad_request" }, id ? 503 : 400);
    const body = z.object({ limit: z.number().int().min(1).max(1000).optional(), confirm: z.boolean().optional() }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    try {
      const r = await profiles.measureShortlist(c.get("user").caller, id, { ...(body.data.limit ? { limit: body.data.limit } : {}), confirm: body.data.confirm === true });
      return r ? c.json(r) : c.json({ error: "not_found", message: "generate a profile first" }, 404);
    } catch (e) {
      if (e instanceof PaidLookupsDisabledError) return c.json({ error: "paid_lookups_disabled", message: e.message }, 409);
      if (e instanceof BudgetExceededError) return c.json({ error: "budget_exceeded", message: e.message }, 402);
      return c.json({ error: "measure_failed", message: e instanceof Error ? e.message : "measuring failed" }, 502);
    }
  });

  sub.get("/connections/:id/opportunities", async (c) => {
    const id = connId(c.req.param("id"));
    if (!id || !profiles) return c.json({ error: id ? "projects_not_enabled" : "bad_request" }, id ? 503 : 400);
    const q = z
      .object({ limit: z.coerce.number().int().min(1).max(200).optional(), min_relevance: z.coerce.number().min(0).max(1).optional(), intent: z.enum(["comparison", "buyer", "resource", "how-to", "definition", "career", "other"]).optional() })
      .safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request", issues: q.error.issues }, 400);
    const r = await profiles.opportunities(c.get("user").caller, id, {
      ...(q.data.limit ? { limit: q.data.limit } : {}),
      ...(q.data.min_relevance !== undefined ? { minRelevance: q.data.min_relevance } : {}),
      ...(q.data.intent ? { intent: q.data.intent } : {}),
    });
    return r ? c.json(r) : c.json({ error: "not_found", message: "generate a profile first" }, 404);
  });

  // ── search data: Search Console and Bing Webmaster, for sites the user owns ───────────────────────────────
  const propId = (v: string) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

  sub.get("/search", async (c) => {
    if (!properties) return c.json({ error: "search_not_enabled" }, 503);
    const caller = c.get("user").caller;
    return c.json({
      sources: { gsc: { configured: Boolean(deps.searchSources?.gscClientEmail), clientEmail: deps.searchSources?.gscClientEmail ?? null }, bing: { configured: Boolean(deps.searchSources?.bing) } },
      consent: { search_console: CONNECTOR_KINDS.search_console.consent, bing_webmaster: CONNECTOR_KINDS.bing_webmaster.consent },
      properties: await properties.list(caller),
    });
  });

  sub.post("/search/properties", async (c) => {
    if (!properties) return c.json({ error: "search_not_enabled" }, 503);
    const parsed = z
      .object({ site_url: z.string().min(4).max(300), gsc: z.boolean().default(true), bing: z.boolean().default(false), consent: connectionBody.shape.consent })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
    if (!parsed.data.gsc && !parsed.data.bing) return c.json({ error: "bad_request", message: "choose Search Console, Bing, or both" }, 400);
    const caller = c.get("user").caller;
    try {
      const p = await properties.register(caller, parsed.data.site_url.trim(), { gsc: parsed.data.gsc, bing: parsed.data.bing });
      await connections.logConsent(caller, "connected", `${[parsed.data.gsc ? "Search Console" : "", parsed.data.bing ? "Bing Webmaster" : ""].filter(Boolean).join(" + ")}: ${p.siteUrl}`);
      return c.json({ property: p }, 201);
    } catch (e) {
      if (e instanceof InvalidSiteUrlError) return c.json({ error: "invalid_site_url", message: e.message }, 400);
      if (e instanceof SourceNotConfiguredError) return c.json({ error: "source_not_configured", source: e.source, message: `${e.source === "gsc" ? "Search Console" : "Bing Webmaster"} is not set up on this server yet. The operator needs to add its credentials first.` }, 409);
      throw e;
    }
  });

  sub.post("/search/properties/:id/sync", async (c) => {
    const id = propId(c.req.param("id"));
    if (!id || !properties) return c.json({ error: id ? "search_not_enabled" : "bad_request" }, id ? 503 : 400);
    const body = z.object({ days: z.number().int().min(1).max(480).default(90) }).safeParse(await c.req.json().catch(() => ({})));
    const results = await properties.sync(c.get("user").caller, id, body.success ? body.data.days : 90);
    return results ? c.json({ results }) : c.json({ error: "not_found" }, 404);
  });

  sub.get("/search/properties/:id/queries", async (c) => {
    const id = propId(c.req.param("id"));
    if (!id || !properties) return c.json({ error: id ? "search_not_enabled" : "bad_request" }, id ? 503 : 400);
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
    const rows = await properties.topQueries(c.get("user").caller, id, limit);
    return rows ? c.json({ queries: rows }) : c.json({ error: "not_found" }, 404);
  });

  sub.get("/search/properties/:id/quick-wins", async (c) => {
    const id = propId(c.req.param("id"));
    if (!id || !properties) return c.json({ error: id ? "search_not_enabled" : "bad_request" }, id ? 503 : 400);
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
    const rows = await properties.quickWins(c.get("user").caller, id, limit);
    return rows ? c.json({ quickWins: rows }) : c.json({ error: "not_found" }, 404);
  });

  sub.delete("/search/properties/:id", async (c) => {
    const id = propId(c.req.param("id"));
    if (!id || !properties) return c.json({ error: id ? "search_not_enabled" : "bad_request" }, id ? 503 : 400);
    const caller = c.get("user").caller;
    const p = await properties.get(caller, id);
    if (!p || !(await properties.remove(caller, id))) return c.json({ error: "not_found" }, 404);
    await connections.logConsent(caller, "disconnected", `search data: ${p.siteUrl}`);
    return c.json({ ok: true, note: "The property and everything synced from it were deleted." });
  });

  // ── AI visibility: ask AI engines the project's questions and see who they name and cite ─────────────────
  const aiErr = (e: unknown) => {
    if (e instanceof ProfileNotConfirmedError) return { status: 409 as const, body: { error: "profile_not_confirmed", message: e.message } };
    if (e instanceof OverMaxCostError) return { status: 400 as const, body: { error: "over_max_cost", message: e.message, estimated_cost_usd: e.estimatedUsd } };
    if (e instanceof BudgetExceededError) return { status: 402 as const, body: { error: "budget_exceeded", message: e.message } };
    return null;
  };
  const aiQuery = z.object({ limit: z.coerce.number().int().min(1).max(60).optional(), engines: z.string().max(200).optional() });

  sub.get("/ai/engines", (c) => {
    if (!ai) return c.json({ error: "ai_not_enabled" }, 503);
    return c.json({ engines: ai.engineInfo() });
  });

  sub.get("/connections/:id/ai/plan", async (c) => {
    const id = connId(c.req.param("id"));
    if (!id || !ai) return c.json({ error: id ? "ai_not_enabled" : "bad_request" }, id ? 503 : 400);
    const q = aiQuery.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request", issues: q.error.issues }, 400);
    try {
      const plan = await ai.plan(c.get("user").caller, id, { ...(q.data.limit ? { limit: q.data.limit } : {}), ...(q.data.engines ? { engineIds: q.data.engines.split(",") } : {}) });
      return plan ? c.json(plan) : c.json({ error: "not_found", message: "generate and confirm a profile first" }, 404);
    } catch (e) {
      const m = aiErr(e);
      if (m) return c.json(m.body, m.status);
      throw e;
    }
  });

  /** Spends money (AI engine fees), so it needs confirm:true and a maximum cost the owner chose. Not an assistant tool. */
  sub.post("/connections/:id/ai/run", async (c) => {
    const id = connId(c.req.param("id"));
    if (!id || !ai) return c.json({ error: id ? "ai_not_enabled" : "bad_request" }, id ? 503 : 400);
    const body = z
      .object({
        confirm: z.literal(true, { message: "confirm must be true: this spends money on AI engine calls" }),
        max_cost_usd: z.number().positive().max(50),
        limit: z.number().int().min(1).max(60).optional(),
        engines: z.array(z.string().max(30)).max(6).optional(),
        /** Ask exactly the questions of the first batch again, so the results compare like for like. */
        repeat_baseline: z.boolean().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request", issues: body.error.issues }, 400);
    try {
      const repeatPrompts = body.data.repeat_baseline ? await ai.baselinePrompts(c.get("user").caller, id) : undefined;
      if (body.data.repeat_baseline && (repeatPrompts?.length ?? 0) === 0) return c.json({ error: "no_baseline", message: "nothing has been asked yet, so there is no baseline to repeat" }, 409);
      const r = await ai.run(c.get("user").caller, id, { maxCostUsd: body.data.max_cost_usd, ...(body.data.limit ? { limit: body.data.limit } : {}), ...(body.data.engines ? { engineIds: body.data.engines } : {}), ...(repeatPrompts ? { repeatPrompts } : {}) });
      return r ? c.json(r) : c.json({ error: "not_found", message: "generate and confirm a profile first" }, 404);
    } catch (e) {
      const m = aiErr(e);
      if (m) return c.json(m.body, m.status);
      if (e instanceof Error && /no AI engine/.test(e.message)) return c.json({ error: "ai_not_configured", message: e.message }, 503);
      throw e;
    }
  });

  sub.get("/connections/:id/ai/visibility", async (c) => {
    const id = connId(c.req.param("id"));
    if (!id || !ai) return c.json({ error: id ? "ai_not_enabled" : "bad_request" }, id ? 503 : 400);
    const days = Number(c.req.query("days") ?? 90) || 90;
    const from = c.req.query("from");
    const to = c.req.query("to");
    const v = await ai.visibility(c.get("user").caller, id, { days, ...(from && to ? { from, to } : {}) });
    return v ? c.json(v) : c.json({ error: "not_found" }, 404);
  });

  sub.get("/connections/:id/ai/recent", async (c) => {
    const id = connId(c.req.param("id"));
    if (!id || !ai) return c.json({ error: id ? "ai_not_enabled" : "bad_request" }, id ? 503 : 400);
    if (!(await profiles?.getProfile(c.get("user").caller, id))) return c.json({ error: "not_found" }, 404);
    return c.json({ runs: await ai.recent(c.get("user").caller, id, Number(c.req.query("limit") ?? 20) || 20) });
  });

  sub.get("/consent-log", async (c) => c.json({ events: await connections.events(c.get("user").caller) }));

  app.route("/app/api", sub as unknown as Hono<{ Variables: { caller: string } }>);
}
