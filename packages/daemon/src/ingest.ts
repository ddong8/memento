import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

import type { CollectorConfig } from "./config.js";
import { toolReport, type DiscoveredTool } from "./discovery.js";
import { sanitizeDocumentContent } from "./sanitizer.js";
import type { BlueprintStatusReport } from "./blueprint-auto.js";
import { hostFetch, type LanInfo, type ServerRoute } from "./server-route.js";

/** The client version of the repo a daemon run from source was built in (packages/daemon/dist → apps/desktop). */
export function sourceVersion(url: string = import.meta.url): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../../../apps/desktop/package.json", url)), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" && /^\d+\.\d+\.\d+/.test(pkg.version) ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

/** The desktop app's version (set when it starts the daemon), shown on the devices page; from source, the repo's. */
export const DAEMON_VERSION = process.env.MEMENTO_DESKTOP_VERSION || sourceVersion() || "node-0.1.0";

export interface IngestDocument {
  toolId: string;
  category: string;
  contentType: string;
  relativePath: string;
  content: string;
  contentHash: string;
  offset?: number;
  fileSize?: number;
  mode?: "full" | "delta";
  /** Where a slice of a log ends in the file: the server stores each slice once, in order. */
  endOffset?: number;
  metadata?: Record<string, unknown>;
  /** The file's modification time (ms): when what it holds happened, not when it reached the server.
   * "Today" in the server's retrieval means this, else a first sync makes months of history today's (#7). */
  mtimeMs?: number;
}

/** What an upload came to. */
export interface UploadResult {
  ok: boolean;
  /** Where the server's copy of the log ends (a slice it had already: a retry whose first try went in). */
  nextOffset?: number;
  /** The slice doesn't follow what the server holds: the next one has to start here (HTTP 409). */
  expectedOffset?: number;
  /** Failed for a reason that passes (network, timeout, 5xx, 429): try again after a while. */
  retryable?: boolean;
  error?: string;
}

const retryableStatus = (status: number) => status === 408 || status === 429 || status >= 500;

const gzipAsync = promisify(gzip);
/**
 * Bodies from this size go gzip-compressed: a slice of a log to about a sixth, through an uplink to the
 * public entry of about 400 KB/s (10-30: a Windows collector sending a 150 MB log again took hours).
 */
const COMPRESS_FROM = 8 * 1024;
/** What a server from before compressed bodies answers one (it can't parse it) */
const UNREAD_BODY = new Set([400, 415, 422]);
/** Max cached ETag entries per IngestClient for periodic GET polls. */
const MAX_ETAG_CACHE_ENTRIES = 16;

function cloneCachedJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  return structuredClone(value);
}

type Log = (message: string) => void;

export interface ConditionalJsonResult<T> {
  data: T | null;
  notModified: boolean;
}

export interface ProfileInjectionPayload {
  version?: number | null;
  block?: string | null;
  targets?: string[];
  /** Tools the completion check (guard.ts) is on for. */
  guards?: { completion_evidence?: string[] };
  /** The user's automatic-blueprint switch; `auto: false` takes back hooks and generated files. */
  blueprint?: { auto?: boolean } | null;
  /** The server's living blueprint generator (scripts/project_blueprint.mjs), for OTA sync. */
  blueprint_generator?: { version?: number; hash?: string } | null;
}

export interface UserBlueprintPayload {
  hash?: string;
  markdown?: string;
}

export interface SkillInjectionPayload {
  skills?: Record<string, unknown>[];
  targets?: string[];
}

export interface GeminiCliRuntimeKeyPayload {
  configured: boolean;
  api_key: string | null;
  updated_at?: string | null;
}

function normalizeGeminiCliRuntimeKeyPayload(body: unknown): GeminiCliRuntimeKeyPayload | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const raw = body as { configured?: unknown; api_key?: unknown; updated_at?: unknown };
  const apiKey = typeof raw.api_key === "string" && raw.api_key.trim() ? raw.api_key.trim() : null;
  const updatedAt = typeof raw.updated_at === "string" && raw.updated_at.trim() ? raw.updated_at.trim() : null;
  return {
    configured: Boolean(raw.configured && apiKey),
    api_key: apiKey,
    updated_at: updatedAt,
  };
}

/** HTTP calls a device makes as itself (collector token + device id), not as the user. */
export class IngestClient {
  private route: ServerRoute | undefined;
  private readonly etagCache = new Map<string, { etag: string; value: unknown }>();

  constructor(
    private config: CollectorConfig,
    private readonly log: Log = () => {},
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  updateConfig(config: CollectorConfig): void {
    if (config.serverUrl !== this.config.serverUrl) {
      this.gzipConfirmed = false;
      this.plainUntil = 0;
    }
    if (config.serverUrl !== this.config.serverUrl || config.token !== this.config.token) {
      this.etagCache.clear();
    }
    this.config = config;
  }

  /** Requests go to the server's LAN address while the route has one, else to the public URL. */
  useRoute(route: ServerRoute): void {
    this.route = route;
  }

  get headers(): Record<string, string> {
    return {
      "X-Collector-Token": this.config.token,
      "X-Device-Id": this.config.deviceId,
      "X-Device-Name": this.config.deviceName,
      "X-Device-Platform": this.config.platform,
      "X-Collector-Version": DAEMON_VERSION,
    };
  }

  /** Until when bodies go plain: the server turned a compressed one down */
  private plainUntil = 0;
  /** Once any compressed request succeeds against this server, we drop the uncompressed JSON string before awaiting I/O. */
  private gzipConfirmed = false;

  private async encodeBody(body: unknown): Promise<{ payload: string | Uint8Array; compressed: boolean }> {
    const json = JSON.stringify(body);
    if (json.length < COMPRESS_FROM) {
      return { payload: json, compressed: false };
    }
    const gz = await gzipAsync(json);
    return { payload: new Uint8Array(gz.buffer, gz.byteOffset, gz.byteLength), compressed: true };
  }

  private async request(
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const method = init.method ?? "GET";
    const timeoutMs = init.timeoutMs ?? 20_000;
    if (init.body === undefined) {
      return this.sendPayload(path, method, undefined, false, timeoutMs, init.headers);
    }
    const plainOnly = Date.now() < this.plainUntil;
    if (this.gzipConfirmed && !plainOnly) {
      // Steady state: compress in an inner scope so the uncompressed JSON string can be GC'd before the network round-trip.
      const { payload, compressed } = await this.encodeBody(init.body);
      return this.sendPayload(path, method, payload, compressed, timeoutMs, init.headers);
    }
    const json = JSON.stringify(init.body);
    if (json.length < COMPRESS_FROM || plainOnly) {
      return this.sendPayload(path, method, json, false, timeoutMs, init.headers);
    }
    const gz = await gzipAsync(json);
    const res = await this.sendPayload(path, method, new Uint8Array(gz.buffer, gz.byteOffset, gz.byteLength), true, timeoutMs, init.headers);
    if (!UNREAD_BODY.has(res.status)) {
      this.gzipConfirmed = true;
      return res;
    }
    // Turned down before it was read, maybe: plain once more, and plain for an hour if that passes
    await res.text().catch(() => "");
    const plain = await this.sendPayload(path, method, json, false, timeoutMs, init.headers);
    if (!UNREAD_BODY.has(plain.status)) {
      this.plainUntil = Date.now() + 3_600_000;
      this.log("Server can't read compressed uploads: sending them plain for an hour");
    }
    return plain;
  }

  private async sendPayload(
    path: string,
    method: string,
    body: string | Uint8Array | undefined,
    compressed: boolean,
    timeoutMs: number,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...this.headers,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(compressed ? { "Content-Encoding": "gzip" } : {}),
      ...extraHeaders,
    };
    const lan = this.route?.target();
    if (lan?.host) {
      try {
        return await hostFetch(`${lan.base}${path}`, { method, headers, body, timeoutMs }, lan.host);
      } catch (e) {
        this.route?.drop(`内网请求失败（${e instanceof Error ? e.message : e}）`);
      }
    }
    return this.fetchImpl(`${this.config.serverUrl}${path}`, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
  }

  /** Heartbeat, with how collection is going; returns the remote-exec key the server hands out (or the one already held). */
  async sendHeartbeat(collect?: object): Promise<string | undefined> {
    try {
      const res = await this.request("/api/ingest/heartbeat", { method: "POST", body: collect ? { collect } : {} });
      if (res.ok) {
        const data = (await res.json()) as { remote_exec_key?: string; lan?: LanInfo };
        await this.route?.update(data.lan);
        if (data.remote_exec_key) return data.remote_exec_key;
      }
    } catch (e) {
      this.log(`Heartbeat failed: ${e instanceof Error ? e.message : e}`);
    }
    return this.config.remoteExecKey;
  }

  /** The request body for one document, with secrets stripped. */
  private uploadBody(doc: IngestDocument): Record<string, unknown> {
    const sanitized = sanitizeDocumentContent(doc.content, doc.contentType);
    const metadata = { ...(doc.metadata ?? {}) };
    if (
      typeof doc.content === "string" &&
      /(?:以后|严禁|杜绝|不要|不能|必须|统一|切记|记住)(?:在|用|加|使用|包含|反问|回滚|删除)/.test(doc.content)
    ) {
      metadata.is_user_correction = true;
    }
    return {
      tool: doc.toolId,
      category: doc.category,
      content_type: doc.contentType,
      relative_path: doc.relativePath,
      content: sanitized,
      hash: doc.contentHash,
      file_size: doc.fileSize ?? Buffer.byteLength(sanitized),
      mode: doc.mode ?? "full",
      offset: doc.offset ?? 0,
      ...(doc.endOffset !== undefined ? { end_offset: doc.endOffset } : {}),
      ...(doc.mtimeMs ? { timestamp: doc.mtimeMs / 1000 } : {}),
      metadata,
    };
  }

  /**
   * Upload a file or a slice of one, with secrets stripped first. Nothing is kept to send later: what
   * didn't go in is still past the file's offset and goes up again from there. (An offline buffer
   * replayed old slices after newer ones had gone up, and the server appended them twice: 10-27, 10-28.)
   */
  async ingestDocument(doc: IngestDocument): Promise<UploadResult> {
    try {
      const res = await this.request("/api/ingest/file", { method: "POST", timeoutMs: 30_000, body: this.uploadBody(doc) });
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { next_offset?: number | null };
        return { ok: true, ...(typeof data.next_offset === "number" ? { nextOffset: data.next_offset } : {}) };
      }
      const body = (await res.text()).slice(0, 2000);
      if (res.status === 409) {
        const expected = expectedOffsetOf(body);
        if (expected !== undefined) return { ok: false, expectedOffset: expected };
      }
      const error = `HTTP ${res.status}: ${body.slice(0, 200)}`;
      this.log(`Upload ${doc.relativePath} ${error}`);
      return { ok: false, retryable: retryableStatus(res.status), error };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.log(`Upload ${doc.relativePath} failed: ${error}`);
      return { ok: false, retryable: true, error };
    }
  }

  /** Until when the server is taken to be one from before /api/ingest/files (documents go one by one). */
  private batchUnsupportedUntil = 0;

  /**
   * Several small documents in one request, what came of each, in order. A collector catching up
   * sent 1,600 small files one request each (2026-10-28).
   */
  async ingestBatch(docs: IngestDocument[]): Promise<UploadResult[]> {
    if (docs.length === 1 || Date.now() < this.batchUnsupportedUntil) {
      const out: UploadResult[] = [];
      for (const doc of docs) out.push(await this.ingestDocument(doc));
      return out;
    }
    try {
      const res = await this.request("/api/ingest/files", {
        method: "POST",
        timeoutMs: 60_000,
        body: { files: docs.map((d) => this.uploadBody(d)) },
      });
      if (res.status === 404 || res.status === 405) {
        this.batchUnsupportedUntil = Date.now() + 3_600_000; // asked again in an hour: the server may have been updated
        return this.ingestBatch(docs);
      }
      if (!res.ok) {
        const error = `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
        this.log(`Upload of ${docs.length} files ${error}`);
        return docs.map(() => ({ ok: false, retryable: retryableStatus(res.status), error }));
      }
      const { results } = (await res.json()) as {
        results?: { ok?: boolean; error?: string; next_offset?: number | null; expected_offset?: number }[];
      };
      return docs.map((d, i) => {
        const r = results?.[i];
        if (r?.ok === true) return { ok: true, ...(typeof r.next_offset === "number" ? { nextOffset: r.next_offset } : {}) };
        if (typeof r?.expected_offset === "number") return { ok: false, expectedOffset: r.expected_offset };
        const error = r?.error ?? "unknown";
        this.log(`Upload ${d.relativePath} failed: ${error}`);
        // A file the server failed on (its database, say): tried again with the next scan
        return { ok: false, retryable: true, error };
      });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.log(`Upload of ${docs.length} files failed: ${error}`);
      return docs.map(() => ({ ok: false, retryable: true, error }));
    }
  }

  /**
   * The logs whose copy on the server doesn't end where this device's offset says, with where it
   * does end; null when the server can't tell (one from before /api/ingest/reconcile, or unreachable).
   */
  async reconcile(files: { tool: string; relativePath: string; offset: number }[]): Promise<{ tool: string; relativePath: string; expectedOffset: number }[] | null> {
    try {
      const res = await this.request("/api/ingest/reconcile", {
        method: "POST",
        timeoutMs: 60_000,
        body: { files: files.map((f) => ({ tool: f.tool, relative_path: f.relativePath, offset: f.offset })) },
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { files?: { tool: string; relative_path: string; expected_offset: number }[] };
      return (data.files ?? []).map((f) => ({ tool: f.tool, relativePath: f.relative_path, expectedOffset: f.expected_offset }));
    } catch {
      return null;
    }
  }

  async reportDiscovery(tools: Record<string, DiscoveredTool>): Promise<boolean> {
    try {
      const res = await this.request("/api/ingest/discovery", {
        method: "POST",
        body: {
          device_id: this.config.deviceId,
          device_name: this.config.deviceName,
          platform: this.config.platform,
          tools: Object.fromEntries(Object.entries(tools).map(([k, t]) => [k, toolReport(t)])),
        },
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Control commands (resync etc.), acknowledged as they're picked up. */
  async pollCommands(): Promise<Record<string, unknown>[]> {
    try {
      const res = await this.request("/api/devices/commands");
      if (!res.ok) return [];
      const commands = (await res.json()) as Record<string, unknown>[];
      for (const cmd of commands) {
        if (cmd.id !== undefined) void this.request(`/api/devices/commands/${cmd.id}/ack`, { method: "POST" }).catch(() => {});
      }
      return commands;
    } catch {
      return [];
    }
  }

  /** Sends this device's log lines (asked for with the upload_logs command). */
  async uploadDeviceLog(lines: string[]): Promise<boolean> {
    try {
      const res = await this.request("/api/ingest/device-log", { method: "POST", body: { lines } });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Pushes out-of-band native session renames (Codex / WorkBuddy / Antigravity) to the server. */
  async syncSessionTitles(items: { tool: string; session_id: string; title: string }[]): Promise<boolean> {
    if (!items.length) return true;
    try {
      for (let i = 0; i < items.length; i += 100) {
        const res = await this.request("/api/ingest/sync-titles", {
          method: "POST",
          body: { items: items.slice(i, i + 100) },
        });
        if (!res.ok) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** The published profile block and the tools this device carries it in; null when unreachable. */
  async fetchProfileInjection(): Promise<ProfileInjectionPayload | null> {
    return this.getJson<ProfileInjectionPayload>("/api/profile/injection");
  }

  /** Conditional profile injection fetch exposing HTTP 304 `notModified` metadata. */
  async fetchProfileInjectionConditional(): Promise<ConditionalJsonResult<ProfileInjectionPayload>> {
    return this.getJsonConditional<ProfileInjectionPayload>("/api/profile/injection");
  }

  /** Fetch the server's project_blueprint.mjs when it is newer than ours, preserving integrity headers. */
  async fetchBlueprintGenerator(): Promise<{
    version?: number;
    hash?: string;
    sha256?: string;
    headerSha256?: string;
    signature?: string;
    content?: string;
  } | null> {
    try {
      const res = await this.request("/api/profile/blueprint-generator");
      if (!res.ok) return null;
      const headerSha256 = res.headers.get("x-blueprint-sha256")?.trim() || undefined;
      const headerSignature = res.headers.get("x-blueprint-signature")?.trim() || undefined;
      const body = (await res.json()) as {
        version?: number;
        hash?: string;
        sha256?: string;
        signature?: string;
        content?: string;
      };
      if (!body || typeof body !== "object") return null;
      const bodySha256 = typeof body.sha256 === "string" ? body.sha256.trim() || undefined : undefined;
      const bodySignature = typeof body.signature === "string" ? body.signature.trim() || undefined : undefined;
      return {
        version: body.version,
        hash: body.hash,
        // Prefer X-Blueprint-SHA256 header when present; keep both so verifier can detect mismatch
        sha256: headerSha256 ?? bodySha256,
        ...(headerSha256 ? { headerSha256 } : {}),
        ...(headerSignature ?? bodySignature ? { signature: headerSignature ?? bodySignature } : {}),
        content: body.content,
      };
    } catch {
      return null;
    }
  }

  /** Fetch the synthesized User Cognitive & Domain Blueprint (USER_BLUEPRINT.md) from the server. */
  async fetchUserBlueprint(): Promise<UserBlueprintPayload | null> {
    return this.getJson<UserBlueprintPayload>("/api/profile/blueprint");
  }

  /** Conditional user blueprint fetch exposing HTTP 304 `notModified` metadata. */
  async fetchUserBlueprintConditional(): Promise<ConditionalJsonResult<UserBlueprintPayload>> {
    return this.getJsonConditional<UserBlueprintPayload>("/api/profile/blueprint");
  }

  async reportProfileInjection(version: number | null | undefined, results: Record<string, string>): Promise<void> {
    await this.request("/api/profile/injection/status", { method: "POST", body: { version, results } }).catch(() => {});
  }

  /** Published skills and the tools whose skills folders get them; null when unreachable. */
  async fetchSkillInjection(): Promise<SkillInjectionPayload | null> {
    return this.getJson<SkillInjectionPayload>("/api/skills/injection");
  }

  /** Conditional skill injection fetch exposing HTTP 304 `notModified` metadata. */
  async fetchSkillInjectionConditional(): Promise<ConditionalJsonResult<SkillInjectionPayload>> {
    return this.getJsonConditional<SkillInjectionPayload>("/api/skills/injection");
  }

  /** Fetches the user's server-managed Gemini CLI API key for this device; null on 404 or network error. */
  async fetchGeminiCliRuntimeKey(options?: { force?: boolean }): Promise<GeminiCliRuntimeKeyPayload | null> {
    return (await this.fetchGeminiCliRuntimeKeyConditional(options)).data;
  }

  /** Conditional Gemini CLI runtime key fetch exposing HTTP 304 `notModified` metadata. */
  async fetchGeminiCliRuntimeKeyConditional(
    options?: { force?: boolean },
  ): Promise<ConditionalJsonResult<GeminiCliRuntimeKeyPayload>> {
    const res = await this.getJsonConditional<unknown>("/api/profile/llm/gemini-cli/runtime", options);
    return {
      data: normalizeGeminiCliRuntimeKeyPayload(res.data),
      notModified: res.notModified,
    };
  }

  async reportSkillInjection(results: Record<string, string>): Promise<void> {
    await this.request("/api/skills/injection/status", { method: "POST", body: { results } }).catch(() => {});
  }

  /** One stop the completion check looked at (guard.ts); best effort. */
  async reportGuardEvent(event: Record<string, unknown>): Promise<void> {
    await this.request("/api/learning/guard/events", { method: "POST", body: { events: [event] } }).catch(() => {});
  }

  async reportGuardStatus(results: Record<string, string>): Promise<void> {
    await this.request("/api/learning/guard/status", { method: "POST", body: { results } }).catch(() => {});
  }

  /** How each AI tool's memento-memory MCP entry stands (see mcp-register.ts), for the devices page. */
  async reportMcpStatus(results: Record<string, string>): Promise<void> {
    await this.request("/api/profile/mcp/status", { method: "POST", body: { results } }).catch(() => {});
  }

  /** How the last project-blueprint pass went (repos kept current, failures and why), for the devices page. */
  async reportBlueprintStatus(status: BlueprintStatusReport): Promise<boolean> {
    try {
      const res = await this.request("/api/profile/blueprint/status", { method: "POST", body: status });
      return res.ok;
    } catch {
      return false;
    }
  }

  private storeEtagEntry(path: string, etag: string, value: unknown): void {
    this.etagCache.delete(path);
    if (this.etagCache.size >= MAX_ETAG_CACHE_ENTRIES) {
      const oldest = this.etagCache.keys().next().value;
      if (oldest !== undefined) this.etagCache.delete(oldest);
    }
    this.etagCache.set(path, { etag, value: cloneCachedJson(value) });
  }

  async getJsonConditional<T>(path: string, options?: { force?: boolean }): Promise<ConditionalJsonResult<T>> {
    try {
      const cached = options?.force ? undefined : this.etagCache.get(path);
      const res = await this.request(path, cached ? { headers: { "If-None-Match": cached.etag } } : undefined);
      if (res.status === 304) {
        if (!cached) return { data: null, notModified: true };
        this.etagCache.delete(path);
        this.etagCache.set(path, cached);
        return { data: cloneCachedJson(cached.value) as T, notModified: true };
      }
      if (!res.ok) return { data: null, notModified: false };
      const parsed = (await res.json()) as T;
      const etag = res.headers.get("etag")?.trim();
      if (etag) {
        this.storeEtagEntry(path, etag, parsed);
      } else {
        this.etagCache.delete(path);
      }
      return { data: parsed, notModified: false };
    } catch {
      return { data: null, notModified: false };
    }
  }

  private async getJson<T>(path: string): Promise<T | null> {
    return (await this.getJsonConditional<T>(path)).data;
  }
}

/** expected_offset from a 409's body ({"detail": {"expected_offset": n}}). */
function expectedOffsetOf(body: string): number | undefined {
  try {
    const detail = (JSON.parse(body) as { detail?: { expected_offset?: unknown } }).detail;
    const n = detail?.expected_offset;
    return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
  } catch {
    return undefined;
  }
}
