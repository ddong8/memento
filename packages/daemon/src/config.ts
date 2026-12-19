import { chmodSync, statSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname, platform as osPlatform } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { managedPolicy } from "./managed-policy.js";
import { normalizeCustomAcpAgents, type AcpAgent } from "./acp-runner/protocol.js";

/** Tightens an existing credential file to 0o600 on POSIX if permissions are overly broad. */
function tightenSecretFileMode(filePath: string): void {
  if (process.platform === "win32") return;
  try {
    const st = statSync(filePath);
    if (st.isFile() && (st.mode & 0o777) !== 0o600) {
      chmodSync(filePath, 0o600);
    }
  } catch (err) {
    // Missing file or read-only filesystem: ignore
    logDaemonDiagIfUnexpected("config.tightenSecretFileMode", err, { path: filePath }, { extraExpectedCodes: ["EROFS"] });
  }
}

/** Atomically writes a sensitive credential file with 0o600 permissions on POSIX. */
async function writeSecretFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      chmodSync(tmp, 0o600);
    }
    await rename(tmp, filePath);
    if (process.platform !== "win32") {
      chmodSync(filePath, 0o600);
    }
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * The daemon's settings, in ~/.memento (collector.json, device_id, remote_exec_key).
 * The desktop app's embedded daemon and the standalone daemon read the same files,
 * so switching between them keeps the device's identity, token and remote-exec enrollment.
 */
export interface CollectorConfig {
  serverUrl: string;
  token: string;
  deviceId: string;
  /** "haixingdeMac-mini (Darwin)": what the server shows the device as. */
  deviceName: string;
  /** "Darwin" | "Windows" | "Linux" */
  platform: string;
  remoteExecKey?: string;
  /**
   * Each server hands out its own remote-exec key (单机模式 and the cloud are two servers). One key for both
   * meant every switch started with the other server's key, refused (4003) until a heartbeat brought the
   * right one. Keyed by server origin (serverOrigin()).
   */
  remoteExecKeys?: Record<string, string>;
  extraWatchDirs: string[];
  /** Where the web app is when it isn't on the server's own origin (self-hosted: :3001 next to the API on :8001). */
  webUrl?: string;
  /** Last visited route in the client (e.g. /app, /ask, /inbox) to restore on relaunch. */
  lastRoute?: string;
  /** Desktop frosted glass / native vibrancy window effect (default true). */
  glassEnabled?: boolean;
  /** User-registered custom ACP agents (e.g. `{ id, label, bins, args }`). */
  customAcpAgents?: AcpAgent[];
}

export const DEFAULT_SERVER_URL = "https://mem.ihasy.com";

/** A server's identity for its exec key: the origin, localhost and 127.0.0.1 being the same machine. */
export function serverOrigin(url: string): string {
  try {
    return new URL(url).origin.replace("://localhost", "://127.0.0.1");
  } catch {
    return url.trim().replace(/\/+$/, "");
  }
}

/** The real home directory, also from inside a sandboxed macOS app container. */
export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") return env.USERPROFILE ?? env.HOME ?? "C:\\Users\\Default";
  const home = env.HOME ?? "/";
  if (process.platform === "darwin" && home.includes("/Library/Containers/")) {
    const [outer] = home.split("/Library/Containers/");
    if (outer) return outer;
  }
  return home;
}

export const mementoDir = (home = homeDir()) => join(home, ".memento");
export const configPaths = (home = homeDir()) => {
  const dir = mementoDir(home);
  return {
    dir,
    config: join(dir, "collector.json"),
    legacyJson: join(dir, "config.json"),
    legacyToml: join(dir, "config.toml"),
    deviceId: join(dir, "device_id"),
    remoteExecKey: join(dir, "remote_exec_key"),
  };
};

export function platformLabel(p: NodeJS.Platform = osPlatform()): string {
  if (p === "darwin") return "Darwin";
  if (p === "win32") return "Windows";
  if (p === "linux") return "Linux";
  return p;
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

function newDeviceId(): string {
  // Existing devices already carry ids of this shape; new ones match them.
  const now = BigInt(Date.now()) * 1000n;
  return `memento-${now.toString(16)}-${randomBytes(4).toString("hex")}`;
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Load from disk, environment, then defaults — in that order of precedence. */
export async function loadConfig(options: { home?: string; env?: NodeJS.ProcessEnv } = {}): Promise<CollectorConfig> {
  const env = options.env ?? process.env;
  const paths = configPaths(options.home ?? homeDir(env));
  let serverUrl = env.MEMENTO_SERVER_URL ?? DEFAULT_SERVER_URL;
  let token = env.MEMENTO_SERVER_TOKEN ?? "";
  let execKey = env.MEMENTO_REMOTE_EXEC_KEY;
  const extraWatchDirs: string[] = [];
  let webUrl = env.MEMENTO_WEB_URL || undefined;
  let lastRoute: string | undefined;
  let glassEnabled: boolean | undefined;
  let customAcpAgents: AcpAgent[] | undefined;
  let execKeys: Record<string, string> = {};

  let deviceId = (await readText(paths.deviceId))?.trim() ?? "";
  if (!deviceId) {
    deviceId = newDeviceId();
    try {
      await writeSecretFile(paths.deviceId, deviceId);
    } catch (err) {
      // A read-only home still gets an id for this run.
      logDaemonDiagIfUnexpected("config.writeDeviceId", err, { path: paths.deviceId });
    }
  }

  tightenSecretFileMode(paths.remoteExecKey);
  if (!execKey) execKey = (await readText(paths.remoteExecKey))?.trim() || undefined;

  tightenSecretFileMode(paths.config);
  const json = await readText(paths.config);
  if (json === undefined) tightenSecretFileMode(paths.legacyJson);
  const legacy = json === undefined ? await readText(paths.legacyJson) : undefined;
  try {
    if (json !== undefined || legacy !== undefined) {
      const map = JSON.parse((json ?? legacy)!) as Record<string, unknown>;
      if (nonEmpty(map.server_url)) serverUrl = map.server_url;
      if (nonEmpty(map.token)) token = map.token;
      else if (nonEmpty(map.server_token)) token = map.server_token;
      if (json !== undefined) {
        if (nonEmpty(map.remote_exec_key)) execKey = map.remote_exec_key;
        execKeys = readExecKeys(map.remote_exec_keys);
        if (Array.isArray(map.extra_watch_dirs)) extraWatchDirs.push(...map.extra_watch_dirs.filter(nonEmpty));
        if (!webUrl && nonEmpty(map.web_url)) webUrl = map.web_url;
        if (nonEmpty(map.last_route)) lastRoute = map.last_route;
        if (typeof map.glass_enabled === "boolean") glassEnabled = map.glass_enabled;
        const customAcp = normalizeCustomAcpAgents(map.custom_acp_agents);
        if (customAcp.length) customAcpAgents = customAcp;
      } else if (nonEmpty(map.obsidian_vault_path)) {
        extraWatchDirs.push(map.obsidian_vault_path);
      }
    } else {
      tightenSecretFileMode(paths.legacyToml);
      const toml = await readText(paths.legacyToml);
      for (const line of toml?.split("\n") ?? []) {
        const t = line.trim();
        const value = () => t.split("=").pop()!.trim().replace(/["']/g, "");
        if (t.startsWith("url") && t.includes("=") && value()) serverUrl = value();
        else if (t.startsWith("token") && t.includes("=") && value()) token = value();
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("config.readConfigFile", err);
  }

  // The company's IT fixed the server on this computer (managed-policy.ts): it wins over everything
  const managed = managedPolicy(env).serverUrl;
  if (managed) serverUrl = managed;

  // The key this server gave; the single legacy key only when no per-server keys were kept yet (it was
  // the key of whichever server the device used last)
  const origin = serverOrigin(serverUrl);
  if (env.MEMENTO_REMOTE_EXEC_KEY) execKey = env.MEMENTO_REMOTE_EXEC_KEY;
  else if (Object.keys(execKeys).length) execKey = execKeys[origin];
  else if (execKey) execKeys = { [origin]: execKey };

  const plat = platformLabel();
  return {
    serverUrl: serverUrl.replace(/\/+$/, ""),
    token,
    deviceId,
    deviceName: `${hostname()} (${plat})`,
    platform: plat,
    remoteExecKey: execKey || undefined,
    ...(Object.keys(execKeys).length ? { remoteExecKeys: execKeys } : {}),
    extraWatchDirs,
    ...(webUrl ? { webUrl: webUrl.replace(/\/+$/, "") } : {}),
    ...(lastRoute ? { lastRoute } : {}),
    ...(glassEnabled !== undefined ? { glassEnabled } : {}),
    ...(customAcpAgents?.length ? { customAcpAgents } : {}),
  };
}

/**
 * The config with the remote-exec key a heartbeat returned, or null when there is nothing to change (no
 * key, or the one already held). The server only hands one out once remote execution is on, which can be
 * long after the daemon started.
 */
export function withRemoteExecKey(config: CollectorConfig, key: string | undefined): CollectorConfig | null {
  if (!key || key === config.remoteExecKey) return null;
  return { ...config, remoteExecKey: key, remoteExecKeys: { ...(config.remoteExecKeys ?? {}), [serverOrigin(config.serverUrl)]: key } };
}

function readExecKeys(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => nonEmpty(e[1])));
}

/**
 * Writes the config. The desktop app keeps its own copy in memory and saves it whole: its exec keys may be
 * older than what the daemon has saved since, so the file's keys win unless `freshExecKey` (the daemon just
 * got this server's key from a heartbeat).
 */
export async function saveConfig(config: CollectorConfig, home = homeDir(), opts: { freshExecKey?: boolean } = {}): Promise<void> {
  const paths = configPaths(home);
  await mkdir(paths.dir, { recursive: true });
  let onDisk: Record<string, string> = {};
  try {
    onDisk = readExecKeys((JSON.parse((await readText(paths.config)) ?? "{}") as Record<string, unknown>).remote_exec_keys);
  } catch {
    onDisk = {};
  }
  const origin = serverOrigin(config.serverUrl);
  const keys: Record<string, string> = { ...(config.remoteExecKeys ?? {}), ...onDisk };
  if (config.remoteExecKey && (opts.freshExecKey || !keys[origin])) keys[origin] = config.remoteExecKey;
  const currentKey = keys[origin];
  const data = {
    server_url: config.serverUrl,
    token: config.token,
    device_id: config.deviceId,
    device_name: config.deviceName,
    platform: config.platform,
    ...(currentKey ? { remote_exec_key: currentKey } : {}),
    ...(Object.keys(keys).length ? { remote_exec_keys: keys } : {}),
    extra_watch_dirs: config.extraWatchDirs,
    ...(config.webUrl ? { web_url: config.webUrl } : {}),
    ...(config.lastRoute ? { last_route: config.lastRoute } : {}),
    ...(config.glassEnabled !== undefined ? { glass_enabled: config.glassEnabled } : {}),
    ...(config.customAcpAgents?.length ? { custom_acp_agents: config.customAcpAgents } : {}),
    updated_at: new Date().toISOString(),
  };
  await writeSecretFile(paths.config, JSON.stringify(data, null, 2));
  if (currentKey) await writeSecretFile(paths.remoteExecKey, currentKey);
}
