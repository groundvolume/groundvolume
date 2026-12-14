# Groundvolume for Google Sheets

An Apps Script (Apache-2.0) that pulls your own search data into a sheet through the Groundvolume data API: quick wins, suggestions and top queries. Read-only, free to run, and the key is stored in your private script properties, not in a cell.

1. In Groundvolume, create a data key (dashboard > AI connect > Data API keys). Tick `sites:read`, `search:read` and `reports:read`; limit it to one site if you like.
2. In a Google Sheet: **Extensions > Apps Script**, paste `Code.gs`, save, then reload the sheet.
3. **Groundvolume > Set up (server and key)**. Google asks you to authorise the script once.
4. **Groundvolume > Pull quick wins / suggestions / top queries**. Each fills its own sheet.

Top queries pulls up to 500 rows (the most impressions first). For more, use the API or one of the clients, which page through everything.

Status: written against the Apps Script API and syntax-checked, but not yet run in a live Sheet. Please report anything that behaves differently.
