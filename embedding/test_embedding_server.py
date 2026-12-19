"""Unit tests for embedding/embedding_server.py (runs without downloading models)."""

from __future__ import annotations

import http.client
import json
import os
import threading
import time
import unittest
from unittest import mock

import embedding_server as srv


class _FakeModel:
    def __init__(self, delay: float = 0.0):
        self.delay = delay

    def encode(self, texts, normalize_embeddings=True, show_progress_bar=False):
        if self.delay:
            time.sleep(self.delay)
        return [[float(len(t)), 1.0] for t in texts]


class EmbeddingServerTests(unittest.TestCase):
    def setUp(self) -> None:
        srv._shutting_down.clear()
        srv._model = _FakeModel()
        self.server = srv.create_server("127.0.0.1", 0)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        srv._shutting_down.clear()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)

    def _request(self, method: str, path: str, body: bytes | None = None, headers: dict[str, str] | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            hdrs = dict(headers or {})
            if body is not None and "Content-Length" not in hdrs:
                hdrs["Content-Length"] = str(len(body))
            conn.request(method, path, body=body, headers=hdrs)
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw), dict(resp.getheaders())
        finally:
            conn.close()

    def test_health_and_embed_ok(self) -> None:
        status, payload, hdrs = self._request("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"status": "ok", "model": True})
        self.assertEqual(hdrs.get("X-Content-Type-Options"), "nosniff")

        body = json.dumps({"texts": ["hi", "memento"]}).encode("utf-8")
        status, payload, _ = self._request("POST", "/embed", body=body, headers={"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"embeddings": [[2.0, 1.0], [7.0, 1.0]]})

    def test_auth_token_enforced_when_configured(self) -> None:
        with mock.patch.dict(os.environ, {"MEMENTO_EMBEDDING_AUTH_TOKEN": "super-secret-token"}):
            body = json.dumps({"texts": ["a"]}).encode("utf-8")
            status, payload, _ = self._request("POST", "/embed", body=body)
            self.assertEqual(status, 401)
            self.assertEqual(payload["error"], "unauthorized")

            status, _, _ = self._request("POST", "/embed", body=body, headers={"Authorization": "Bearer wrong"})
            self.assertEqual(status, 401)

            status, payload, _ = self._request(
                "POST", "/embed", body=body, headers={"Authorization": "Bearer super-secret-token"}
            )
            self.assertEqual(status, 200)
            self.assertEqual(payload["embeddings"], [[1.0, 1.0]])

    def test_rejects_oversized_body_and_too_many_texts(self) -> None:
        with mock.patch.dict(os.environ, {"MEMENTO_EMBEDDING_MAX_BODY_BYTES": "1024", "MEMENTO_EMBEDDING_MAX_TEXTS": "2"}):
            big = json.dumps({"texts": ["x" * 2000]}).encode("utf-8")
            status, payload, _ = self._request("POST", "/embed", body=big)
            self.assertEqual(status, 413)
            self.assertEqual(payload["error"], "payload too large")

            many = json.dumps({"texts": ["a", "b", "c"]}).encode("utf-8")
            status, payload, _ = self._request("POST", "/embed", body=many)
            self.assertEqual(status, 400)
            self.assertEqual(payload["error"], "too many texts")

    def test_queue_cap_returns_503(self) -> None:
        srv._model = _FakeModel(delay=0.25)
        with mock.patch.dict(os.environ, {"MEMENTO_EMBEDDING_MAX_QUEUE": "1"}):
            results: list[int] = []

            def worker():
                body = json.dumps({"texts": ["slow"]}).encode("utf-8")
                status, _, _ = self._request("POST", "/embed", body=body)
                results.append(status)

            t1 = threading.Thread(target=worker)
            t1.start()
            time.sleep(0.05)
            body = json.dumps({"texts": ["second"]}).encode("utf-8")
            status, payload, _ = self._request("POST", "/embed", body=body)
            t1.join(timeout=3)
            self.assertEqual(status, 503)
            self.assertEqual(payload["error"], "embedding queue full")
            self.assertEqual(results, [200])

    def test_draining_returns_503(self) -> None:
        srv._shutting_down.set()
        status, payload, _ = self._request("GET", "/health")
        self.assertEqual(status, 503)
        self.assertEqual(payload["status"], "draining")

        body = json.dumps({"texts": ["hi"]}).encode("utf-8")
        status, _, _ = self._request("POST", "/embed", body=body)
        self.assertEqual(status, 503)


if __name__ == "__main__":
    unittest.main()
