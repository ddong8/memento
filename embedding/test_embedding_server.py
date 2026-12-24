"""Unit tests for embedding/embedding_server.py (runs without downloading models)."""

from __future__ import annotations

import http.client
import json
import os
import socket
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

    def test_bulk_slice_defaults_by_device_and_env_override(self) -> None:
        old_dev = srv._device
        try:
            srv._device = "cpu"
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("MEMENTO_EMBEDDING_BULK_SLICE", None)
                self.assertEqual(srv.bulk_slice(), 4)
            srv._device = "cuda"
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("MEMENTO_EMBEDDING_BULK_SLICE", None)
                self.assertEqual(srv.bulk_slice(), 16)
            srv._device = "mps"
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("MEMENTO_EMBEDDING_BULK_SLICE", None)
                self.assertEqual(srv.bulk_slice(), 16)
            with mock.patch.dict(os.environ, {"MEMENTO_EMBEDDING_BULK_SLICE": "8"}):
                self.assertEqual(srv.bulk_slice(), 8)
        finally:
            srv._device = old_dev

    def test_http11_keep_alive_reuses_single_socket_with_content_length(self) -> None:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("GET", "/health")
            r1 = conn.getresponse()
            raw1 = r1.read().decode("utf-8")
            self.assertEqual(r1.status, 200)
            self.assertEqual(r1.version, 11)
            self.assertEqual(r1.getheader("Connection"), "keep-alive")
            self.assertEqual(int(r1.getheader("Content-Length") or "0"), len(raw1.encode("utf-8")))
            sock1 = conn.sock

            body = json.dumps({"texts": ["keep", "alive"]}).encode("utf-8")
            conn.request("POST", "/embed", body=body, headers={"Content-Type": "application/json", "Content-Length": str(len(body))})
            r2 = conn.getresponse()
            raw2 = r2.read().decode("utf-8")
            self.assertEqual(r2.status, 200)
            self.assertEqual(r2.version, 11)
            self.assertIs(conn.sock, sock1)
            self.assertEqual(json.loads(raw2), {"embeddings": [[4.0, 1.0], [5.0, 1.0]]})
        finally:
            conn.close()

    def test_socket_timeout_and_bounded_worker_pool(self) -> None:
        self.assertEqual(srv.request_socket_timeout(), 30.0)
        with mock.patch.dict(os.environ, {"MEMENTO_EMBEDDING_SOCKET_TIMEOUT": "12.5"}):
            self.assertEqual(srv.request_socket_timeout(), 12.5)
        self.assertEqual(srv.shutdown_grace_seconds(), 8.0)
        with mock.patch.dict(os.environ, {"MEMENTO_EMBEDDING_SHUTDOWN_GRACE_SEC": "2.5"}):
            self.assertEqual(srv.shutdown_grace_seconds(), 2.5)
        bounded = srv.create_server("127.0.0.1", 0, max_workers=4, shutdown_grace=1.5)
        try:
            self.assertEqual(bounded.max_workers, 4)
            self.assertEqual(bounded.shutdown_grace, 1.5)
        finally:
            bounded.server_close()

    def test_shutdown_drops_idle_keep_alive_immediately(self) -> None:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("GET", "/health")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.getheader("Connection"), "keep-alive")

            # Wait briefly so the server worker loops back into idle rfile.readline()
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                busy, idle = self.server.active_connection_counts()
                if busy == 0 and idle == 1:
                    break
                time.sleep(0.02)
            self.assertEqual(self.server.active_connection_counts(), (0, 1))

            t0 = time.monotonic()
            srv._shutting_down.set()
            self.server.shutdown()
            self.server.server_close()
            self.thread.join(timeout=3)
            elapsed = time.monotonic() - t0

            self.assertLess(elapsed, 2.0, f"shutdown stalled on idle keep-alive socket ({elapsed:.2f}s)")
            self.assertEqual(self.server.active_connection_counts(), (0, 0))
        finally:
            conn.close()

    def test_shutdown_waits_for_inflight_inference_while_dropping_idle_socket(self) -> None:
        started = threading.Event()
        release = threading.Event()

        class _CoordinatedModel:
            def encode(self, texts, normalize_embeddings=True, show_progress_bar=False):
                started.set()
                release.wait(timeout=3.0)
                return [[float(len(t)), 1.0] for t in texts]

        srv._model = _CoordinatedModel()
        idle_conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        result: dict[str, object] = {}
        try:
            # Open an idle keep-alive connection first
            idle_conn.request("GET", "/health")
            r0 = idle_conn.getresponse()
            r0.read()
            self.assertEqual(r0.status, 200)

            def run_embed():
                status, payload, hdrs = self._request(
                    "POST",
                    "/embed",
                    body=json.dumps({"texts": ["inflight"]}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                )
                result["status"] = status
                result["payload"] = payload
                result["connection"] = hdrs.get("Connection")

            embed_thread = threading.Thread(target=run_embed)
            embed_thread.start()
            self.assertTrue(started.wait(timeout=2.0), "in-flight encode did not start")

            # Wait until one connection is busy and one is idle
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                if self.server.active_connection_counts() == (1, 1):
                    break
                time.sleep(0.02)
            self.assertEqual(self.server.active_connection_counts(), (1, 1))

            # Trigger shutdown in a thread so server_close() waits for in-flight inference
            srv._shutting_down.set()
            shutdown_done = threading.Event()

            def do_shutdown():
                self.server.shutdown()
                self.server.server_close()
                shutdown_done.set()

            stop_thread = threading.Thread(target=do_shutdown)
            stop_thread.start()

            # Idle keep-alive socket should drop immediately while in-flight inference stays alive
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                busy, idle = self.server.active_connection_counts()
                if busy == 1 and idle == 0:
                    break
                time.sleep(0.02)
            self.assertEqual(self.server.active_connection_counts(), (1, 0))
            self.assertFalse(shutdown_done.is_set(), "server_close returned before in-flight inference completed")

            # Let in-flight inference complete and verify clean 200 + Connection: close
            release.set()
            embed_thread.join(timeout=3)
            stop_thread.join(timeout=3)
            self.thread.join(timeout=3)

            self.assertTrue(shutdown_done.is_set())
            self.assertEqual(result.get("status"), 200)
            self.assertEqual(result.get("payload"), {"embeddings": [[8.0, 1.0]]})
            self.assertEqual(str(result.get("connection", "")).lower(), "close")
        finally:
            release.set()
            idle_conn.close()

    def test_shutdown_grace_window_caps_stalled_request(self) -> None:
        grace_server = srv.create_server("127.0.0.1", 0, shutdown_grace=0.3)
        grace_port = grace_server.server_address[1]
        grace_thread = threading.Thread(target=grace_server.serve_forever, daemon=True)
        grace_thread.start()
        raw_sock = socket.create_connection(("127.0.0.1", grace_port), timeout=5)
        try:
            # Send headers with Content-Length but withhold body so handler blocks in rfile.read()
            raw_sock.sendall(b"POST /embed HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n")
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                if grace_server.active_connection_counts()[0] == 1:
                    break
                time.sleep(0.02)
            self.assertEqual(grace_server.active_connection_counts(), (1, 0))

            t0 = time.monotonic()
            srv._shutting_down.set()
            grace_server.shutdown()
            grace_server.server_close()
            grace_thread.join(timeout=3)
            elapsed = time.monotonic() - t0

            self.assertGreaterEqual(elapsed, 0.25)
            self.assertLess(elapsed, 2.0, f"grace window failed to cap stalled request ({elapsed:.2f}s)")
        finally:
            raw_sock.close()
            grace_thread.join(timeout=1)


if __name__ == "__main__":
    unittest.main()
