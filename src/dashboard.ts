// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import type { Hono } from "hono";

const file = (name: string) => readFileSync(new URL(`./dashboard/${name}`, import.meta.url), "utf8");

// Strict policy: only this origin's files run, nothing can frame the page, and the sign-in token never leaks through a Referer.
const SECURITY = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-cache",
};

/** Serves the dashboard (a static single page that talks to /app/api). Files are read once at start. */
export function registerDashboard(app: Hono<{ Variables: { caller: string } }>): void {
  const assets = {
    html: file("index.html"),
    js: file("app.js"),
    css: file("style.css"),
  };
  app.get("/app", (c) => c.html(assets.html, 200, SECURITY));
  app.get("/app/", (c) => c.html(assets.html, 200, SECURITY));
  app.get("/app/app.js", (c) => c.body(assets.js, 200, { ...SECURITY, "Content-Type": "text/javascript; charset=utf-8" }));
  app.get("/app/style.css", (c) => c.body(assets.css, 200, { ...SECURITY, "Content-Type": "text/css; charset=utf-8" }));
}
