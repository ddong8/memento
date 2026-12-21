import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { executionEnvironment } from "../exec-env.js";
import { discoverWorkbuddyGateway, resolveWorkbuddyLiteCli, type WorkbuddyLiteCli } from "./discovery.js";
import {
  canonicalDir,
  isDirectory,
  pidAlive,
  WORKBUDDY_GATEWAY_AUTH_ID,
  workbuddyCliDir,
  workbuddyGatewayFile,
  workbuddyGatewayFileFor,
  workbuddyGatewayHeaders,
  workbuddyGatewayIdleMs,
  workbuddyGatewayLoginSaved,
  workbuddyGatewayMax,
  workbuddyGatewaysDir,
} from "./paths.js";

export interface MementoWorkbuddyGateway {
  endpoint: string;
  password: string;
  pid: number;
  startedAt: number;
  /** The CLI it runs, to tell it from an unrelated process that later got the same pid. */
  entry?: string;
  /**
   * Where it keeps the login: "own-file" in its own credential file (kept across restarts), "memory" in the
   * process only (lost when it exits; 1.0.72 to 1.0.79, and CLIs that can't name their own file). Unset on
   * gateways from 1.0.71, which wrote it into the desktop's credential file.
   */
  credentials?: "memory" | "own-file";
  /** The directory its sessions run in; unset on the shared gateway, which runs in workbuddyCliDir. */
  cwd?: string;
  /** When a task last started or finished on it (falls back to startedAt). */
  lastUsedAt?: number;
}

/** A gateway as handed to a task: plus the file the runner reads it from (MEMENTO_WORKBUDDY_GATEWAY_FILE). */
export interface WorkbuddyGatewayHandle extends MementoWorkbuddyGateway {
  file: string;
}

/**
 * What tells a CLI build names its credential file after the product's `authentication.id` (checked on 5.8.3)
 * and lets an inline ACC_PRODUCT_CONFIG_V3 set that id: the env config is deep-merged into the product's, so
 * the rest of it stays as shipped. A build missing any of these keeps the login in memory instead, since
 * writing it under the default id would sign the desktop app out.
 */
const OWN_LOGIN_MARKERS: RegExp[] = [
  /process\.env\.CODEBUDDY_CREDENTIALS_IN_MEMORY/,
  /getAuthSavePath\(\)\{let \w+=this\.productManager\.configuration\.getValue\(\)\?\.authentication\?\.id/,
  /function readEnvProductAuthId\(\)\{for\(let \w+ of \w+\)/,
  /\["ACC_PRODUCT_CONFIG_V3","ACC_PRODUCT_CONFIG_V2"\]/,
  /"ACC_PRODUCT_CONFIG"===\w+&&delete \w+\.authentication/,
];

/** Product config the CLI would take from memento's environment (set when memento itself runs under WorkBuddy). */
const INHERITED_PRODUCT_CONFIG = ["ACC_PRODUCT_CONFIG_PATH", "ACC_PRODUCT_CONFIG_V3", "ACC_PRODUCT_CONFIG_V2", "ACC_PRODUCT_CONFIG"];

const ownLoginSupport = new Map<string, boolean>();

/** Whether the gateway on this CLI can keep its login in its own credential file (see OWN_LOGIN_MARKERS). */
export async function workbuddyCliKeepsOwnLogin(entry: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  // Its id would lose to one inherited from WorkBuddy's own product config.
  if (INHERITED_PRODUCT_CONFIG.some((k) => env[k])) return false;
  const st = await stat(entry).catch(() => null);
  if (!st) return false;
  const key = `${entry}\0${st.mtimeMs}\0${st.size}`;
  let ok = ownLoginSupport.get(key);
  if (ok === undefined) {
    const code = await readFile(entry, "utf8").catch(() => "");
    ok = OWN_LOGIN_MARKERS.every((m) => m.test(code));
    ownLoginSupport.set(key, ok);
  }
  return ok;
}

/** The environment the gateway runs with: its CLI config dir, and where it keeps the login. */
export function workbuddyGatewayEnv(dir: string, credentials: "memory" | "own-file", env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ...env,
    CODEBUDDY_CONFIG_DIR: dir,
    // 5.8 ships only the lite bundle; without this the CLI looks for the removed full one.
    CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1",
    SERVER__HOST: "127.0.0.1",
  };
  if (credentials === "own-file") {
    // The login goes to `<CodeBuddyExtension>/Data/Public/auth/<authentication.id>.info` whatever
    // CODEBUDDY_CONFIG_DIR says; under the default id that is the desktop's own file, and writing it signs the app out.
    delete out.CODEBUDDY_CREDENTIALS_IN_MEMORY;
    out.ACC_PRODUCT_CONFIG_V3 = JSON.stringify({ authentication: { id: WORKBUDDY_GATEWAY_AUTH_ID } });
  } else {
    out.CODEBUDDY_CREDENTIALS_IN_MEMORY = "1";
  }
  return out;
}

/** Pulls the endpoint and password out of the CLI's `--serve` banner (it is printed with ANSI colours). */
export function parseGatewayBanner(text: string): { endpoint: string; password: string } | null {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  const endpoint = /Endpoint\s+(http:\/\/127\.0\.0\.1:\d+)/.exec(plain)?.[1];
  const password = /Password\s+(\S+)/.exec(plain)?.[1];
  return endpoint && password ? { endpoint, password } : null;
}

async function gatewayHealthy(gw: MementoWorkbuddyGateway): Promise<boolean> {
  if (!pidAlive(gw.pid)) return false;
  const res = await fetch(`${gw.endpoint}/api/v1/health`, {
    headers: workbuddyGatewayHeaders(gw.password),
    signal: AbortSignal.timeout(2000),
  }).catch(() => null);
  return !!res?.ok;
}

async function readGatewayFile(file: string): Promise<MementoWorkbuddyGateway | null> {
  try {
    const gw = JSON.parse(await readFile(file, "utf8")) as Partial<MementoWorkbuddyGateway>;
    if (typeof gw.endpoint === "string" && typeof gw.password === "string" && typeof gw.pid === "number") {
      return {
        endpoint: gw.endpoint,
        password: gw.password,
        pid: gw.pid,
        startedAt: gw.startedAt ?? 0,
        ...(typeof gw.entry === "string" ? { entry: gw.entry } : {}),
        ...(gw.credentials === "memory" || gw.credentials === "own-file" ? { credentials: gw.credentials } : {}),
        ...(typeof gw.cwd === "string" ? { cwd: gw.cwd } : {}),
        ...(typeof gw.lastUsedAt === "number" ? { lastUsedAt: gw.lastUsedAt } : {}),
      };
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("workbuddy.readManagedGateway", err);
  }
  return null;
}

async function writeGatewayFile(file: string, gw: MementoWorkbuddyGateway): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(gw), { mode: 0o600 });
  try {
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function summarizeGatewayLog(raw: string): string {
  const clean = raw
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/(Password\s+)\S+/gi, "$1***")
    .replace(/(password=)[^\s&]+/gi, "$1***");
  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(-3).join(" | ").slice(0, 300);
}

async function startGateway(
  home: string,
  cli: WorkbuddyLiteCli,
  credentials: "memory" | "own-file",
  timeoutMs: number,
  file: string,
  cwd?: string,
): Promise<MementoWorkbuddyGateway> {
  const dir = workbuddyCliDir(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(dir, 0o700);
  // The banner (with the password) goes to a private log rather than a pipe nobody drains after start-up.
  let logPath = join(dir, "gateway.log");
  if (cwd) {
    await mkdir(join(dir, "gateways"), { recursive: true, mode: 0o700 });
    logPath = join(dir, "gateways", `${basename(file, ".json")}.log`);
  }
  const baseEnv: NodeJS.ProcessEnv = { ...(await executionEnvironment().catch(() => process.env)) };
  if (cli.useElectronNode) {
    baseEnv.ELECTRON_RUN_AS_NODE = "1";
  } else {
    delete baseEnv.ELECTRON_RUN_AS_NODE;
    if (cli.node !== "node" && existsSync(cli.node)) {
      const nodeDir = dirname(cli.node);
      const isWin = process.platform === "win32";
      const pathKey = Object.keys(baseEnv).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
      const sep = isWin ? ";" : ":";
      const parts = (baseEnv[pathKey] ?? "").split(sep).filter(Boolean);
      const has = parts.some((p) => (isWin ? p.toLowerCase() === nodeDir.toLowerCase() : p === nodeDir));
      if (!has) baseEnv[pathKey] = [...parts, nodeDir].join(sep);
    }
  }
  const fd = openSync(logPath, "w", 0o600);
  let pid: number | undefined;
  let spawnError: Error | undefined;
  try {
    const child = spawn(cli.node, [cli.entry, "--serve", "--host", "127.0.0.1"], {
      // Config, sessions and login stay shared; only the directory sessions run in differs.
      cwd: cwd ?? dir,
      env: workbuddyGatewayEnv(dir, credentials, baseEnv),
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    });
    // A failed spawn (no pid) is reported below; without a listener its error event would crash the daemon.
    child.on("error", (err) => {
      spawnError = err;
    });
    child.unref();
    pid = child.pid;
  } finally {
    closeSync(fd);
  }
  if (!pid) {
    throw new Error(`WorkBuddy gateway did not start${spawnError ? `: ${spawnError.message}` : ""}`);
  }

  const readBoundedGatewayLog = async (maxBytes = 64 * 1024): Promise<string> => {
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fh = await open(logPath, "r");
      const { size } = await fh.stat();
      const len = Math.min(size, maxBytes);
      if (len <= 0) return "";
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, size - len);
      return buf.subarray(0, bytesRead).toString("utf8");
    } catch {
      return "";
    } finally {
      await fh?.close().catch(() => {});
    }
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    const banner = parseGatewayBanner(await readBoundedGatewayLog());
    if (banner) {
      const now = Date.now();
      const gw: MementoWorkbuddyGateway = {
        ...banner,
        pid,
        startedAt: now,
        lastUsedAt: now,
        entry: cli.entry,
        credentials,
        ...(cwd ? { cwd } : {}),
      };
      if (await gatewayHealthy(gw)) {
        await writeGatewayFile(file, gw);
        return gw;
      }
    }
    if (!pidAlive(pid)) break;
  }
  try {
    process.kill(pid);
  } catch (err) {
    logDaemonDiagIfUnexpected("workbuddy.killPid", err, { pid });
  }
  const detail = summarizeGatewayLog(await readBoundedGatewayLog());
  throw new Error(`WorkBuddy gateway did not come up (see ${logPath})${detail ? `: ${detail}` : ""}`);
}

/** The process's command line ("" when it is gone or can't be read). */
function processCommandLine(pid: number): Promise<string> {
  return new Promise((resolve) => {
    const done = (err: Error | null, out: string | Buffer) => resolve(err ? "" : String(out).trim());
    if (process.platform === "win32") {
      execFile(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { windowsHide: true, timeout: 8000 },
        done,
      );
    } else {
      execFile("ps", ["-ww", "-p", String(pid), "-o", "command="], { timeout: 3000 }, done);
    }
  });
}

/**
 * Stops a gateway memento started, after checking the pid still belongs to it (pids get reused after a reboot).
 * Returns whether it is gone: stopped, already exited, or the pid now another program's. False when it is still
 * running or its command line couldn't be read.
 */
async function killGateway(gw: MementoWorkbuddyGateway, cli: Pick<WorkbuddyLiteCli, "entry">): Promise<boolean> {
  if (!pidAlive(gw.pid)) return true;
  const cmd = await processCommandLine(gw.pid);
  if (!cmd) return !pidAlive(gw.pid);
  // Gateways from before 1.0.72 didn't record their CLI: it was the one installed now.
  const expectedEntry = gw.entry ?? cli.entry;
  const cmdNorm = process.platform === "win32" ? cmd.toLowerCase() : cmd;
  const entryNorm = process.platform === "win32" ? expectedEntry.toLowerCase() : expectedEntry;
  if (!cmdNorm.includes("--serve") || !cmdNorm.includes(entryNorm)) return true;
  if (process.platform === "win32") {
    const killedViaTaskkill = await new Promise<boolean>((resolve) => {
      execFile("taskkill", ["/F", "/T", "/PID", String(gw.pid)], { windowsHide: true, timeout: 5000 }, (err) => {
        resolve(!err);
      });
    });
    if (!killedViaTaskkill && pidAlive(gw.pid)) {
      try {
        process.kill(gw.pid, "SIGKILL");
      } catch (err) {
        logDaemonDiagIfUnexpected("workbuddy.stopGateway.winSigkill", err, { pid: gw.pid });
      }
    }
    for (let i = 0; i < 10 && pidAlive(gw.pid); i++) await new Promise((r) => setTimeout(r, 50));
    return !pidAlive(gw.pid);
  }
  try {
    process.kill(gw.pid, "SIGTERM");
  } catch {
    return !pidAlive(gw.pid);
  }
  for (let i = 0; i < 10 && pidAlive(gw.pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (pidAlive(gw.pid)) {
    try {
      process.kill(gw.pid, "SIGKILL");
    } catch (err) {
      logDaemonDiagIfUnexpected("workbuddy.stopGateway.posixSigkill", err, { pid: gw.pid });
    }
    for (let i = 0; i < 10 && pidAlive(gw.pid); i++) await new Promise((r) => setTimeout(r, 50));
  }
  return !pidAlive(gw.pid);
}

/** Starts in flight, per gateway file. */
const gatewayStarts = new Map<string, Promise<WorkbuddyGatewayHandle>>();

/**
 * Whether the only WorkBuddy login is in the memory of a shared gateway from before logins were kept
 * in a file. A directory gateway would then have to sign in again (from a phone nobody can), so tasks
 * stay on the shared one until it exits; the next gateway saves its login and directories take over.
 */
async function loginOnlyInSharedMemory(home: string): Promise<boolean> {
  if (await workbuddyGatewayLoginSaved(home)) return false;
  const shared = await readGatewayFile(workbuddyGatewayFile(home));
  if (shared?.credentials !== "memory" || !pidAlive(shared.pid)) return false;
  // Can't tell (busy or hung): keep the login rather than risk a sign-in.
  return (await gatewaySignedIn(shared)) !== false;
}

/** Whether the gateway has a WorkBuddy account signed in (null when it can't tell). */
async function gatewaySignedIn(gw: MementoWorkbuddyGateway): Promise<boolean | null> {
  const res = await fetch(`${gw.endpoint}/api/v1/auth/account/status`, {
    headers: workbuddyGatewayHeaders(gw.password),
    signal: AbortSignal.timeout(3000),
  }).catch(() => null);
  if (!res?.ok) return null;
  const data = (await res.json().catch(() => null)) as { data?: { authenticated?: unknown } } | null;
  return typeof data?.data?.authenticated === "boolean" ? data.data.authenticated : null;
}

/**
 * Makes sure the WorkBuddy gateway for `cwd` is running on WorkBuddy ≥ 5.8 and returns it
 * (null when WorkBuddy predates 5.8 or isn't installed). A gateway left by an earlier
 * daemon is reused, and a new one picks up the login its predecessor saved.
 */
export async function ensureWorkbuddyGateway(
  home = homeDir(),
  options: { cli?: WorkbuddyLiteCli | null; timeoutMs?: number; busy?: boolean; cwd?: string; inUse?: ReadonlySet<string> } = {},
): Promise<WorkbuddyGatewayHandle | null> {
  const cli = options.cli === undefined ? await resolveWorkbuddyLiteCli(home) : options.cli;
  if (!cli) return null;
  const credentials = (await workbuddyCliKeepsOwnLogin(cli.entry)) ? "own-file" : "memory";
  let cwd = options.cwd && credentials === "own-file" && isDirectory(options.cwd) ? canonicalDir(options.cwd) : undefined;
  if (cwd && (await loginOnlyInSharedMemory(home))) cwd = undefined;
  const file = workbuddyGatewayFileFor(cwd, home);
  const busy = !!options.busy || !!options.inUse?.has(file);
  let pending = gatewayStarts.get(file);
  if (!pending) {
    pending = (async (): Promise<WorkbuddyGatewayHandle> => {
      const existing = await readGatewayFile(file);
      if (existing) {
        if (existing.credentials && (await gatewayHealthy(existing))) {
          const move =
            existing.credentials === "memory" &&
            credentials === "own-file" &&
            !busy &&
            (await gatewaySignedIn(existing)) === false;
          if (!move) {
            const used = { ...existing, lastUsedAt: Date.now() };
            await writeGatewayFile(file, used).catch(() => {});
            return { ...used, file };
          }
        }
        await killGateway(existing, cli);
      }
      return { ...(await startGateway(home, cli, credentials, options.timeoutMs ?? 45_000, file, cwd)), file };
    })().finally(() => gatewayStarts.delete(file));
    gatewayStarts.set(file, pending);
  }
  return pending;
}

/** Marks a gateway as just used (a task on it finished), so the idle clock starts from now. */
export async function touchWorkbuddyGateway(file: string): Promise<void> {
  const gw = await readGatewayFile(file);
  if (gw) await writeGatewayFile(file, { ...gw, lastUsedAt: Date.now() }).catch(() => {});
}

/** Stops a gateway memento started and forgets it (its login stays in its credential file). Returns whether it is gone. */
export async function stopWorkbuddyGateway(file: string, home = homeDir()): Promise<boolean> {
  if (gatewayStarts.has(file)) return false;
  const gw = await readGatewayFile(file);
  if (!gw) return true;
  const entry = gw.entry ?? (await resolveWorkbuddyLiteCli(home))?.entry;
  if (!entry || !(await killGateway(gw, { entry }))) return false;
  await unlink(file).catch(() => {});
  return true;
}

/**
 * Stops directory gateways nobody has used for `idleMs`, then the least recently used beyond `max`;
 * never one in `inUse`. The shared gateway goes too once idle, but only while logins are kept in a file
 * (a login in its memory would be lost). Returns the files of the gateways stopped.
 */
export async function reapWorkbuddyGateways(
  home = homeDir(),
  options: { inUse?: ReadonlySet<string>; idleMs?: number; max?: number; cli?: WorkbuddyLiteCli | null; now?: number } = {},
): Promise<string[]> {
  const cli = options.cli === undefined ? await resolveWorkbuddyLiteCli(home) : options.cli;
  const inUse = options.inUse ?? new Set<string>();
  const idleMs = options.idleMs ?? workbuddyGatewayIdleMs();
  const max = options.max ?? workbuddyGatewayMax();
  const now = options.now ?? Date.now();
  const dir = workbuddyGatewaysDir(home);
  const busy = (file: string) => inUse.has(file) || gatewayStarts.has(file);
  const idle = (gw: MementoWorkbuddyGateway) => now - (gw.lastUsedAt ?? gw.startedAt) >= idleMs;
  const stopped: string[] = [];
  const stop = async (file: string, gw: MementoWorkbuddyGateway) => {
    if (busy(file)) return false;
    const entry = gw.entry ?? cli?.entry;
    if (!entry || !(await killGateway(gw, { entry }))) return false;
    await unlink(file).catch(() => {});
    stopped.push(file);
    return true;
  };

  const live: { file: string; gw: MementoWorkbuddyGateway }[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    const gw = await readGatewayFile(file);
    if (!gw) continue;
    if (!busy(file) && !pidAlive(gw.pid)) {
      await unlink(file).catch(() => {});
      continue;
    }
    if (idle(gw) && (await stop(file, gw))) continue;
    live.push({ file, gw });
  }
  const lastUsed = (gw: MementoWorkbuddyGateway) => gw.lastUsedAt ?? gw.startedAt;
  const spare = live.filter((g) => !busy(g.file)).sort((a, b) => lastUsed(a.gw) - lastUsed(b.gw));
  for (let extra = live.length - max; extra > 0 && spare.length; ) {
    const g = spare.shift()!;
    if (await stop(g.file, g.gw)) extra--;
  }

  const sharedFile = workbuddyGatewayFile(home);
  const shared = cli && !busy(sharedFile) ? await readGatewayFile(sharedFile) : null;
  if (shared?.credentials === "own-file" && pidAlive(shared.pid) && idle(shared) && (await workbuddyCliKeepsOwnLogin(cli!.entry))) {
    await stop(sharedFile, shared);
  }
  return stopped;
}

/**
 * Cancels an active session on WorkBuddy gateway.
 * Directly called by daemon upon task cancellation so that abort doesn't depend on a dying child process.
 */
export async function cancelWorkbuddySession(sessionId: string, home = homeDir(), file = workbuddyGatewayFile(home)): Promise<boolean> {
  if (!sessionId) return false;
  try {
    const managed = await readGatewayFile(file);
    let endpoint = "";
    let authHeaders: Record<string, string> = {};
    if (managed && (await gatewayHealthy(managed))) {
      endpoint = managed.endpoint;
      authHeaders = workbuddyGatewayHeaders(managed.password);
    } else {
      const native = await discoverWorkbuddyGateway(home);
      if (native) {
        endpoint = native.endpoint;
      }
    }
    if (!endpoint) return false;

    const connRes = await fetch(`${endpoint}/api/v1/acp/connect`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...authHeaders,
      },
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    const connData = (await connRes?.json().catch(() => null)) as { connectionId?: string } | null;
    const connId = connData?.connectionId;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...authHeaders,
      ...(connId ? { "acp-connection-id": connId } : {}),
    };

    await fetch(`${endpoint}/api/v1/acp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientInfo: { name: "memento", version: process.env.MEMENTO_DESKTOP_VERSION || "0.0.0" },
          clientCapabilities: {},
        },
      }),
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);

    const res = await fetch(`${endpoint}/api/v1/acp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId },
      }),
      signal: AbortSignal.timeout(2000),
    }).catch(() => null);

    return !!res?.ok;
  } catch {
    return false;
  }
}
