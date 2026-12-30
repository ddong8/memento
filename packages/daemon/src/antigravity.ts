import {
  AgyCliTranscriptTailer,
  agyCliOpenBackgroundTasks,
  openBackgroundTasks,
  openBackgroundTasksFromFile,
} from "./antigravity/background.js";
import {
  agyAcpRunner,
  antigravityExecutable,
  ensureAgyCliInstalled,
  ensureOfficialAgyCli,
  isAppAuthRejection,
  officialAgyCli,
  officialAgySupportsAcp,
  resetAgyAcpSupportCache,
} from "./antigravity/cli.js";
import {
  findAntigravityLanguageServer,
  parseNetstatListeningPorts,
  parseWindowsLanguageServer,
  refreshAntigravityMcpServers,
  WINDOWS_LS_REPORT,
} from "./antigravity/language-server.js";
import {
  antigravityCliHasConversation,
  antigravityDesktopHasConversation,
  antigravityDesktopStorePresent,
  antigravityDesktopTranscriptContext,
  bindAntigravitySessionProject,
  patchTrajectoryMetadataProjectId,
  resolveAntigravityDesktopProjectId,
  selectAntigravityAppDataDir,
} from "./antigravity/store.js";
import {
  extractTitleFromTranscript,
  extractUserTitleFromText,
  extractXmlTagBlock,
  getAntigravitySessionInfo,
  getAntigravityWorkspaces,
  healAllAntigravitySessions,
  healAntigravitySession,
  isJunkAntigravityTitle,
  resetHealFailureCache,
  stripXmlTagBlock,
  updateAntigravitySessionTitle,
} from "./antigravity/titles.js";
import type { AntigravityAppDataDir, AntigravityLanguageServer, AntigravitySessionInfo } from "./antigravity/types.js";

/**
 * Google Antigravity integration entrypoint:
 * - `antigravity/types.ts`           : shared types and transcript path lookup
 * - `antigravity/titles.ts`          : conversation_summaries metadata cache, title extraction and healing
 * - `antigravity/store.ts`           : app-data-dir routing, Desktop project resolution/binding, and transcript preamble
 * - `antigravity/background.ts`      : background task / subagent scanners and `AgyCliTranscriptTailer`
 * - `antigravity/cli.ts`             : runner installation, official `agy` CLI discovery/install, and ACP support probe
 * - `antigravity/language-server.ts` : running language_server discovery, Windows process parsing, and MCP refresh
 */

export {
  AgyCliTranscriptTailer,
  agyAcpRunner,
  agyCliOpenBackgroundTasks,
  antigravityCliHasConversation,
  antigravityDesktopHasConversation,
  antigravityDesktopStorePresent,
  antigravityDesktopTranscriptContext,
  antigravityExecutable,
  bindAntigravitySessionProject,
  ensureAgyCliInstalled,
  ensureOfficialAgyCli,
  extractTitleFromTranscript,
  extractUserTitleFromText,
  extractXmlTagBlock,
  findAntigravityLanguageServer,
  getAntigravitySessionInfo,
  getAntigravityWorkspaces,
  healAllAntigravitySessions,
  healAntigravitySession,
  isAppAuthRejection,
  isJunkAntigravityTitle,
  officialAgyCli,
  officialAgySupportsAcp,
  openBackgroundTasks,
  openBackgroundTasksFromFile,
  parseNetstatListeningPorts,
  parseWindowsLanguageServer,
  patchTrajectoryMetadataProjectId,
  refreshAntigravityMcpServers,
  resetAgyAcpSupportCache,
  resetHealFailureCache,
  resolveAntigravityDesktopProjectId,
  selectAntigravityAppDataDir,
  stripXmlTagBlock,
  updateAntigravitySessionTitle,
  WINDOWS_LS_REPORT,
  type AntigravityAppDataDir,
  type AntigravityLanguageServer,
  type AntigravitySessionInfo,
};

const ANTIGRAVITY_ENV_POSITIVE_TTL_MS = 30_000;
const ANTIGRAVITY_ENV_NEGATIVE_TTL_MS = 5 * 60_000;
let cached: { env: Record<string, string> | null; at: number } | undefined;

export function resetAntigravityEnvCache(): void {
  cached = undefined;
}

/**
 * Where the running Antigravity app's language server listens, with its CSRF
 * token; null when Antigravity isn't running or doesn't expose a CSRF token
 * (Antigravity 2.34+). Caches both positive (30s) and negative (5m) probes so
 * task dispatch doesn't burn ~1.1s re-probing an unreachable desktop RPC on every run.
 */
export async function discoverAntigravityEnv(forceRefresh = false): Promise<Record<string, string> | null> {
  if (!forceRefresh && cached) {
    const ttl = cached.env ? ANTIGRAVITY_ENV_POSITIVE_TTL_MS : ANTIGRAVITY_ENV_NEGATIVE_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached.env;
  }
  cached = undefined;
  try {
    const ls = await findAntigravityLanguageServer({ launch: true, forceRefresh });
    if (!ls) {
      cached = { env: null, at: Date.now() };
      return null;
    }
    // No token to be had (Antigravity 2.34+ keeps it to its own processes, isAppAuthRejection): every
    // agentapi call would be turned down, so tasks go to Google's CLI as on a machine without the app.
    if (!ls.csrf) cached = { env: null, at: Date.now() };
    if (!ls.csrf) return null;
    const env: Record<string, string> = { ANTIGRAVITY_LS_ADDRESS: `localhost:${ls.port}` };
    if (ls.csrf) env.ANTIGRAVITY_CSRF_TOKEN = ls.csrf;
    // The runner's agentapi, for an app installed somewhere other than the default folder
    if (ls.binary) env.ANTIGRAVITY_LS_BINARY = ls.binary;
    // No ANTIGRAVITY_PROJECT_ID: the runner picks the project for the task's folder (projectForFolder).
    // Forwarding the desktop app's most-recently-created project id caused tasks to land in the wrong workspace.
    cached = { env, at: Date.now() };
    return env;
  } catch {
    cached = { env: null, at: Date.now() };
    return null;
  }
}
