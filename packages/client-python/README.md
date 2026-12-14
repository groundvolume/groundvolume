# groundvolume (Python)

Python client for the [Groundvolume](../../README.md) data API. Standard library only, Python 3.9+. Licence: Apache-2.0.

```python
from groundvolume import Groundvolume

gv = Groundvolume(api_key="gvk_...", base_url="https://groundvolume.example.com")  # YOUR server

site = gv.sites.list()[0]
for win in gv.sites.quick_wins(site["id"]):          # queries on page one or two, with the ranking page
    print(win["query"], win["page"], win["upside"])
for s in gv.sites.suggestions(site["id"]):           # evidence-backed, most worth looking at first
    print(s["priority"], s["suggestion"])
for q in gv.sites.all_queries(site["id"], min_impressions=50):
    print(q["query"], q["impressions"])
```

Everything is read-only. Create a data key in the dashboard under AI connect and give it only what your tool needs. Every figure carries a label, and impressions are never search volume.

- Repeat calls send `If-None-Match`, so unchanged data costs a 304.
- A 429 is retried (default twice) after the `Retry-After` the server asks for.
- Errors are `GroundvolumeError` with `status`, `code` and `retry_after_seconds`.

## Webhooks

```python
from groundvolume import verify_webhook

# use the RAW request body, exactly as received
ok = verify_webhook(secret=GV_WEBHOOK_SECRET, body=request.get_data(), signature=request.headers.get("X-Groundvolume-Signature"))
```

Full reference: `/docs` on your Groundvolume server.

## Tests

```sh
python -m unittest discover -s tests
```
