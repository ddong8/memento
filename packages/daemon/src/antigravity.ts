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

let cached: { env: Record<string, string>; at: number } | undefined;

/**
 * Where the running Antigravity app's language server listens, with its CSRF
 * token; null when Antigravity isn't running. On macOS the app
 * is started when it's installed but closed.
 */
export async function discoverAntigravityEnv(forceRefresh = false): Promise<Record<string, string> | null> {
  if (!forceRefresh && cached && Date.now() - cached.at < 30_000) return cached.env;
  cached = undefined;
  try {
    const ls = await findAntigravityLanguageServer({ launch: true, forceRefresh });
    if (!ls) return null;
    // No token to be had (Antigravity 2.34+ keeps it to its own processes, isAppAuthRejection): every
    // agentapi call would be turned down, so tasks go to Google's CLI as on a machine without the app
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
    return null;
  }
}
