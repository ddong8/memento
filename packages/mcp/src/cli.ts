#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { logMcpDiagIfUnexpected } from "./diag-log.js";
import { RemoteClient, type RemoteCredentials } from "./remote.js";
import { createServer } from "./server.js";

/**
 * memento-mcp: Memento memory for AI tools over stdio.
 *
 *   memento-mcp                              server URL and device token from ~/.memento/collector.json
 *   memento-mcp --server URL --token TOKEN   a collector token or a JWT
 *
 * MEMENTO_SERVER_URL / MEMENTO_SERVER_TOKEN / MEMENTO_COLLECTOR_CONFIG work too.
 * MEMENTO_MCP_TOOLSETS / MEMENTO_MCP_DISABLE_TOOLSETS control which tool groups are registered.
 */
/**
 * Where the Memento app keeps this device's sign-in. The same home as the daemon's (packages/daemon
 * config.ts): on Windows USERPROFILE, since a HOME set by Git Bash or MSYS points somewhere else;
 * on macOS the real home also from inside an app sandbox.
 */
export function resolveMementoHome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  let home = platform === "win32" ? env.USERPROFILE || env.HOME || homedir() : env.HOME || homedir();
  if (platform === "darwin" && home.includes("/Library/Containers/")) home = home.split("/Library/Containers/")[0] || home;
  return home;
}

export function collectorConfigPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.MEMENTO_COLLECTOR_CONFIG) return env.MEMENTO_COLLECTOR_CONFIG;
  return join(resolveMementoHome(env, platform), ".memento", "collector.json");
}

function parseLegacyToml(text: string): { server?: string; token?: string } {
  const out: { server?: string; token?: string } = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(server_url|token)\s*=\s*["']([^"']+)["']/.exec(line);
    if (!m?.[1] || !m[2]) continue;
    if (m[1] === "server_url" && !out.server) out.server = m[2].trim();
    if (m[1] === "token" && !out.token) out.token = m[2].trim();
  }
  return out;
}

const RACY_STAT_WINDOW_MS = 50;
const MAX_CACHED_CONFIG_PATHS = 16;

interface CachedCollectorConfig {
  files: Array<{ path: string; sig: string }>;
  value: { server?: string; token?: string };
}

const collectorConfigCache = new Map<string, CachedCollectorConfig>();

/** Clears the cached collector config stat entries (for tests). */
export function clearCollectorConfigCache(): void {
  collectorConfigCache.clear();
}

function statConfigFile(filePath: string, now: number): { sig: string; racy: boolean } {
  try {
    const st = statSync(filePath);
    const racy = Math.abs(now - st.mtimeMs) < RACY_STAT_WINDOW_MS;
    return { sig: `${st.mtimeMs}:${st.size}`, racy };
  } catch {
    return { sig: "missing", racy: false };
  }
}

/**
 * Reads server_url and token from collector.json, falling back to legacy config.json / config.toml
 * in the same ~/.memento directory when fields are absent.
 * Uses a lightweight `statSync` (`mtimeMs` + `size`) cache with a racy-mtime guard so unchanged
 * files are not re-read and re-parsed on every MCP tool call.
 */
export async function readCollectorConfig(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<{ server?: string; token?: string }> {
  const primaryPath = collectorConfigPath(env, platform);
  const now = Date.now();
  const cached = collectorConfigCache.get(primaryPath);
  if (cached) {
    let valid = true;
    for (const f of cached.files) {
      const cur = statConfigFile(f.path, now);
      if (cur.racy || cur.sig !== f.sig) {
        valid = false;
        break;
      }
    }
    if (valid) return { ...cached.value };
  }

  const dir = dirname(primaryPath);
  const consulted: Array<{ path: string; sig: string }> = [];
  let server: string | undefined;
  let token: string | undefined;

  for (const jsonPath of [primaryPath, join(dir, "config.json")]) {
    consulted.push({ path: jsonPath, sig: statConfigFile(jsonPath, now).sig });
    try {
      const data = JSON.parse(await readFile(jsonPath, "utf8")) as { server_url?: unknown; token?: unknown };
      if (!server && typeof data.server_url === "string" && data.server_url.trim()) server = data.server_url.trim();
      if (!token && typeof data.token === "string" && data.token.trim()) token = data.token.trim();
      if (server && token) {
        const value = { server, token };
        if (!collectorConfigCache.has(primaryPath) && collectorConfigCache.size >= MAX_CACHED_CONFIG_PATHS) {
          const oldest = collectorConfigCache.keys().next().value;
          if (oldest !== undefined) collectorConfigCache.delete(oldest);
        }
        collectorConfigCache.set(primaryPath, { files: consulted, value });
        return { ...value };
      }
    } catch (err) {
      logMcpDiagIfUnexpected("mcp.cli.readCollectorJson", err, { path: jsonPath });
    }
  }

  const tomlPath = join(dir, "config.toml");
  consulted.push({ path: tomlPath, sig: statConfigFile(tomlPath, now).sig });
  try {
    const legacy = parseLegacyToml(await readFile(tomlPath, "utf8"));
    if (!server && legacy.server) server = legacy.server;
    if (!token && legacy.token) token = legacy.token;
  } catch (err) {
    logMcpDiagIfUnexpected("mcp.cli.readLegacyToml", err, { path: tomlPath });
  }
  const value = { server, token };
  if (!collectorConfigCache.has(primaryPath) && collectorConfigCache.size >= MAX_CACHED_CONFIG_PATHS) {
    const oldest = collectorConfigCache.keys().next().value;
    if (oldest !== undefined) collectorConfigCache.delete(oldest);
  }
  collectorConfigCache.set(primaryPath, { files: consulted, value });
  return { ...value };
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq?.slice(name.length + 1);
}

export async function createConfiguredRemote(
  argv = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fetchImpl: typeof fetch = globalThis.fetch,
  initialCfg?: { server?: string; token?: string },
): Promise<RemoteClient> {
  const fixedServer = flag(argv, "--server") || env.MEMENTO_SERVER_URL;
  const fixedToken = flag(argv, "--token") || env.MEMENTO_SERVER_TOKEN;
  const cfg = fixedServer && fixedToken ? {} : (initialCfg ?? (await readCollectorConfig(env, platform)));
  const initialServer = fixedServer || cfg.server || "https://mem.ihasy.com";
  const initialToken = fixedToken || cfg.token || "";

  const configLoader =
    fixedServer && fixedToken
      ? undefined
      : async (): Promise<RemoteCredentials | undefined> => {
          const latest = await readCollectorConfig(env, platform);
          return {
            serverUrl: fixedServer || latest.server || initialServer,
            token: fixedToken || latest.token || "",
          };
        };

  return new RemoteClient(initialServer, initialToken, undefined, fetchImpl, configLoader ? { configLoader } : undefined);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const cfg = await readCollectorConfig();
  const remote = await createConfiguredRemote(argv, process.env, process.platform, globalThis.fetch, cfg);
  if (!flag(argv, "--token") && !process.env.MEMENTO_SERVER_TOKEN && !cfg.token) {
    console.error("memento-mcp: starting without a saved token; credentials will be loaded lazily once you sign in to Memento.");
  }
  const mcp = createServer(remote);
  await mcp.connect(new StdioServerTransport());
}

const invoked = (() => {
  if (process.env.MEMENTO_MCP_EMBEDDED) return false;
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invoked) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
