import {
  adoptWorkbuddySession,
  cancelWorkbuddySession,
  ensureWorkbuddyGateway,
  isWorkbuddyDirGateway,
  reapWorkbuddyGateways,
  stopWorkbuddyGateway,
  touchWorkbuddyGateway,
  workbuddyCliDir,
  type WorkbuddyGatewayHandle,
} from "../workbuddy.js";

export interface TaskSessionEntry {
  binary: string;
  sessionId?: string;
  gatewayFile?: string;
}

/**
 * Coordinates WorkBuddy directory gateways across concurrent tasks: acquiring/adopting
 * sessions, cancelling task sessions on user stop, and reaping idle or disposed gateways.
 */
export class WorkbuddyGatewayPool {
  readonly ownedGateways = new Set<string>();

  constructor(private readonly log: (message: string) => void) {}

  gatewaysInUse(sessions: ReadonlyMap<string, TaskSessionEntry>, exceptTaskId?: string): Set<string> {
    const files = new Set<string>();
    for (const [id, s] of sessions) if (id !== exceptTaskId && s.gatewayFile) files.add(s.gatewayFile);
    return files;
  }

  async acquire(
    taskId: string,
    workDir: string | undefined,
    sessionId: string,
    sessions: Map<string, TaskSessionEntry>,
  ): Promise<{ gateway: WorkbuddyGatewayHandle | null; error?: string }> {
    let error: string | undefined;
    const gateway = await ensureWorkbuddyGateway(undefined, {
      cwd: workDir,
      inUse: this.gatewaysInUse(sessions, taskId),
    }).catch((err) => {
      error = err instanceof Error ? err.message : String(err);
      this.log(`WorkBuddy gateway failed to start: ${error}`);
      return null;
    });
    if (!gateway) return { gateway: null, error };
    if (isWorkbuddyDirGateway(gateway.file)) this.ownedGateways.add(gateway.file);
    const sess = sessions.get(taskId);
    if (sess) sess.gatewayFile = gateway.file;
    if (sessionId) {
      // The shared gateway runs in the CLI dir; the session may have started in a directory gateway.
      const dir = gateway.cwd ?? workbuddyCliDir();
      await adoptWorkbuddySession(sessionId, dir)
        .then((copied) => copied && this.log(`Copied WorkBuddy session ${sessionId} to ${dir}`))
        .catch((err) => this.log(`Failed to copy WorkBuddy session: ${err instanceof Error ? err.message : String(err)}`));
    }
    this.sweepIdle(sessions);
    return { gateway };
  }

  sweepIdle(sessions: ReadonlyMap<string, TaskSessionEntry>): void {
    void reapWorkbuddyGateways(undefined, { inUse: this.gatewaysInUse(sessions) })
      .then((stopped) => {
        if (stopped.length) this.log(`Stopped ${stopped.length} idle WorkBuddy gateway(s)`);
      })
      .catch((err) => this.log(`WorkBuddy gateway sweep failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  cancelTaskSession(taskId: string, sessions: ReadonlyMap<string, TaskSessionEntry>): void {
    const sessionInfo = sessions.get(taskId);
    if (sessionInfo?.sessionId && /workbuddy|codebuddy/.test(sessionInfo.binary)) {
      this.log(`Cancelling WorkBuddy session ${sessionInfo.sessionId} for task ${taskId}`);
      void cancelWorkbuddySession(sessionInfo.sessionId, undefined, sessionInfo.gatewayFile).catch((err) =>
        this.log(`Failed to cancel WorkBuddy session: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    const gatewayFile = sessionInfo?.gatewayFile;
    if (
      process.platform === "win32" &&
      gatewayFile &&
      isWorkbuddyDirGateway(gatewayFile) &&
      !this.gatewaysInUse(sessions, taskId).has(gatewayFile)
    ) {
      void stopWorkbuddyGateway(gatewayFile).catch(() => {});
    }
  }

  touchOnFinish(gatewayFile: string | undefined): void {
    if (gatewayFile) void touchWorkbuddyGateway(gatewayFile).catch(() => {});
  }

  disposeAll(sessions: ReadonlyMap<string, TaskSessionEntry>): void {
    const dirGatewaysToStop = new Set<string>(this.ownedGateways);
    for (const sess of sessions.values()) {
      if (sess.gatewayFile && isWorkbuddyDirGateway(sess.gatewayFile)) {
        dirGatewaysToStop.add(sess.gatewayFile);
      }
    }
    this.ownedGateways.clear();
    for (const gwFile of dirGatewaysToStop) {
      void stopWorkbuddyGateway(gwFile).catch(() => {});
    }
    void reapWorkbuddyGateways(undefined, { inUse: new Set() }).catch(() => {});
  }
}
