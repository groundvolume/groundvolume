# @groundvolume/client

JavaScript / TypeScript client for the [Groundvolume](../../README.md) data API. No dependencies; runs on Node 18+, Deno, Bun and in browsers. Licence: Apache-2.0.

```ts
import { Groundvolume } from "@groundvolume/client";

const gv = new Groundvolume({ apiKey: process.env.GV_KEY!, baseUrl: "https://groundvolume.example.com" }); // YOUR server

const [site] = await gv.sites.list();
const wins = await gv.sites.quickWins(site.id);            // queries on page one or two, with the ranking page
const suggestions = await gv.sites.suggestions(site.id);    // evidence-backed, most worth looking at first
for await (const q of gv.sites.allQueries(site.id, { minImpressions: 50 })) console.log(q.query, q.page);
```

Everything is read-only. A data key (`gvk_...`) is created in the dashboard under AI connect; it can be limited to the things your tool needs. Every figure carries a label, and impressions are never search volume.

- Repeat calls send `If-None-Match`, so unchanged data costs a 304.
- A 429 is retried (default twice) after the `Retry-After` the server asks for.
- Errors are `GroundvolumeError` with `status`, `code` and `retryAfterSeconds`.

## Webhooks

```ts
// Express-style handler: use the RAW body, exactly as received
const ok = await Groundvolume.verifyWebhook({ secret: process.env.GV_WEBHOOK_SECRET!, body: rawBody, signature: req.headers["x-groundvolume-signature"] as string });
if (!ok) return res.status(400).end();
```

Full reference: `/docs` on your Groundvolume server.

## Build

```sh
npm install && npm run build   # needs typescript
```
