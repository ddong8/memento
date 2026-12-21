import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { homeDir, mementoDir } from "../config.js";

/** The `authentication.id` memento's gateway runs under: the CLI names its credential file after it. */
export const WORKBUDDY_GATEWAY_AUTH_ID = "memento-gateway";

/** Where the runner finds the shared gateway (0600, it holds the gateway password). */
export const workbuddyGatewayFile = (home = homeDir()) => join(mementoDir(home), "workbuddy-gateway.json");
/** One file per directory gateway, named by a hash of the directory. */
export const workbuddyGatewaysDir = (home = homeDir()) => join(mementoDir(home), "workbuddy-gateways");
/** The gateway's CLI config, sessions and logs; deliberately not `~/.workbuddy` (that one is the app's). */
export const workbuddyCliDir = (home = homeDir()) => join(mementoDir(home), "workbuddy-cli");

export function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** The path the CLI sees for a directory (it canonicalises with realpath too). */
export function canonicalDir(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/** Whether the file belongs to a directory gateway (not the shared one). */
export const isWorkbuddyDirGateway = (file: string, home = homeDir()) => dirname(file) === workbuddyGatewaysDir(home);

/** The file of the gateway serving `cwd` (the shared one without a directory). */
export function workbuddyGatewayFileFor(cwd: string | undefined, home = homeDir()): string {
  if (!cwd) return workbuddyGatewayFile(home);
  const key = createHash("sha256").update(canonicalDir(cwd)).digest("hex").slice(0, 16);
  return join(workbuddyGatewaysDir(home), `${key}.json`);
}

/** How long a directory gateway may sit idle before it is stopped (MEMENTO_WORKBUDDY_GATEWAY_IDLE_MINUTES, default 30). */
export function workbuddyGatewayIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const minutes = Number(env.MEMENTO_WORKBUDDY_GATEWAY_IDLE_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 30) * 60_000;
}

/** How many directory gateways may run at once (MEMENTO_WORKBUDDY_GATEWAY_MAX, default 4); busy ones are never stopped. */
export function workbuddyGatewayMax(env: NodeJS.ProcessEnv = process.env): number {
  const max = Math.floor(Number(env.MEMENTO_WORKBUDDY_GATEWAY_MAX));
  return Number.isFinite(max) && max > 0 ? max : 4;
}

/** Headers every request to memento's WorkBuddy gateway needs. */
export const workbuddyGatewayHeaders = (password: string): Record<string, string> => ({
  Authorization: `Bearer ${password}`,
  "x-codebuddy-request": "1",
});

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/** Where WorkBuddy saves logins: `<CodeBuddyExtension>/Data/Public/auth` (the CLI's FilePathService.getBasePath). */
export function workbuddyAuthDir(home = homeDir(), platform: NodeJS.Platform = process.platform): string {
  const base =
    platform === "darwin"
      ? join(home, "Library", "Application Support", "CodeBuddyExtension")
      : platform === "win32"
        ? join(home, "AppData", "Local", "CodeBuddyExtension")
        : join(home, ".local", "share", "CodeBuddyExtension");
  return join(base, "Data", "Public", "auth");
}

/**
 * Whether the gateways' own login file exists: `memento-gateway.info`, or with the suffix the CLI's
 * resolveCustomAuthId adds for a custom endpoint.
 */
export async function workbuddyGatewayLoginSaved(home = homeDir()): Promise<boolean> {
  const id = WORKBUDDY_GATEWAY_AUTH_ID;
  const names = await readdir(workbuddyAuthDir(home)).catch(() => [] as string[]);
  return names.some((n) => n === `${id}.info` || (n.startsWith(`${id}-`) && n.endsWith(".info")));
}

/** djb2 over the UTF-8 bytes, base 36, exactly as the CLI's compressWorkspacePathName hashes long names. */
function djb2Base36(text: string): string {
  let n = 5381;
  for (const b of Buffer.from(text, "utf8")) n = (33 * n) ^ b;
  return (n >>> 0).toString(36);
}

/** The CLI's folder name for a working directory under `projects/` (PathUtils.compressPath on 5.8.3). */
export function workbuddyProjectDirName(dir: string): string {
  const base = canonicalDir(dir).replace(/[/\\:]/g, "-").replace(/^-+/, "").replace(/-+$/, "").replace(/-+/g, "-");
  if (Buffer.byteLength(base, "utf8") <= 255) return base;
  let head = "";
  let bytes = 0;
  for (const ch of base) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > 180) break;
    bytes += n;
    head += ch;
  }
  return `${head}-${djb2Base36(base)}`;
}
