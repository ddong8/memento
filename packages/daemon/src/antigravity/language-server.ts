import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import type { AntigravityLanguageServer } from "./types.js";

interface LanguageServerProcess {
  pid?: string;
  csrf?: string;
  binary?: string;
  ports: number[];
}

function run(cmd: string, args: string[], timeout = 5000): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) =>
      resolve({ code: err ? 1 : 0, stdout: String(stdout) }),
    );
  });
}

function findLanguageServer(lines: string[]): { pid?: string; csrf?: string } {
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (lower.includes("language_server") && lower.includes("antigravity") && !lower.includes("grep")) {
      return { pid: /^\s*(\d+)/.exec(line)?.[1], csrf: /--csrf_token\s+(\S+)/.exec(line)?.[1] };
    }
  }
  return {};
}

/**
 * Prints the language server process `$p`, when there is one, and the ports it
 * listens on as JSON. Non-ASCII characters go out as \uXXXX, so a user folder in
 * Chinese reads back right whatever code page PowerShell writes in (it depends
 * on the console it gets, and setting [Console]::OutputEncoding fails in a host
 * without one). Ports are joined into a string: Windows PowerShell 5.1 can
 * serialize a one-element array as {"value":[...],"Count":1}.
 */
export const WINDOWS_LS_REPORT =
  "if ($p) { $ports = ''; try { $ports = (Get-NetTCPConnection -State Listen -OwningProcess $p.ProcessId -ErrorAction Stop | ForEach-Object { $_.LocalPort } | Sort-Object -Unique) -join ',' } catch {}; " +
  "$j = [pscustomobject]@{ ProcessId = $p.ProcessId; ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine; Ports = $ports } | ConvertTo-Json -Compress; " +
  "[regex]::Replace($j, '[^\\x00-\\x7F]', { param($m) '\\u{0:x4}' -f [int][char]$m.Value }) }";

/** One PowerShell call for the language server process and its listening ports. */
const WINDOWS_LS_QUERY =
  "$p = Get-CimInstance Win32_Process -Filter \"Name LIKE '%language_server%'\" | Where-Object { $_.CommandLine -match 'antigravity' } | Select-Object -First 1; " +
  WINDOWS_LS_REPORT;

/** Parses WINDOWS_LS_QUERY's output. */
export function parseWindowsLanguageServer(stdout: string): LanguageServerProcess {
  try {
    const item = JSON.parse(stdout.trim()) as { ProcessId?: unknown; ExecutablePath?: unknown; CommandLine?: unknown; Ports?: unknown };
    if (item?.ProcessId == null) return { ports: [] };
    const ports = String(item.Ports ?? "")
      .split(",")
      .map((p) => Number(p.trim()))
      .filter((p) => Number.isInteger(p) && p > 0);
    return {
      pid: String(item.ProcessId),
      csrf: /--csrf_token\s+(\S+)/.exec(String(item.CommandLine ?? ""))?.[1],
      binary: typeof item.ExecutablePath === "string" && item.ExecutablePath ? item.ExecutablePath : undefined,
      ports: [...new Set(ports)],
    };
  } catch {
    return { ports: [] };
  }
}

/**
 * Listening TCP ports of `pid` from `netstat -ano -p TCP`. Matches the PID column
 * exactly (findstr would also match the PID inside other ports and PIDs) and
 * tells listening rows by their 0-port foreign address, since the state column
 * is localized on some Windows languages.
 */
export function parseNetstatListeningPorts(stdout: string, pid: string): number[] {
  const ports: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || cols[0]?.toUpperCase() !== "TCP" || cols[cols.length - 1] !== pid) continue;
    if (!/:0$/.test(cols[2] ?? "")) continue;
    const port = Number(/:(\d+)$/.exec(cols[1] ?? "")?.[1]);
    if (port > 0 && !ports.includes(port)) ports.push(port);
  }
  return ports;
}

async function languageServerProcess(launch: boolean): Promise<LanguageServerProcess> {
  if (process.platform === "win32") {
    const ls = parseWindowsLanguageServer((await run("powershell", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WINDOWS_LS_QUERY], 15_000)).stdout);
    if (ls.pid && !ls.ports.length) ls.ports = parseNetstatListeningPorts((await run("netstat", ["-ano", "-p", "TCP"], 10_000)).stdout, ls.pid);
    return ls;
  }
  const list = async () => (await run("ps", ["-eo", "pid,command"])).stdout.split("\n");
  let { pid, csrf } = findLanguageServer(await list());
  if (!pid && launch && process.platform === "darwin" && existsSync("/Applications/Antigravity.app")) {
    await run("open", ["-a", "Antigravity"]);
    await new Promise((r) => setTimeout(r, 3000));
    ({ pid, csrf } = findLanguageServer(await list()));
  }
  const ports: number[] = [];
  if (pid) {
    const lsof = await run("lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", pid]);
    for (const line of lsof.stdout.split("\n")) {
      const m = /TCP\s+(?:127\.0\.0\.1|localhost|\*):(\d+)\s+\(LISTEN\)/.exec(line);
      if (m && !ports.includes(Number(m[1]))) ports.push(Number(m[1]));
    }
  }
  return { pid, csrf, ports };
}

/** The first port answering with the Antigravity app page; its CSRF token is the one that port checks. */
async function probePorts(ports: number[], csrf: string | undefined): Promise<{ port?: number; csrf?: string }> {
  for (const port of ports) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { "User-Agent": "Antigravity-Probe" },
        signal: AbortSignal.timeout(1500),
      });
      if (res.status !== 200) continue;
      const body = await res.text();
      if (body.toLowerCase().includes("antigravity") || body.includes("csrfToken")) {
        return { port, csrf: /"csrfToken":"([^"]+)"/.exec(body)?.[1] || csrf };
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("antigravity.probeLsPort", err, { port }, { extraExpectedCodes: ["ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT"] });
    }
  }
  return {};
}

let located: AntigravityLanguageServer | undefined;
let locatedMissedAt = 0;
let locateInFlight: Promise<AntigravityLanguageServer | undefined> | undefined;
const LS_MISS_CACHE_MS = 30_000;

/**
 * Where the running Antigravity app's language server listens, on every OS;
 * undefined when it isn't running. The last answer is reused while its port
 * still serves the app page, so a repeat lookup is one local HTTP request
 * rather than a process listing (a PowerShell start on Windows). With `launch`,
 * a closed app is started on macOS.
 */
export async function findAntigravityLanguageServer(
  options: { launch?: boolean; forceRefresh?: boolean } = {},
): Promise<AntigravityLanguageServer | undefined> {
  if (located && !options.forceRefresh) {
    const again = await probePorts([located.port], located.csrf);
    if (again.port !== undefined) return (located = { ...located, csrf: again.csrf });
  }
  if (!located && !options.forceRefresh && !options.launch && Date.now() - locatedMissedAt < LS_MISS_CACHE_MS) {
    return undefined;
  }
  if (!options.forceRefresh && !options.launch && locateInFlight) {
    return locateInFlight;
  }
  const runLookup = (async (): Promise<AntigravityLanguageServer | undefined> => {
    located = undefined;
    const ls = await languageServerProcess(options.launch ?? false);
    if (!ls.pid) {
      locatedMissedAt = Date.now();
      return undefined;
    }
    const found = await probePorts(ls.ports, ls.csrf);
    if (found.port === undefined) {
      locatedMissedAt = Date.now();
      return undefined;
    }
    locatedMissedAt = 0;
    located = { port: found.port, csrf: found.csrf, binary: ls.binary };
    return located;
  })();
  if (!options.forceRefresh && !options.launch) {
    locateInFlight = runLookup.finally(() => {
      if (locateInFlight === runLookup) locateInFlight = undefined;
    });
    return locateInFlight;
  }
  return runLookup;
}

/**
 * Has the running Antigravity load its MCP servers again. It reads
 * mcp_config.json when it starts and doesn't watch it, so an entry written
 * meanwhile (mcp-register.ts) would otherwise wait for the app's next start
 * (2026-11-09 on Windows: none loaded until RefreshMcpServers, then
 * memento-memory was ready at once). Never starts the app; false when it isn't
 * running or didn't take the call.
 */
export async function refreshAntigravityMcpServers(
  locate: typeof findAntigravityLanguageServer = findAntigravityLanguageServer,
): Promise<boolean> {
  const call = async (ls: AntigravityLanguageServer) => {
    try {
      const res = await fetch(`http://127.0.0.1:${ls.port}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(ls.csrf ? { "x-codeium-csrf-token": ls.csrf } : {}) },
        body: "{}",
        signal: AbortSignal.timeout(15_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  };
  const ls = await locate();
  if (!ls) return false;
  if (await call(ls)) return true;
  // The remembered port or token may be stale
  const again = await locate({ forceRefresh: true });
  return again ? call(again) : false;
}
