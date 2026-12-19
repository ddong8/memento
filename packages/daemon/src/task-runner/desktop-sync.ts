import { cleanSessionId } from "../agent-stream.js";
import {
  bindAntigravitySessionProject,
  extractUserTitleFromText,
  resolveAntigravityDesktopProjectId,
  updateAntigravitySessionTitle,
  type AntigravityAppDataDir,
} from "../antigravity.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";

export interface SyncAntigravityDesktopOpts {
  officialAgy: boolean;
  wasCancelled: boolean;
  finalExitCode: number;
  parserSessionId?: string;
  resolvedSessionId?: string | null;
  appDataDir?: AntigravityAppDataDir;
  workDir?: string;
  titleText: string;
  userQuestionText: string;
  prompt: string;
}

/**
 * Keeps Google agy CLI's local conversation title & Desktop project aligned with Memento
 * (R-TITLE-CONSISTENT, R-BIDIRECTIONAL-SYNC), even when the user stopped a turn mid-flight
 * so the partial session still binds to the right Desktop project.
 */
export function syncAntigravityDesktopSession(opts: SyncAntigravityDesktopOpts): void {
  const finalAgySid =
    opts.officialAgy && (opts.finalExitCode === 0 || opts.wasCancelled)
      ? (cleanSessionId(opts.parserSessionId) ?? (opts.resolvedSessionId ? cleanSessionId(opts.resolvedSessionId) : undefined))
      : undefined;
  if (!finalAgySid) return;
  const desiredTitle = opts.titleText.trim() || extractUserTitleFromText(opts.userQuestionText || opts.prompt);
  if (desiredTitle) {
    try {
      updateAntigravitySessionTitle(finalAgySid, desiredTitle);
    } catch (err) {
      logDaemonDiagIfUnexpected("task-runner.syncAgyTitle", err, { sessionId: finalAgySid });
    }
  }
  if (opts.appDataDir === "antigravity" && opts.workDir) {
    try {
      const projectId = resolveAntigravityDesktopProjectId(opts.workDir);
      if (projectId) bindAntigravitySessionProject(finalAgySid, projectId, "antigravity");
    } catch (err) {
      logDaemonDiagIfUnexpected("task-runner.bindAgyProject", err, { sessionId: finalAgySid });
    }
  }
}

export type WorkbuddyDesktopSyncFn = (
  sessionId: string,
  options: { cwd?: string; gatewayCwd: string; title?: string; status: "running" | "completed" },
) => Promise<{ synced: boolean; dbUpdated?: boolean }>;

export interface WorkbuddyDesktopSyncHandle {
  stop(): void;
  syncFinal(resolvedSid: string | null): Promise<void>;
}

export interface CreateWorkbuddyDesktopSyncOpts {
  workDir?: string;
  managedCwd?: string;
  titleText: string;
  userQuestionText: string;
  prompt: string;
  isCancelled: () => boolean;
  getLiveSessionId: () => string | null;
  syncToDesktop: WorkbuddyDesktopSyncFn;
  log: (message: string) => void;
  intervalMs?: number;
}

/**
 * Periodically mirrors active WorkBuddy managed-gateway transcripts into WorkBuddy Desktop
 * during long runs and flushes a final `"completed"` snapshot when the task ends.
 */
export function createWorkbuddyDesktopSync(opts: CreateWorkbuddyDesktopSyncOpts): WorkbuddyDesktopSyncHandle {
  const { managedCwd, workDir, syncToDesktop, log } = opts;
  if (!managedCwd) {
    return {
      stop: () => {},
      syncFinal: async () => {},
    };
  }
  const wbTitle = opts.titleText.trim() || extractUserTitleFromText(opts.userQuestionText || opts.prompt);
  let inFlight = false;
  let timer: NodeJS.Timeout | undefined = setInterval(() => {
    if (inFlight || opts.isCancelled()) return;
    const liveSid = opts.getLiveSessionId();
    if (!liveSid) return;
    inFlight = true;
    void syncToDesktop(liveSid, {
      cwd: workDir,
      gatewayCwd: managedCwd,
      title: wbTitle,
      status: "running",
    })
      .catch(() => {})
      .finally(() => {
        inFlight = false;
      });
  }, opts.intervalMs ?? 6_000);
  timer.unref?.();

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const syncFinal = async (resolvedSid: string | null) => {
    stop();
    const wbSid = resolvedSid ?? opts.getLiveSessionId();
    if (!wbSid) return;
    await syncToDesktop(wbSid, {
      cwd: workDir,
      gatewayCwd: managedCwd,
      title: wbTitle,
      status: "completed",
    })
      .then((r) => {
        if (r.synced) log(`Synced WorkBuddy session ${wbSid} to Desktop${r.dbUpdated ? " (+db)" : ""}`);
      })
      .catch((e) => log(`WorkBuddy Desktop sync skipped for ${wbSid}: ${e instanceof Error ? e.message : e}`));
  };

  return { stop, syncFinal };
}
