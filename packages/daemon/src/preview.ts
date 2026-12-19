// Previewing a local web server on this device from the web app: which ports are listening (dev servers an
// agent or the terminal started), and one HTTP request at a time fetched from localhost for the server's
// preview relay. Only loopback addresses are fetched, never another host.
import { execFile } from "node:child_process";

import { logDaemonDiagIfUnexpected } from "./diag-log.js";

export interface ListeningPort {
  port: number;
  process: string;
  pid?: number;
}

/** Ports that are never someone's dev server (databases, caches, orchestrators, remote desktop, system services). */
const NOT_WEB = new Set([
  22, 53, 111, 631,
  1433, 1521, 2049, 2181,
  2375, 2376, 2377, 2379, 2380,
  3306, 3389, 4243,
  5432, 5433, 5672, 5900, 5901, 5984,
  6379, 6380, 6443,
  7474, 7687, 8200, 8500,
  9042, 9092, 9200, 9300,
  10250, 10255, 11211, 11434, 15672, 16379,
  26379, 27017, 27018, 27019, 28015, 33060,
]);
/** System processes that listen on ports (macOS AirPlay takes 5000/7000, which Flask also uses: by name, not port). */
const NOT_WEB_PROCS = /^(ControlCe|rapportd|sharingd|identitys|launchd|mDNSRespo|systemd|sshd|cupsd|postgres|redis-ser|mysqld|mongod|Electron|Memento|Code H|Antigravi|language_|clash|ollama|claude|codex|Cursor|WorkBuddy|Google|Chrome|Dropbox|Spotify)/i;
/** The OS's ephemeral range: apps' own sockets, not dev servers (which take 3000, 5173, 8000, 8080...). */
const EPHEMERAL_FROM = 49152;

/** Parses comma-separated port numbers or inclusive ranges (e.g. "80,443,50000-50010") from env vars. */
function parsePortSpecList(raw: string | undefined): Array<[number, number]> {
  if (!raw || !raw.trim()) return [];
  const ranges: Array<[number, number]> = [];
  for (const token of raw.split(",")) {
    const t = token.trim();
    if (!t) continue;
    const rangeMatch = /^(\d{1,5})\s*-\s*(\d{1,5})$/.exec(t);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (a >= 1 && a <= 65535 && b >= 1 && b <= 65535 && a <= b) {
        ranges.push([a, b]);
      }
      continue;
    }
    if (/^\d{1,5}$/.test(t)) {
      const p = Number(t);
      if (p >= 1 && p <= 65535) ranges.push([p, p]);
    }
  }
  return ranges;
}

function inPortRanges(port: number, ranges: ReadonlyArray<[number, number]>): boolean {
  return ranges.some(([lo, hi]) => port >= lo && port <= hi);
}

/**
 * Checks whether a loopback port is safe to proxy for local web preview:
 * - Rejects invalid ports, privileged ports (< 1024), ephemeral OS ports (>= 49152),
 *   and sensitive local database / container / cluster / internal service ports.
 * - Supports explicit operator override via `MEMENTO_PREVIEW_ALLOWED_PORTS` (comma-separated
 *   ports or ranges like `"80,443,50000-50010"`) and additional blocks via `MEMENTO_PREVIEW_BLOCKED_PORTS`.
 */
export function isPreviewPortAllowed(
  rawPort: number,
  env: NodeJS.ProcessEnv = process.env,
): { allowed: boolean; reason?: string } {
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    return { allowed: false, reason: "端口不合法" };
  }
  const extraBlocked = parsePortSpecList(env.MEMENTO_PREVIEW_BLOCKED_PORTS);
  if (inPortRanges(rawPort, extraBlocked)) {
    return { allowed: false, reason: `安全策略禁止预览受限端口 ${rawPort}` };
  }
  const extraAllowed = parsePortSpecList(env.MEMENTO_PREVIEW_ALLOWED_PORTS);
  if (inPortRanges(rawPort, extraAllowed)) {
    return { allowed: true };
  }
  if (rawPort < 1024) {
    return { allowed: false, reason: `安全策略禁止预览系统特权端口 ${rawPort}（仅允许 1024-${EPHEMERAL_FROM - 1} 的开发端口）` };
  }
  if (rawPort >= EPHEMERAL_FROM) {
    return { allowed: false, reason: `安全策略禁止预览临时端口 ${rawPort}（如需放行请配置 MEMENTO_PREVIEW_ALLOWED_PORTS）` };
  }
  if (NOT_WEB.has(rawPort)) {
    return { allowed: false, reason: `安全策略禁止预览敏感服务端口 ${rawPort}（数据库/容器/内部服务）` };
  }
  return { allowed: true };
}

function run(cmd: string, args: string[], timeoutMs = 6000): Promise<string> {
  return new Promise((done) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (_e, stdout) => done(String(stdout ?? "")));
  });
}

/** `lsof -nP -iTCP -sTCP:LISTEN` output -> ports (one row per port, first process wins). */
export function parseLsof(out: string): ListeningPort[] {
  const seen = new Map<number, ListeningPort>();
  for (const line of out.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 9) continue;
    const m = /:(\d+)$/.exec(cols[8]!.replace(/\s*\(LISTEN\)$/, ""));
    if (!m) continue;
    const port = Number(m[1]);
    if (!seen.has(port)) seen.set(port, { port, process: cols[0]!.replace(/\\x20/g, " "), pid: Number(cols[1]) || undefined });
  }
  return [...seen.values()];
}

/** `ss -ltnpH` output (Linux without lsof) -> ports. */
export function parseSs(out: string): ListeningPort[] {
  const seen = new Map<number, ListeningPort>();
  for (const line of out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const m = /:(\d+)$/.exec(cols[3]!);
    if (!m) continue;
    const port = Number(m[1]);
    const proc = /users:\(\("([^"]+)",pid=(\d+)/.exec(line);
    if (!seen.has(port)) seen.set(port, { port, process: proc?.[1] ?? "", pid: proc ? Number(proc[2]) : undefined });
  }
  return [...seen.values()];
}

/** PowerShell `Get-NetTCPConnection -State Listen | ... | ConvertTo-Json` -> ports. */
export function parseWindows(out: string): ListeningPort[] {
  let rows: unknown;
  try {
    rows = JSON.parse(out.trim() || "[]");
  } catch {
    return [];
  }
  const list = (Array.isArray(rows) ? rows : [rows]) as { LocalPort?: number; OwningProcess?: number; Name?: string }[];
  const seen = new Map<number, ListeningPort>();
  for (const r of list) {
    if (typeof r?.LocalPort === "number" && !seen.has(r.LocalPort)) seen.set(r.LocalPort, { port: r.LocalPort, process: r.Name ?? "", pid: r.OwningProcess });
  }
  return [...seen.values()];
}

/** Listening TCP ports that could be a dev server: unprivileged, not a known database / system service. */
export async function listeningPorts(platform: NodeJS.Platform = process.platform): Promise<ListeningPort[]> {
  let ports: ListeningPort[];
  if (platform === "win32") {
    ports = parseWindows(
      await run("powershell.exe", [
        "-NoProfile",
        "-Command",
        "Get-NetTCPConnection -State Listen | ForEach-Object { [pscustomobject]@{ LocalPort = $_.LocalPort; OwningProcess = $_.OwningProcess; Name = (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName } } | ConvertTo-Json -Compress",
      ]),
    );
  } else {
    ports = parseLsof(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]));
    if (!ports.length && platform === "linux") ports = parseSs(await run("ss", ["-ltnpH"]));
  }
  return ports
    .filter((p) => p.port >= 1024 && p.port < EPHEMERAL_FROM && !NOT_WEB.has(p.port) && !NOT_WEB_PROCS.test(p.process))
    .sort((a, b) => a.port - b.port);
}

export interface PreviewRequest {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body_b64?: string;
}

export interface PreviewResponse {
  ok: boolean;
  status?: number;
  headers?: Record<string, string>;
  body_b64?: string;
  truncated?: boolean;
  error?: string;
}

const MAX_BODY = 12 * 1024 * 1024;
/** Request headers not passed on to the local server (hop-by-hop, or the relay's own). */
const DROP_REQ = new Set(["host", "connection", "content-length", "accept-encoding", "authorization", "cookie", "origin", "referer", "upgrade"]);
const DROP_RES = new Set(["connection", "transfer-encoding", "content-encoding", "content-length", "keep-alive"]);

export interface FetchLocalOptions {
  maxBodyBytes?: number;
  env?: NodeJS.ProcessEnv;
}

/** Streams a Fetch Response body up to `maxBytes` and cancels the upstream reader immediately on overflow. */
async function readResponseBodyCapped(res: Response, maxBytes: number): Promise<{ buf: Buffer; truncated: boolean }> {
  const limit = Math.max(0, Math.floor(maxBytes));
  if (!res.body) {
    const raw = Buffer.from(await res.arrayBuffer());
    return raw.length > limit
      ? { buf: raw.subarray(0, limit), truncated: true }
      : { buf: raw, truncated: false };
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = limit - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch (err) {
      logDaemonDiagIfUnexpected("preview.releaseLock", err);
    }
  }
  const buf = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  return { buf, truncated };
}

/** One HTTP request to http://127.0.0.1:<port><path>, streamed up to 12 MB and returned as base64. */
export async function fetchLocal(
  req: PreviewRequest,
  fetchImpl: typeof fetch = fetch,
  options: FetchLocalOptions = {},
): Promise<PreviewResponse> {
  const rawPort = Number(req.port);
  const port = Number.isFinite(rawPort) ? Math.round(rawPort) : NaN;
  const portCheck = isPreviewPortAllowed(port, options.env);
  if (!portCheck.allowed) return { ok: false, error: portCheck.reason ?? "端口不合法" };
  const path = typeof req.path === "string" && req.path.startsWith("/") ? req.path : "/";
  const method = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(req.method) ? req.method : "GET";
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) if (!DROP_REQ.has(k.toLowerCase()) && typeof v === "string") headers[k] = v;
  const maxBody = options.maxBodyBytes ?? MAX_BODY;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      body: method === "GET" || method === "HEAD" || !req.body_b64 ? undefined : Buffer.from(req.body_b64, "base64"),
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
    });
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (!DROP_RES.has(k)) out[k] = v;
    });
    const { buf, truncated } = await readResponseBodyCapped(res, maxBody);
    return { ok: true, status: res.status, headers: out, body_b64: buf.toString("base64"), ...(truncated ? { truncated: true } : {}) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: /ECONNREFUSED|fetch failed/.test(msg) ? `端口 ${port} 上没有服务在运行` : msg };
  }
}
