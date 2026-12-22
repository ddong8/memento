import { createHmac, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import http from "node:http";

import { logDaemonDiagIfUnexpected } from "./diag-log.js";

/** The server's LAN addresses, as the heartbeat hands them out. */
export interface LanInfo {
  urls: string[];
  /** Per-device key, sent over TLS: lan-hello proves the LAN address knows it. */
  key: string;
}

type Log = (message: string) => void;

const PROBE_EVERY_MS = 5 * 60_000;

/**
 * Where this device reaches the server: on the server's LAN directly (fast, and off the small public
 * link), else through the public URL. A LAN address is only used once it proves to be this server
 * (lan-hello: the HMAC of a fresh challenge under the key the heartbeat gave over TLS), because
 * requests then carry the device token over plain HTTP. Any failure there falls back to the public URL
 * until the next probe.
 */
export class ServerRoute {
  private lan: { url: string; host: string } | null = null;
  private info: LanInfo | null = null;
  private checkedAt = 0;

  constructor(
    private publicUrl: string,
    private readonly deviceId: string,
    private readonly log: Log = () => {},
    /** Called when the route switches between the LAN and the public URL. */
    private readonly onChange: (onLan: boolean) => void = () => {},
  ) {}

  setPublicUrl(url: string): void {
    this.publicUrl = url;
  }

  get onLan(): boolean {
    return this.lan !== null;
  }

  /** Base URL for the next request, and the Host header it needs when that's a LAN address. */
  target(): { base: string; host?: string } {
    return this.lan ? { base: this.lan.url, host: this.lan.host } : { base: this.publicUrl };
  }

  /** From the heartbeat: probes when the addresses changed (else at most every five minutes). */
  async update(info: LanInfo | undefined): Promise<void> {
    if (!info?.key || !Array.isArray(info.urls) || !info.urls.length) {
      this.info = null;
      this.drop("服务器没有提供内网地址");
      return;
    }
    const changed = JSON.stringify(info) !== JSON.stringify(this.info);
    this.info = info;
    if (changed || (!this.lan && Date.now() - this.checkedAt >= PROBE_EVERY_MS)) await this.probe();
  }

  /** Tries the LAN addresses in turn; true when one answered as this server. */
  async probe(): Promise<boolean> {
    this.checkedAt = Date.now();
    const info = this.info;
    if (!info) return false;
    for (const url of info.urls) {
      if (await this.verify(url, info.key)) {
        if (this.lan?.url !== url) {
          this.lan = { url, host: new URL(this.publicUrl).host };
          this.log(`Reaching the server on the LAN (${url})`);
          this.onChange(true);
        }
        return true;
      }
    }
    this.drop("内网地址连不上或不是这台服务器");
    return false;
  }

  /** Probes again if it has been a while (called on a timer). */
  async maybeProbe(): Promise<void> {
    if (this.info && !this.lan && Date.now() - this.checkedAt >= PROBE_EVERY_MS) await this.probe();
  }

  /** Back to the public URL, after a LAN request or connection failed. */
  drop(reason: string): void {
    if (!this.lan) return;
    this.lan = null;
    this.log(`Back to the public server URL: ${reason}`);
    this.onChange(false);
  }

  private async verify(url: string, key: string): Promise<boolean> {
    const challenge = randomBytes(16).toString("hex");
    const query = `device=${encodeURIComponent(this.deviceId)}&challenge=${challenge}`;
    try {
      const res = await hostFetch(`${url}/api/ingest/lan-hello?${query}`, { timeoutMs: 1500 }, new URL(this.publicUrl).host);
      if (!res.ok) return false;
      const { proof } = (await res.json()) as { proof?: string };
      return proof === createHmac("sha256", key).update(challenge).digest("hex");
    } catch {
      return false;
    }
  }
}

/**
 * fetch() over plain HTTP with an explicit Host header, which the global fetch ignores: the LAN address
 * routes to memento by the public host name, as the public entry's requests do.
 */
export function hostFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; timeoutMs?: number; signal?: AbortSignal },
  host: string,
): Promise<Response> {
  if (init.signal?.aborted) {
    return Promise.reject(init.signal.reason instanceof Error ? init.signal.reason : new Error("LAN request aborted"));
  }
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname.replace(/^\[|\]$/g, ""),
        port: u.port || 80,
        path: `${u.pathname}${u.search}`,
        method: init.method ?? "GET",
        headers: {
          ...init.headers,
          host,
          ...(init.body !== undefined ? { "content-length": String(Buffer.byteLength(init.body)) } : {}),
        },
        timeout: init.timeoutMs ?? 20_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", (err) => {
          init.signal?.removeEventListener("abort", onAbort);
          reject(err);
        });
        res.on("end", () => {
          init.signal?.removeEventListener("abort", onAbort);
          const status = res.statusCode ?? 502;
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
          const empty = status === 204 || status === 205 || status === 304 || chunks.length === 0;
          resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers }));
        });
      },
    );
    const onAbort = () => req.destroy(init.signal?.reason instanceof Error ? init.signal.reason : new Error("LAN request aborted"));
    init.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("timeout", () => req.destroy(new Error("LAN request timed out")));
    req.on("error", (err) => {
      init.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

/**
 * Streams a plain-HTTP LAN response directly to `destPath` (via atomic `.tmp` + rename) with
 * constant memory usage, byte-limit enforcement, and activity-reset idle timeout.
 */
export function streamHostDownload(
  url: string,
  init: { headers?: Record<string, string>; idleTimeoutMs?: number; maxBytes: number; signal?: AbortSignal },
  host: string,
  destPath: string,
): Promise<number> {
  if (init.signal?.aborted) {
    return Promise.reject(init.signal.reason instanceof Error ? init.signal.reason : new Error("LAN download aborted"));
  }
  const u = new URL(url);
  const idleTimeoutMs = init.idleTimeoutMs ?? 60_000;
  const tmpPath = `${destPath}.tmp.${randomBytes(4).toString("hex")}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws: ReturnType<typeof createWriteStream> | null = null;
    const cleanupSignal = () => init.signal?.removeEventListener("abort", onAbort);
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      try {
        ws?.destroy();
      } catch (err) {
        logDaemonDiagIfUnexpected("server-route.destroyWriteStream", err);
      }
      void rm(tmpPath, { force: true }).catch(() => {});
      reject(err);
    };

    const req = http.request(
      {
        hostname: u.hostname.replace(/^\[|\]$/g, ""),
        port: u.port || 80,
        path: `${u.pathname}${u.search}`,
        method: "GET",
        headers: { ...init.headers, host },
        timeout: idleTimeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (status < 200 || status >= 300) {
          res.resume();
          fail(new Error(`HTTP ${status}`));
          return;
        }
        const lenHdr = Number(res.headers["content-length"] || 0);
        if (Number.isFinite(lenHdr) && lenHdr > init.maxBytes) {
          res.destroy();
          fail(new Error("Attachment exceeds size limit"));
          return;
        }
        ws = createWriteStream(tmpPath);
        let written = 0;
        res.on("data", (chunk: Buffer) => {
          written += chunk.length;
          if (written > init.maxBytes) {
            res.destroy();
            fail(new Error("Attachment exceeds size limit"));
            return;
          }
          if (!ws!.write(chunk)) {
            res.pause();
            ws!.once("drain", () => res.resume());
          }
        });
        res.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
        ws.on("error", (err) => {
          res.destroy();
          fail(err instanceof Error ? err : new Error(String(err)));
        });
        res.on("end", () => {
          if (settled) return;
          ws!.end(() => {
            if (settled) return;
            rename(tmpPath, destPath)
              .then(() => {
                if (settled) return;
                settled = true;
                cleanupSignal();
                resolve(written);
              })
              .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
          });
        });
      },
    );
    const onAbort = () => {
      const err = init.signal?.reason instanceof Error ? init.signal.reason : new Error("LAN download aborted");
      req.destroy(err);
      fail(err);
    };
    init.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("timeout", () => {
      req.destroy(new Error("LAN download timed out"));
    });
    req.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    req.end();
  });
}
