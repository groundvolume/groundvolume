<!--
SPDX-FileCopyrightText: 2026 Groundvolume contributors
SPDX-License-Identifier: CC-BY-4.0
-->
# n8n, Zapier, Make and other no-code tools

Groundvolume needs no special node: the data API is plain HTTPS and JSON, so any tool with an "HTTP request" step works, and webhooks work with any "Webhook" trigger.

## Pull data on a schedule

1. Create a data key (dashboard > AI connect > Data API keys) with the scopes the workflow needs. Limit it to one site if you can.
2. Add an **HTTP Request** step:
   - Method: `GET`
   - URL: `https://YOUR-HOST/v1/sites/<id>/suggestions?min_priority=3`
   - Header: `Authorization: Bearer gvk_...` (store the key as a credential, not in the workflow text)
3. Each item in `suggestions` is one row: `type`, `priority`, `target.page`, `target.query`, `suggestion`, `evidence`. Send them to Slack, email, Notion, a sheet or a ticket.

Useful endpoints: `/v1/sites/<id>/quick-wins`, `/v1/sites/<id>/report?format=md`, `/v1/projects/<id>/ai-visibility`. Add `format=csv` to list endpoints for a spreadsheet file.

## React when a site syncs

1. Add a **Webhook** trigger and copy its URL.
2. In Groundvolume (AI connect > Webhooks) create a webhook with that URL. Keep the signing secret.
3. Click **Send test**. The trigger should receive a `ping`.
4. After each sync you receive `site.synced`. Then run the HTTP Request step above to read what you need.

If your platform can run code, verify `X-Groundvolume-Signature` (see `/docs`) before acting. If it cannot, treat the notice as a hint only and read the data from the API, which is authenticated.

## Limits to design around

- 60 requests a minute per key; a `429` includes `Retry-After`.
- Responses carry an `ETag`; send it as `If-None-Match` and an unchanged result costs a `304`.
- Everything is read-only. Groundvolume never changes a site and never spends money through these endpoints.
