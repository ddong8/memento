import { homeDir } from "./config.js";
import {
  discoverWorkbuddyGateway,
  ensureWorkbuddyCliInstalled,
  expandWorkbuddyResourceDirs as expandWorkbuddyResourceDirsImpl,
  findWorkbuddyLiteCli,
  isWorkbuddyInstalled,
  parseActivationRecordVersion as parseActivationRecordVersionImpl,
  parseWindowsWorkbuddyHints as parseWindowsWorkbuddyHintsImpl,
  parseWindowsWorkbuddyRegCommand as parseWindowsWorkbuddyRegCommandImpl,
  resetWorkbuddyDiscoveryCache,
  resolveWorkbuddyLiteCli as resolveWorkbuddyLiteCliImpl,
  workbuddyBundledNode,
  workbuddyInstallDirs,
  workbuddyResourceDirs,
  type WorkbuddyGatewayInfo,
  type WorkbuddyLiteCli,
} from "./workbuddy/discovery.js";
import {
  cancelWorkbuddySession,
  ensureWorkbuddyGateway,
  parseGatewayBanner,
  reapWorkbuddyGateways,
  stopWorkbuddyGateway,
  touchWorkbuddyGateway,
  workbuddyCliKeepsOwnLogin,
  workbuddyGatewayEnv,
  type MementoWorkbuddyGateway,
  type WorkbuddyGatewayHandle,
} from "./workbuddy/gateway.js";
import {
  isWorkbuddyDirGateway,
  WORKBUDDY_GATEWAY_AUTH_ID,
  workbuddyAuthDir,
  workbuddyCliDir,
  workbuddyGatewayFile,
  workbuddyGatewayFileFor,
  workbuddyGatewayHeaders,
  workbuddyGatewayIdleMs,
  workbuddyGatewayLoginSaved,
  workbuddyGatewayMax,
  workbuddyGatewaysDir,
  workbuddyProjectDirName,
} from "./workbuddy/paths.js";
import {
  adoptWorkbuddySession as adoptWorkbuddySessionImpl,
  atomicCopyFile,
  findWorkbuddyDesktopSessionDir,
  hasWorkbuddyDesktopSession as hasWorkbuddyDesktopSessionImpl,
  resetWorkbuddyDesktopSessionCache,
  syncWorkbuddySessionToDesktop as syncWorkbuddySessionToDesktopImpl,
} from "./workbuddy/sessions.js";

/**
 * WorkBuddy (Tencent Cloud AI Agent) integration entrypoint:
 * - `workbuddy/paths.ts`     : auth/config/gateway file paths, headers, and workspace folder hashing
 * - `workbuddy/discovery.ts` : CLI wrapper install, native gateway probing, and ≥ 5.8 Lite CLI + runtime discovery
 * - `workbuddy/gateway.ts`   : managed ≥ 5.8 gateway lifecycle, login isolation, health checks, reaping, and cancellation
 * - `workbuddy/sessions.ts`  : atomic session copying, Desktop SQLite/folder sync, and cross-root session adoption
 */

export {
  atomicCopyFile,
  cancelWorkbuddySession,
  discoverWorkbuddyGateway,
  ensureWorkbuddyCliInstalled,
  ensureWorkbuddyGateway,
  findWorkbuddyDesktopSessionDir,
  findWorkbuddyLiteCli,
  isWorkbuddyDirGateway,
  isWorkbuddyInstalled,
  parseGatewayBanner,
  reapWorkbuddyGateways,
  resetWorkbuddyDesktopSessionCache,
  resetWorkbuddyDiscoveryCache,
  stopWorkbuddyGateway,
  touchWorkbuddyGateway,
  WORKBUDDY_GATEWAY_AUTH_ID,
  workbuddyAuthDir,
  workbuddyBundledNode,
  workbuddyCliDir,
  workbuddyCliKeepsOwnLogin,
  workbuddyGatewayEnv,
  workbuddyGatewayFile,
  workbuddyGatewayFileFor,
  workbuddyGatewayHeaders,
  workbuddyGatewayIdleMs,
  workbuddyGatewayLoginSaved,
  workbuddyGatewayMax,
  workbuddyGatewaysDir,
  workbuddyInstallDirs,
  workbuddyProjectDirName,
  workbuddyResourceDirs,
  type MementoWorkbuddyGateway,
  type WorkbuddyGatewayHandle,
  type WorkbuddyGatewayInfo,
  type WorkbuddyLiteCli,
};

/** Extracts the active version from WorkBuddy ≥ 5.12's Windows `activation.record` (or a `current` pointer file). */
export function parseActivationRecordVersion(text: string): string | null {
  return parseActivationRecordVersionImpl(text);
}

/** Expands a WorkBuddy install root into candidate `resources` directories across macOS, Windows, and Linux. */
export function expandWorkbuddyResourceDirs(installDir: string, platform: NodeJS.Platform = process.platform): string[] {
  return expandWorkbuddyResourceDirsImpl(installDir, platform);
}

/** Parses `reg query ...\\workbuddy\\shell\\open\\command /ve` output (locale-independent) into install dirs. */
export function parseWindowsWorkbuddyRegCommand(stdout: string): string[] {
  return parseWindowsWorkbuddyRegCommandImpl(stdout);
}

/** Parses Windows process paths & Uninstall registry hints into install dirs. */
export function parseWindowsWorkbuddyHints(lines: string[]): string[] {
  return parseWindowsWorkbuddyHintsImpl(lines);
}

/** Full async WorkBuddy ≥ 5.8 CLI & Node runtime resolution across standard, versioned, and registry paths. */
export async function resolveWorkbuddyLiteCli(
  home = homeDir(),
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): Promise<WorkbuddyLiteCli | null> {
  return resolveWorkbuddyLiteCliImpl(home, env, platform);
}

/** Synchronous check whether `~/.workbuddy/projects` already holds `<sessionId>.jsonl`. */
export function hasWorkbuddyDesktopSession(sessionId: string, home = homeDir()): boolean {
  return hasWorkbuddyDesktopSessionImpl(sessionId, home);
}

/** Lets `cwd`'s gateway resume a session that ran in another directory or in native WorkBuddy Desktop / CodeBuddy CLI. */
export async function adoptWorkbuddySession(sessionId: string, cwd: string, home = homeDir()): Promise<boolean> {
  return adoptWorkbuddySessionImpl(sessionId, cwd, home);
}

/** Syncs a session run on Memento's managed WorkBuddy gateway back into WorkBuddy Desktop's own store. */
export async function syncWorkbuddySessionToDesktop(
  sessionId: string,
  opts: { cwd?: string; gatewayCwd?: string; title?: string; home?: string; status?: "running" | "completed" } = {},
): Promise<{ synced: boolean; targetPath?: string; dbUpdated?: boolean }> {
  return syncWorkbuddySessionToDesktopImpl(sessionId, opts);
}
