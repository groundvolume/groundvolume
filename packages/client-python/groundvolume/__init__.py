# SPDX-FileCopyrightText: 2026 Groundvolume contributors
# SPDX-License-Identifier: Apache-2.0
"""Client for the Groundvolume data API.

Read-only access to your own search data, measured keyword volumes, reports and
suggestions. Standard library only (Python 3.9+).

    from groundvolume import Groundvolume

    gv = Groundvolume(api_key="gvk_...", base_url="https://groundvolume.example.com")  # YOUR server
    site = gv.sites.list()[0]
    for win in gv.sites.quick_wins(site["id"]):
        print(win["query"], win["page"])

Every figure carries a label, and impressions are never search volume.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, Iterator, List, Optional

__all__ = ["Groundvolume", "GroundvolumeError", "verify_webhook"]
__version__ = "0.1.0"


class GroundvolumeError(Exception):
    """An API error. `status` is 0 when the server could not be reached."""

    def __init__(self, message: str, status: int, code: str, retry_after_seconds: Optional[int] = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.retry_after_seconds = retry_after_seconds


def verify_webhook(secret: str, body: "str | bytes", signature: Optional[str], tolerance_seconds: int = 300, now: Optional[Callable[[], float]] = None) -> bool:
    """True only for a genuine, recent webhook delivery. Pass the RAW request body, exactly as received."""
    m = re.fullmatch(r"t=(\d+),v1=([0-9a-f]{64})", signature or "")
    if not m:
        return False
    t = int(m.group(1))
    if abs((now() if now else time.time()) - t) > tolerance_seconds:
        return False
    raw = body.encode("utf-8") if isinstance(body, str) else body
    expected = hmac.new(secret.encode("utf-8"), f"{t}.".encode("utf-8") + raw, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, m.group(2))


class _Resource:
    def __init__(self, client: "Groundvolume"):
        self._c = client


class _Sites(_Resource):
    def list(self) -> List[Dict[str, Any]]:
        return self._c._json("/v1/sites")["sites"]

    def queries(self, site_id: int, *, min_impressions: Optional[int] = None, position_min: Optional[float] = None, position_max: Optional[float] = None,
                q: Optional[str] = None, sort: Optional[str] = None, order: Optional[str] = None, limit: Optional[int] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        return self._c._json(f"/v1/sites/{int(site_id)}/queries", dict(min_impressions=min_impressions, position_min=position_min, position_max=position_max, q=q, sort=sort, order=order, limit=limit, cursor=cursor))

    def all_queries(self, site_id: int, **filters: Any) -> Iterator[Dict[str, Any]]:
        """Every matching query, fetched page by page."""
        filters.pop("cursor", None)
        cursor: Optional[str] = None
        while True:
            page = self.queries(site_id, cursor=cursor, **filters)
            yield from page["queries"]
            cursor = page.get("next_cursor")
            if not cursor:
                return

    def queries_csv(self, site_id: int, **filters: Any) -> str:
        return self._c._text(f"/v1/sites/{int(site_id)}/queries", dict(filters, format="csv"))

    def pages(self, site_id: int, *, min_impressions: Optional[int] = None, q: Optional[str] = None, sort: Optional[str] = None, limit: Optional[int] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        return self._c._json(f"/v1/sites/{int(site_id)}/pages", dict(min_impressions=min_impressions, q=q, sort=sort, limit=limit, cursor=cursor))

    def quick_wins(self, site_id: int, *, limit: Optional[int] = None, min_impressions: Optional[int] = None) -> List[Dict[str, Any]]:
        return self._c._json(f"/v1/sites/{int(site_id)}/quick-wins", dict(limit=limit, min_impressions=min_impressions))["quick_wins"]

    def report(self, site_id: int) -> Dict[str, Any]:
        return self._c._json(f"/v1/sites/{int(site_id)}/report")

    def report_markdown(self, site_id: int) -> str:
        return self._c._text(f"/v1/sites/{int(site_id)}/report", dict(format="md"))

    def suggestions(self, site_id: int, *, min_priority: Optional[int] = None) -> List[Dict[str, Any]]:
        return self._c._json(f"/v1/sites/{int(site_id)}/suggestions", dict(min_priority=min_priority))["suggestions"]


class _Projects(_Resource):
    def list(self) -> List[Dict[str, Any]]:
        return self._c._json("/v1/projects")["projects"]

    def opportunities(self, project_id: int, *, limit: Optional[int] = None, min_relevance: Optional[float] = None, intent: Optional[str] = None) -> List[Dict[str, Any]]:
        return self._c._json(f"/v1/projects/{int(project_id)}/opportunities", dict(limit=limit, min_relevance=min_relevance, intent=intent))["opportunities"]

    def ai_visibility(self, project_id: int, *, days: Optional[int] = None) -> Dict[str, Any]:
        return self._c._json(f"/v1/projects/{int(project_id)}/ai-visibility", dict(days=days))


class _Keywords(_Resource):
    def get(self, keywords: List[str], *, location_code: Optional[int] = None, language_code: Optional[str] = None) -> Dict[str, Any]:
        """Cached volumes and your own site's signals. Free: this never buys a volume."""
        return self._c._json("/v1/keywords", dict(keyword=list(keywords), location_code=location_code, language_code=language_code))


class Groundvolume:
    def __init__(self, api_key: str, base_url: str, timeout: float = 30.0, max_retries: int = 2,
                 opener: Optional[Callable[..., Any]] = None, sleep: Callable[[float], None] = time.sleep):
        if not api_key:
            raise ValueError("api_key is required")
        if not base_url:
            raise ValueError("base_url is required: the address of your own Groundvolume server")
        self._key = api_key
        self._base = base_url.rstrip("/")
        self._timeout = timeout
        self._max_retries = max_retries
        self._open = opener or urllib.request.urlopen
        self._sleep = sleep
        self._etags: Dict[str, tuple] = {}
        self.sites = _Sites(self)
        self.projects = _Projects(self)
        self.keywords = _Keywords(self)

    def _url(self, path: str, query: Optional[Dict[str, Any]]) -> str:
        pairs: List[tuple] = []
        for k, v in (query or {}).items():
            if v is None:
                continue
            for x in (v if isinstance(v, list) else [v]):
                pairs.append((k, str(x)))
        qs = urllib.parse.urlencode(pairs)
        return f"{self._base}{path}" + (f"?{qs}" if qs else "")

    def _request(self, url: str, use_cache: bool) -> tuple:
        for attempt in range(self._max_retries + 1):
            headers = {"Authorization": f"Bearer {self._key}", "Accept": "application/json, text/csv, text/markdown", "User-Agent": f"groundvolume-python/{__version__}"}
            cached = self._etags.get(url) if use_cache else None
            if cached:
                headers["If-None-Match"] = cached[0]
            req = urllib.request.Request(url, headers=headers, method="GET")
            try:
                with self._open(req, timeout=self._timeout) as res:
                    return res.status, res.read().decode("utf-8"), res.headers.get("ETag")
            except urllib.error.HTTPError as e:
                if e.code == 304 and cached:
                    return 304, cached[1], cached[0]
                retry = e.headers.get("Retry-After") if e.headers else None
                if e.code == 429 and attempt < self._max_retries:
                    self._sleep(min(max(int(retry or 1), 1), 60))
                    continue
                code, message = "error", f"HTTP {e.code}"
                try:
                    j = json.loads(e.read().decode("utf-8"))
                    code = j.get("error", code)
                    message = j.get("message") or j.get("error") or message
                except Exception:
                    pass
                raise GroundvolumeError(message, e.code, code, int(retry) if retry and retry.isdigit() else None) from None
            except (urllib.error.URLError, OSError) as e:
                raise GroundvolumeError(f"could not reach Groundvolume: {e}", 0, "network_error") from None
        raise GroundvolumeError("too many retries", 429, "rate_limited")

    def _json(self, path: str, query: Optional[Dict[str, Any]] = None) -> Any:
        url = self._url(path, query)
        status, body, etag = self._request(url, use_cache=True)
        data = json.loads(body)
        if etag and status != 304:
            self._etags[url] = (etag, body)
        return data

    def _text(self, path: str, query: Optional[Dict[str, Any]] = None) -> str:
        return self._request(self._url(path, query), use_cache=False)[1]
