/**
 * Shared client-side coordination for `memento_active_runs_update` broadcasts so
 * HistoryDrawer / useHistoryLiveRuns stays in sync with ActiveRunsMonitor without
 * issuing duplicate `/api/ask/runs` requests.
 */
export const ACTIVE_RUNS_UPDATE_EVENT = "memento_active_runs_update";
export const ACTIVE_RUNS_BROADCAST_FRESH_MS = 120_000;

export interface ActiveRunsBroadcastSnapshot {
  conversationIds: string[];
  at: number;
}

let lastBroadcast: ActiveRunsBroadcastSnapshot | null = null;

export function broadcastActiveRunsUpdate(conversationIds: readonly string[]): void {
  const ids = Array.from(conversationIds);
  lastBroadcast = { conversationIds: ids, at: Date.now() };
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(ACTIVE_RUNS_UPDATE_EVENT, {
        detail: { conversation_ids: ids },
      }),
    );
  }
}

export function getLastActiveRunsBroadcast(): ActiveRunsBroadcastSnapshot | null {
  return lastBroadcast;
}

export function resetActiveRunsBroadcastForTests(): void {
  lastBroadcast = null;
}
