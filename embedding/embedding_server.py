"""Standalone embedding HTTP server for self-hosted BGE-M3.

The Docker image (embedding/Dockerfile) and the native host service
(scripts/install/embedding-host.mts) both run this file.

Usage:
  python embedding/embedding_server.py [--host 127.0.0.1] [--port 8002] [--model BAAI/bge-m3]

Provides two endpoints:
  GET  /health
  POST /embed  {"texts": ["hello", "world"]}  ->  {"embeddings": [[...], [...]]}
"""

from __future__ import annotations

import argparse
import hmac
import json
import logging
import os
import signal
import socket
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer

# A search query (one short text) used to wait behind whole ingest batches
# (10 chunks x 2000 chars, ~25 s on CPU). Now bulk requests are encoded a few
# texts at a time and a short request goes ahead of the next slice, so a
# query waits for at most one slice. Encoding stays one-at-a-time: parallel
# encodes on CPU only fight over the same cores.
URGENT_MAX_TEXTS = 2
URGENT_MAX_CHARS = 2000
DEFAULT_BULK_SLICE_CPU = 4
DEFAULT_BULK_SLICE_GPU = 16
BULK_SLICE = DEFAULT_BULK_SLICE_CPU

# BGE-M3 supports up to 8192 tokens. Roughly cap text at 32000 chars (~8k tokens).
MAX_TEXT_CHARS = 32000

DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024  # 4 MiB
DEFAULT_MAX_TEXTS = 256
DEFAULT_MAX_QUEUE = 64
DEFAULT_MAX_WORKERS = 64
DEFAULT_REQUEST_TIMEOUT_SEC = 30.0


class QueueFullError(RuntimeError):
    """Raised when pending embed requests exceed the configured queue cap."""


def _int_env(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(minimum, int(raw))
    except ValueError:
        return default


def _float_env(name: str, default: float, minimum: float = 0.5) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(minimum, float(raw))
    except ValueError:
        return default


def max_body_bytes() -> int:
    return _int_env("MEMENTO_EMBEDDING_MAX_BODY_BYTES", DEFAULT_MAX_BODY_BYTES, 1024)


def max_texts_per_request() -> int:
    return _int_env("MEMENTO_EMBEDDING_MAX_TEXTS", DEFAULT_MAX_TEXTS, 1)


def max_queue_depth() -> int:
    return _int_env("MEMENTO_EMBEDDING_MAX_QUEUE", DEFAULT_MAX_QUEUE, 1)


def max_worker_threads() -> int:
    return _int_env("MEMENTO_EMBEDDING_MAX_WORKERS", DEFAULT_MAX_WORKERS, 2)


def request_socket_timeout() -> float:
    return _float_env("MEMENTO_EMBEDDING_SOCKET_TIMEOUT", DEFAULT_REQUEST_TIMEOUT_SEC, 0.5)


def bulk_slice() -> int:
    raw = os.environ.get("MEMENTO_EMBEDDING_BULK_SLICE", "").strip()
    if raw:
        try:
            return max(1, int(raw))
        except ValueError:
            pass
    forced = os.environ.get("MEMENTO_EMBEDDING_DEVICE", "").strip().lower()
    active_dev = _device if _device else forced
    if active_dev in ("cuda", "mps"):
        return DEFAULT_BULK_SLICE_GPU
    return DEFAULT_BULK_SLICE_CPU


def auth_token() -> str:
    return os.environ.get("MEMENTO_EMBEDDING_AUTH_TOKEN", "").strip()


class _Gate:
    """One encode at a time; urgent callers go before waiting bulk slices."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._busy = False
        self._urgent_waiting = 0

    @contextmanager
    def hold(self, urgent: bool):
        with self._cond:
            if urgent:
                self._urgent_waiting += 1
            try:
                while self._busy or (not urgent and self._urgent_waiting):
                    self._cond.wait()
            finally:
                if urgent:
                    self._urgent_waiting -= 1
            self._busy = True
        try:
            yield
        finally:
            with self._cond:
                self._busy = False
                self._cond.notify_all()


class _Turns:
    """First come, first served across bulk requests: a bulk request keeps its
    turn for all of its slices (so concurrent ingest batches finish one after
    another, as before, instead of all crawling along together and timing
    out), while urgent requests still slip in between slices via _Gate."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._next_ticket = 0
        self._serving = 0

    @contextmanager
    def turn(self):
        with self._cond:
            ticket = self._next_ticket
            self._next_ticket += 1
            while ticket != self._serving:
                self._cond.wait()
        try:
            yield
        finally:
            with self._cond:
                self._serving += 1
                self._cond.notify_all()


class _InflightLimiter:
    """Bounds concurrent + queued embed requests so traffic spikes return 503 instead of OOM."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._inflight = 0

    @contextmanager
    def acquire(self, limit: int | None = None):
        cap = limit if limit is not None else max_queue_depth()
        with self._lock:
            if self._inflight >= cap:
                raise QueueFullError("embedding queue is full")
            self._inflight += 1
        try:
            yield
        finally:
            with self._lock:
                self._inflight -= 1


_gate = _Gate()
_turns = _Turns()
_inflight = _InflightLimiter()
_shutting_down = threading.Event()


def is_urgent(texts: list[str]) -> bool:
    return len(texts) <= URGENT_MAX_TEXTS and sum(len(t) for t in texts) <= URGENT_MAX_CHARS


def _encode_slices(texts: list[str], step: int, urgent: bool) -> list[list[float]]:
    if _model is None:
        raise RuntimeError("embedding model is not loaded")
    out: list[list[float]] = []
    for i in range(0, len(texts), step):
        with _gate.hold(urgent):
            vectors = _model.encode(texts[i:i + step], normalize_embeddings=True, show_progress_bar=False)
        out.extend(v.tolist() if hasattr(v, "tolist") else list(v) for v in vectors)
    return out


def encode(texts: list[str]) -> list[list[float]]:
    if is_urgent(texts):
        return _encode_slices(texts, len(texts), urgent=True)
    with _turns.turn():
        return _encode_slices(texts, bulk_slice(), urgent=False)


class BoundedThreadingHTTPServer(HTTPServer):
    """HTTPServer backed by a bounded worker pool so connection bursts never spawn unbounded threads."""

    allow_reuse_address = True
    request_queue_size = 128

    def __init__(self, server_address, RequestHandlerClass, max_workers: int | None = None):
        self.max_workers = max(2, max_workers if max_workers is not None else max_worker_threads())
        self._worker_slots = threading.BoundedSemaphore(self.max_workers)
        self._pool = ThreadPoolExecutor(max_workers=self.max_workers, thread_name_prefix="embed-worker")
        super().__init__(server_address, RequestHandlerClass)

    def _run_request(self, request, client_address):
        try:
            self.finish_request(request, client_address)
        except Exception:
            self.handle_error(request, client_address)
        finally:
            try:
                self.shutdown_request(request)
            finally:
                self._worker_slots.release()

    def process_request(self, request, client_address):
        if not self._worker_slots.acquire(blocking=False):
            try:
                request.sendall(
                    b"HTTP/1.1 503 Service Unavailable\r\n"
                    b"Content-Type: application/json\r\n"
                    b"Content-Length: 31\r\n"
                    b"Connection: close\r\n\r\n"
                    b'{"error":"server worker busy"}'
                )
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            self._pool.submit(self._run_request, request, client_address)
        except RuntimeError:
            self._worker_slots.release()
            self.shutdown_request(request)

    def server_close(self):
        super().server_close()
        self._pool.shutdown(wait=False, cancel_futures=True)


class DualStackHTTPServer(BoundedThreadingHTTPServer):
    """Listen on both IPv4 and IPv6 when binding `::`."""

    address_family = socket.AF_INET6

    def server_bind(self):
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


class IPv4HTTPServer(BoundedThreadingHTTPServer):
    pass


def create_server(host: str, port: int, max_workers: int | None = None) -> BoundedThreadingHTTPServer:
    if ":" in host:
        return DualStackHTTPServer((host, port), Handler, max_workers=max_workers)
    return IPv4HTTPServer((host, port), Handler, max_workers=max_workers)


logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
logger = logging.getLogger("embedding_server")

_model = None
_device = ""


def _load_model(model_name: str):
    global _model, _device
    import torch
    forced = os.environ.get("MEMENTO_EMBEDDING_DEVICE", "").strip().lower()
    if forced in ("cpu", "cuda", "mps"):
        device = forced
    elif torch.cuda.is_available():
        device = "cuda"
    else:
        device = "cpu"
    _device = device
    logger.info("Loading %s on %s (bulk_slice=%d) ...", model_name, device, bulk_slice())
    from sentence_transformers import SentenceTransformer
    _model = SentenceTransformer(model_name, device=device)
    logger.info("Model loaded: %s (dim=%d, device=%s)", model_name, _model.get_sentence_embedding_dimension(), device)


def _is_authorized(header_value: str | None) -> bool:
    expected = auth_token()
    if not expected:
        return True
    if not header_value:
        return False
    prefix = "Bearer "
    if not header_value.startswith(prefix):
        return False
    provided = header_value[len(prefix):].strip()
    return hmac.compare_digest(provided, expected)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        self.timeout = request_socket_timeout()
        super().setup()

    def do_POST(self):
        if self.path != "/embed":
            self._json_response({"error": "not found"}, status=404, force_close=True)
            return
        if _shutting_down.is_set():
            self._json_response({"error": "server shutting down"}, status=503, force_close=True)
            return
        if not _is_authorized(self.headers.get("Authorization")):
            self._json_response({"error": "unauthorized"}, status=401, force_close=True)
            return

        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length) if raw_length is not None else -1
        except ValueError:
            self._json_response({"error": "invalid content-length"}, status=400, force_close=True)
            return
        if length < 0:
            self._json_response({"error": "content-length required"}, status=411, force_close=True)
            return
        limit_bytes = max_body_bytes()
        if length > limit_bytes:
            self._json_response({"error": "payload too large"}, status=413, force_close=True)
            return

        try:
            raw_body = self.rfile.read(length)
            body = json.loads(raw_body)
        except Exception:
            self._json_response({"error": "invalid json body"}, status=400, force_close=True)
            return

        if not isinstance(body, dict):
            self._json_response({"error": "body must be a JSON object"}, status=400)
            return

        texts = body.get("texts", [])
        if not isinstance(texts, list):
            self._json_response({"error": "texts must be a list"}, status=400)
            return
        if not texts:
            self._json_response({"embeddings": []})
            return
        if len(texts) > max_texts_per_request():
            self._json_response({"error": "too many texts"}, status=400)
            return
        if any(t is not None and not isinstance(t, str) for t in texts):
            self._json_response({"error": "each text must be a string"}, status=400)
            return

        # Defensive: clip oversized inputs to avoid tokenizer / MPS crashes
        clipped = [(t or "")[:MAX_TEXT_CHARS] for t in texts]

        try:
            with _inflight.acquire():
                embeddings = encode(clipped)
            self._json_response({"embeddings": embeddings})
        except QueueFullError:
            self._json_response({"error": "embedding queue full"}, status=503)
        except Exception as exc:
            logger.exception("Embedding request failed: %s", exc)
            self._json_response({"error": "internal server error"}, status=500, force_close=True)

    def do_GET(self):
        if self.path == "/health":
            draining = _shutting_down.is_set()
            status = 503 if draining else 200
            self._json_response(
                {"status": "draining" if draining else "ok", "model": _model is not None},
                status=status,
                force_close=draining,
            )
        else:
            self._json_response({"error": "not found"}, status=404)

    def _json_response(self, data, status: int = 200, force_close: bool = False):
        body = json.dumps(data).encode("utf-8")
        want_close = force_close or _shutting_down.is_set() or (
            self.headers.get("Connection", "").strip().lower() == "close"
        )
        if want_close:
            self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        if want_close:
            self.send_header("Connection", "close")
        else:
            self.send_header("Connection", "keep-alive")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        logger.info(format, *args)


def install_signal_handlers(server: BoundedThreadingHTTPServer) -> None:
    def _handle_stop(signum, _frame):
        if _shutting_down.is_set():
            return
        _shutting_down.set()
        logger.info("Received signal %s, shutting down embedding server gracefully...", signum)
        threading.Thread(target=server.shutdown, daemon=True).start()

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _handle_stop)
        except ValueError:
            # Raised when called outside the main thread (e.g. unit tests)
            pass


def main():
    parser = argparse.ArgumentParser(description="Embedding HTTP Server")
    parser.add_argument(
        "--host",
        default=os.environ.get("MEMENTO_EMBEDDING_HOST", "127.0.0.1"),
        help="Bind host (defaults to 127.0.0.1; Docker image sets MEMENTO_EMBEDDING_HOST=::)",
    )
    parser.add_argument("--port", type=int, default=int(os.environ.get("MEMENTO_EMBEDDING_PORT", "8002")))
    parser.add_argument("--model", default=os.environ.get("MEMENTO_EMBEDDING_MODEL_NAME", "BAAI/bge-m3"))
    args = parser.parse_args()

    _load_model(args.model)

    server = create_server(args.host, args.port)
    install_signal_handlers(server)
    logger.info("Embedding server running on %s:%d", args.host, args.port)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        logger.info("Embedding server stopped")


if __name__ == "__main__":
    main()
