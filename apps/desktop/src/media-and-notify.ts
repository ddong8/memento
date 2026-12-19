import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import { fetchWithSafeRedirects, type DnsLookupFn } from "./url-safety";

export const DEFAULT_FETCH_TEXT_TIMEOUT_MS = 15_000;
export const DEFAULT_FETCH_TEXT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Convert a Node Readable stream (e.g. fs.createReadStream for local media) into a backpressure-aware
 * Web ReadableStream. Uses Readable.toWeb when available so Chromium pulls chunks on demand and destroys
 * the underlying fd cleanly on cancel/seek without unbounded buffering or "controller is already closed" errors.
 */
export function nodeReadableToWebStream(stream: Readable): ReadableStream<Uint8Array> {
  const web = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
  let pullReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let closed = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // Delegate pull-by-pull through the Readable.toWeb reader with safe state tracking
      try {
        if (!pullReader) {
          pullReader = web.getReader();
        }
        const { done, value } = await pullReader.read();
        if (done) {
          closed = true;
          try {
            controller.close();
          } catch (closeErr) {
            logDesktopDiagIfUnexpected("media.stream_close", closeErr, undefined, { extraExpectedCodes: ["ERR_INVALID_STATE"] });
          }
          return;
        }
        if (!closed && value) {
          controller.enqueue(value instanceof Uint8Array ? value : new Uint8Array(value));
        }
      } catch (err) {
        if (!closed) {
          closed = true;
          try {
            controller.error(err);
          } catch (ctrlErr) {
            logDesktopDiagIfUnexpected("media.stream_error", ctrlErr, undefined, { extraExpectedCodes: ["ERR_INVALID_STATE"] });
          }
        }
      }
    },
    async cancel(reason) {
      closed = true;
      try {
        if (pullReader) {
          await pullReader.cancel(reason);
        } else {
          await web.cancel(reason);
        }
      } catch (cancelErr) {
        logDesktopDiagIfUnexpected("media.stream_cancel", cancelErr);
      }
      if (!stream.destroyed) {
        stream.destroy();
      }
    },
  });
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Fetch remote text with strict SSRF protection (http/https only, blocks private/loopback/metadata IPs,
 * dangerous ports, DNS rebinding to internal IPs, and redirect hops to disallowed targets), timeout, and byte ceiling
 * so renderer IPC calls (`net:fetch-text`) cannot reach internal services, hang indefinitely, or OOM the main process.
 */
export async function fetchTextWithLimits(
  targetUrl: string,
  fetchImpl: FetchLike,
  opts: {
    timeoutMs?: number;
    maxBytes?: number;
    trustedOrigins?: readonly string[];
    dnsLookup?: DnsLookupFn;
  } = {},
): Promise<{ content?: string; error?: string }> {
  if (typeof targetUrl !== "string" || !/^https?:\/\//i.test(targetUrl.trim())) {
    return { error: "Invalid URL" };
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TEXT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_FETCH_TEXT_MAX_BYTES;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();

  try {
    const fetched = await fetchWithSafeRedirects(
      targetUrl.trim(),
      fetchImpl,
      {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
          Accept: "text/markdown, text/plain, text/html, */*",
        },
        signal: ctrl.signal,
      },
      {
        mode: "public-only",
        trustedOrigins: opts.trustedOrigins,
        dnsLookup: opts.dnsLookup,
      },
    );
    if (!fetched.ok) {
      return { error: fetched.error };
    }
    const res = fetched.response;
    if (!res.ok) {
      return { error: `HTTP ${res.status}` };
    }
    const contentLengthHeader = res.headers.get("content-length");
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        try {
          await res.body?.cancel();
        } catch (cancelErr) {
          logDesktopDiagIfUnexpected("media.fetch_text_cancel_oversize", cancelErr);
        }
        return { error: `响应内容超过大小上限（${Math.round(maxBytes / (1024 * 1024))}MB）` };
      }
    }

    if (!res.body) {
      const content = await res.text();
      if (Buffer.byteLength(content, "utf8") > maxBytes) {
        return { error: `响应内容超过大小上限（${Math.round(maxBytes / (1024 * 1024))}MB）` };
      }
      return { content };
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          ctrl.abort();
          return { error: `响应内容超过大小上限（${Math.round(maxBytes / (1024 * 1024))}MB）` };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    return { content: merged.toString("utf8") };
  } catch (err: unknown) {
    if (ctrl.signal.aborted) {
      const reason = ctrl.signal.reason;
      return { error: reason instanceof Error ? reason.message : `请求超时（${Math.round(timeoutMs / 1000)}s）` };
    }
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export type ExecFileDispatch = (
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide?: boolean },
  callback: (err: Error | null) => void,
) => unknown;

/**
 * OS CLI notification fallback using argument arrays via execFile (never shell string interpolation).
 */
export function dispatchPlatformNotificationFallback(
  platform: NodeJS.Platform,
  title: string,
  body: string,
  execFileFn: ExecFileDispatch = (file, args, options, cb) => execFile(file, args, options, (err) => cb(err)),
): boolean {
  const cleanTitle = (title || "Memento · AI 执事").replace(/[\r\n]+/g, " ");
  const cleanBody = (body || "").replace(/[\r\n]+/g, " ");
  try {
    if (platform === "darwin") {
      execFileFn(
        "osascript",
        [
          "-e",
          "on run argv",
          "-e",
          'display notification (item 1 of argv) with title (item 2 of argv) sound name "default"',
          "-e",
          "end run",
          cleanBody,
          cleanTitle,
        ],
        { timeout: 5_000 },
        () => {},
      );
      return true;
    }
    if (platform === "linux") {
      execFileFn("notify-send", ["--", cleanTitle, cleanBody], { timeout: 5_000 }, () => {});
      return true;
    }
  } catch (err) {
    logDesktopDiagIfUnexpected("notify.platform_cli_fallback", err, { platform });
  }
  return false;
}
