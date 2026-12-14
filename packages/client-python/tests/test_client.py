# SPDX-FileCopyrightText: 2026 Groundvolume contributors
# SPDX-License-Identifier: Apache-2.0
import hashlib
import hmac
import json
import os
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from groundvolume import Groundvolume, GroundvolumeError, verify_webhook  # noqa: E402

STATE = {"requests": [], "hits": 0}
QUERIES = [{"query": "q%d" % i, "impressions": 100 - i, "page": None} for i in range(5)]
ETAG = '"abc"'


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _send(self, status, body, headers=None, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        STATE["requests"].append((self.path, dict(self.headers)))
        if self.headers.get("Authorization") != "Bearer gvk_good":
            return self._send(401, {"error": "invalid_api_key"})
        path, _, qs = self.path.partition("?")
        if path == "/v1/sites":
            if self.headers.get("If-None-Match") == ETAG:
                return self._send(304, b"", {"ETag": ETAG})
            return self._send(200, {"sites": [{"id": 1, "site": "sc-domain:a.example.com"}]}, {"ETag": ETAG})
        if path == "/v1/sites/1/queries":
            params = dict(p.split("=") for p in qs.split("&") if p)
            if params.get("format") == "csv":
                return self._send(200, b"query,impressions\r\nq0,100\r\n", ctype="text/csv")
            start = int(params.get("cursor", "0"))
            limit = int(params.get("limit", "2"))
            rows = QUERIES[start:start + limit]
            nxt = str(start + limit) if start + limit < len(QUERIES) else None
            return self._send(200, {"queries": rows, "next_cursor": nxt})
        if path == "/v1/rate":
            STATE["hits"] += 1
            if STATE["hits"] == 1:
                return self._send(429, {"error": "rate_limited", "message": "slow down"}, {"Retry-After": "1"})
            return self._send(200, {"ok": True})
        if path == "/v1/forbidden":
            return self._send(403, {"error": "insufficient_scope", "message": "this key does not have the ai:read scope"})
        return self._send(404, {"error": "not_found"})


class ClientTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.base = "http://127.0.0.1:%d" % cls.port

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def client(self, key="gvk_good", **kw):
        return Groundvolume(api_key=key, base_url=self.base, sleep=lambda s: None, **kw)

    def test_lists_sites_and_uses_etag_on_repeat(self):
        gv = self.client()
        first = gv.sites.list()
        second = gv.sites.list()
        self.assertEqual(first, second)
        self.assertEqual(first[0]["site"], "sc-domain:a.example.com")
        sent = [h for p, h in STATE["requests"] if p == "/v1/sites"]
        self.assertIn("If-None-Match", sent[-1])

    def test_all_queries_walks_every_page(self):
        rows = list(self.client().sites.all_queries(1, limit=2))
        self.assertEqual([r["query"] for r in rows], ["q0", "q1", "q2", "q3", "q4"])

    def test_csv_and_errors(self):
        self.assertTrue(self.client().sites.queries_csv(1).startswith("query,impressions"))
        with self.assertRaises(GroundvolumeError) as ctx:
            self.client(key="gvk_bad").sites.list()
        self.assertEqual((ctx.exception.status, ctx.exception.code), (401, "invalid_api_key"))
        with self.assertRaises(GroundvolumeError) as ctx:
            self.client()._json("/v1/forbidden")
        self.assertEqual((ctx.exception.status, ctx.exception.code), (403, "insufficient_scope"))
        self.assertIn("ai:read", str(ctx.exception))

    def test_retries_429(self):
        STATE["hits"] = 0
        self.assertEqual(self.client()._json("/v1/rate"), {"ok": True})
        self.assertEqual(STATE["hits"], 2)
        STATE["hits"] = 0
        with self.assertRaises(GroundvolumeError) as ctx:
            self.client(max_retries=0)._json("/v1/rate")
        self.assertEqual((ctx.exception.status, ctx.exception.retry_after_seconds), (429, 1))

    def test_network_error(self):
        gv = Groundvolume(api_key="gvk_good", base_url="http://127.0.0.1:9", timeout=2)
        with self.assertRaises(GroundvolumeError) as ctx:
            gv.sites.list()
        self.assertEqual((ctx.exception.status, ctx.exception.code), (0, "network_error"))

    def test_verify_webhook(self):
        secret, body = "whsec_test", json.dumps({"id": "evt_1"})
        t = int(time.time())

        def sig(s, ts, b):
            return "t=%d,v1=%s" % (ts, hmac.new(s.encode(), ("%d.%s" % (ts, b)).encode(), hashlib.sha256).hexdigest())

        self.assertTrue(verify_webhook(secret, body, sig(secret, t, body)))
        self.assertTrue(verify_webhook(secret, body.encode(), sig(secret, t, body)))
        self.assertFalse(verify_webhook("whsec_other", body, sig(secret, t, body)))
        self.assertFalse(verify_webhook(secret, body + " ", sig(secret, t, body)))
        self.assertFalse(verify_webhook(secret, body, sig(secret, t - 3600, body)))
        self.assertFalse(verify_webhook(secret, body, "garbage"))
        self.assertFalse(verify_webhook(secret, body, None))


if __name__ == "__main__":
    unittest.main()
