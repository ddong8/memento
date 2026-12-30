import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";

import { homeDir, mementoDir } from "./config.js";
import type { Daemon } from "./daemon.js";
import { GUARD_TOOLS, type GuardTool, type StopInput } from "./guard.js";
import { curlConfigPath, curlConfigText } from "./guard-inject.js";

/**
 * Loopback API for the desktop app and `memento-daemon status`. Where it listens
 * and its bearer token are in ~/.memento/daemon.json (readable only by the user).
 * All endpoints require `Authorization: Bearer <token>` and reject non-loopback `Origin` headers.
 *
 *   GET  /status        DaemonStatus
 *   GET  /quotas        live subscription tool quotas
 *   GET  /logs                    recent log lines
 *   GET  /events                  SSE: "status", "log", and "remote_desktop" events
 *   POST /rediscover              discover tools again and report them
 *   POST /resync                  re-upload all watched files
 *   POST /sync-profile            apply the resident profile and skills now
 *   POST /ws/probe                probe live WebSocket health and reconnect immediately if stale
 *   POST /remote-desktop/register register/unregister desktop host readiness for remote desktop
 *   POST /remote-desktop/reply    return desktop host reply for an rd_probe / rd_offer request
 *   POST /remote-desktop/emit     forward desktop host rd_ice / rd_state / rd_displays / rd_ended
 *   POST /hooks/stop              Stop hook of Claude Code / Codex (guard.ts)
 *
 * The address and token are also written as a curl config for the hook script
 * (guard-inject.ts), and removed on stop so the hook lets turns end.
 */
export interface LocalApiInfo {
  port: number;
  token: string;
  pid: number;
}

export const localApiFile = (home = homeDir()) => join(mementoDir(home), "daemon.json");

export async function readLocalApiInfo(home = homeDir()): Promise<LocalApiInfo | undefined> {
  try {
    return JSON.parse(await readFile(localApiFile(home), "utf8")) as LocalApiInfo;
  } catch {
    return undefined;
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Rejects cross-origin browser requests targeting the loopback API.
 * Non-browser callers (CLI, curl, Electron main process) omit Origin and are allowed;
 * any non-empty Origin must explicitly be an http(s) loopback origin.
 */
export function isAllowedLocalOrigin(originHeader: string | string[] | undefined): boolean {
  if (originHeader === undefined) return true;
  const raw = (Array.isArray(originHeader) ? originHeader[0] : originHeader)?.trim() ?? "";
  if (!raw) return true;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function authorized(req: IncomingMessage, token: string): boolean {
  if (!token) return false;
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

const MAX_HOOK_BODY = 2 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_HOOK_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class LocalApi {
  private server: Server | undefined;
  private readonly token = randomBytes(24).toString("hex");

  constructor(
    private readonly daemon: Daemon,
    private readonly home = homeDir(),
  ) {}

  async start(port = 0): Promise<LocalApiInfo> {
    const server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
    this.server = server;
    const info: LocalApiInfo = { port: (server.address() as AddressInfo).port, token: this.token, pid: process.pid };
    const file = localApiFile(this.home);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(info), { mode: 0o600 });
    await chmod(file, 0o600).catch(() => {});
    const curl = curlConfigPath(this.home);
    await mkdir(dirname(curl), { recursive: true });
    await writeFile(curl, curlConfigText(info.port, info.token), { mode: 0o600 });
    await chmod(curl, 0o600).catch(() => {});
    return info;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = undefined;
    const info = await readLocalApiInfo(this.home);
    if (info?.pid === process.pid) {
      await rm(localApiFile(this.home), { force: true });
      await rm(curlConfigPath(this.home), { force: true });
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAllowedLocalOrigin(req.headers.origin)) {
      return json(res, 403, { error: "forbidden origin" });
    }
    if (!authorized(req, this.token)) {
      return json(res, 401, { error: "unauthorized" });
    }
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const path = parsedUrl.pathname;
    const force = parsedUrl.searchParams.get("force") === "1" || parsedUrl.searchParams.get("fresh") === "1";
    try {
      if (req.method === "GET" && path === "/status") return json(res, 200, this.daemon.status);
      if (req.method === "GET" && path === "/quotas") {
        const { probeAllQuotas } = await import("./quotas.js");
        const quotas = await probeAllQuotas(this.home, { force });
        return json(res, 200, quotas);
      }
      if (req.method === "GET" && path === "/logs") return json(res, 200, { logs: this.daemon.recentLogs });
      if (req.method === "GET" && path === "/events") return this.events(req, res);
      if (req.method === "POST" && path === "/rediscover") {
        await this.daemon.rediscover();
        return json(res, 200, this.daemon.status);
      }
      if (req.method === "POST" && path === "/resync") {
        await this.daemon.resync();
        return json(res, 202, { status: "queued" });
      }
      if (req.method === "POST" && path === "/ws/probe") {
        const result = await this.daemon.probeWs();
        return json(res, 200, result);
      }
      if (req.method === "POST" && path === "/remote-desktop/register") {
        const body = parseJsonObject(await readBody(req));
        if (!body) return json(res, 400, { error: "invalid json body" });
        const supported = Boolean(body.supported);
        const platform = typeof body.platform === "string" ? body.platform : undefined;
        const result = this.daemon.registerRemoteDesktopHost({ supported, platform });
        return json(res, 200, { ok: true, supported: result.supported });
      }
      if (req.method === "POST" && path === "/remote-desktop/reply") {
        const body = parseJsonObject(await readBody(req));
        if (!body) return json(res, 400, { error: "invalid json body" });
        const reqId = typeof body.req_id === "string" ? body.req_id.trim() : "";
        if (!reqId) return json(res, 400, { error: "missing req_id" });
        if (body.payload !== undefined && (typeof body.payload !== "object" || body.payload === null || Array.isArray(body.payload))) {
          return json(res, 400, { error: "invalid payload" });
        }
        const payload = (body.payload as Record<string, unknown> | undefined) ?? {};
        this.daemon.replyRemoteDesktop(reqId, payload);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path === "/remote-desktop/emit") {
        const body = parseJsonObject(await readBody(req));
        if (!body) return json(res, 400, { error: "invalid json body" });
        const accepted = this.daemon.emitRemoteDesktopEvent(body);
        if (!accepted) return json(res, 400, { error: "unsupported remote desktop event type" });
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path === "/hooks/stop") {
        const header = String(req.headers["x-memento-tool"] ?? "claude_code");
        const tool: GuardTool = (GUARD_TOOLS as readonly string[]).includes(header) ? (header as GuardTool) : "claude_code";
        const input = JSON.parse((await readBody(req)) || "{}") as StopInput;
        const verdict = await this.daemon.checkStop(tool, input);
        return json(res, 200, verdict.block ? { decision: "block", reason: verdict.reason } : {});
      }
      if (req.method === "POST" && path === "/sync-profile") {
        await this.daemon.syncProfileAndSkills();
        return json(res, 200, { status: "done" });
      }
      json(res, 404, { error: "not found" });
    } catch (e) {
      json(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  private events(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("status", this.daemon.status);
    const onStatus = (s: unknown) => send("status", s);
    const onLog = (line: string) => send("log", line);
    const onRemoteDesktop = (payload: unknown) => send("remote_desktop", payload);
    this.daemon.on("status", onStatus);
    this.daemon.on("log", onLog);
    this.daemon.on("remote_desktop", onRemoteDesktop);
    const keepAlive = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.on("close", () => {
      clearInterval(keepAlive);
      this.daemon.off("status", onStatus);
      this.daemon.off("log", onLog);
      this.daemon.off("remote_desktop", onRemoteDesktop);
    });
  }
}
