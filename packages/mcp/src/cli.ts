#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { RemoteClient, type RemoteCredentials } from "./remote.js";
import { createServer } from "./server.js";

/**
 * memento-mcp: Memento memory for AI tools over stdio.
 *
 *   memento-mcp                              server URL and device token from ~/.memento/collector.json
 *   memento-mcp --server URL --token TOKEN   a collector token or a JWT
 *
 * MEMENTO_SERVER_URL / MEMENTO_SERVER_TOKEN / MEMENTO_COLLECTOR_CONFIG work too.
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

/**
 * Reads server_url and token from collector.json, falling back to legacy config.json / config.toml
 * in the same ~/.memento directory when fields are absent.
 */
export async function readCollectorConfig(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<{ server?: string; token?: string }> {
  const primaryPath = collectorConfigPath(env, platform);
  const dir = dirname(primaryPath);
  let server: string | undefined;
  let token: string | undefined;

  for (const jsonPath of [primaryPath, join(dir, "config.json")]) {
    try {
      const data = JSON.parse(await readFile(jsonPath, "utf8")) as { server_url?: unknown; token?: unknown };
      if (!server && typeof data.server_url === "string" && data.server_url.trim()) server = data.server_url.trim();
      if (!token && typeof data.token === "string" && data.token.trim()) token = data.token.trim();
      if (server && token) return { server, token };
    } catch {
      // try next fallback file
    }
  }

  try {
    const legacy = parseLegacyToml(await readFile(join(dir, "config.toml"), "utf8"));
    if (!server && legacy.server) server = legacy.server;
    if (!token && legacy.token) token = legacy.token;
  } catch {
    // no legacy toml
  }
  return { server, token };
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
): Promise<RemoteClient> {
  const fixedServer = flag(argv, "--server") || env.MEMENTO_SERVER_URL;
  const fixedToken = flag(argv, "--token") || env.MEMENTO_SERVER_TOKEN;
  const cfg = await readCollectorConfig(env, platform);
  const initialServer = fixedServer || cfg.server || "https://mem.ihasy.com";
  const initialToken = fixedToken || cfg.token || "";

  const configLoader = async (): Promise<RemoteCredentials | undefined> => {
    const latest = await readCollectorConfig(env, platform);
    return {
      serverUrl: fixedServer || latest.server || initialServer,
      token: fixedToken || latest.token || "",
    };
  };

  return new RemoteClient(initialServer, initialToken, undefined, fetchImpl, { configLoader });
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const remote = await createConfiguredRemote(argv);
  const cfg = await readCollectorConfig();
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
