import type { Turn } from "./turns";

export interface RunningTurnSnapshot {
  convId: string;
  startedAtSec: number;
  lastId: number;
  question: string;
  userTurn: Turn;
  assistantTurn: Turn;
  savedAtMs: number;
}

const MAX_SNAPSHOTS = 8;
const MAX_SNAPSHOT_AGE_MS = 30 * 60_000;
const START_TIME_TOLERANCE_SEC = 5;

const snapshots = new Map<string, RunningTurnSnapshot>();

function cloneTurn(turn: Turn): Turn {
  return {
    ...turn,
    ...(turn.images ? { images: [...turn.images] } : {}),
    ...(turn.attachments ? { attachments: turn.attachments.map((a) => ({ ...a })) } : {}),
    ...(turn.sources ? { sources: [...turn.sources] } : {}),
    ...(turn.toolCalls
      ? {
          toolCalls: turn.toolCalls.map((tc) => ({
            ...tc,
            ...(tc.result ? { result: { ...tc.result } } : {}),
          })),
        }
      : {}),
  };
}

/**
 * Keeps the last rendered in-flight turn and SSE frame cursor (`lastId`) when leaving an active run so switching back
 * renders instantaneously and resumes `/stream?after=lastId` without replaying hundreds of frames from 0.
 */
export function saveRunningTurnSnapshot(input: {
  convId: string;
  startedAtSec: number;
  lastId: number;
  question: string;
  userTurn: Turn;
  assistantTurn: Turn;
  nowMs?: number;
}): void {
  if (!input.convId || !Number.isFinite(input.lastId) || input.lastId <= 0) return;
  if (input.assistantTurn.role !== "assistant") return;
  const entry: RunningTurnSnapshot = {
    convId: input.convId,
    startedAtSec: input.startedAtSec,
    lastId: Math.floor(input.lastId),
    question: input.question,
    userTurn: cloneTurn(input.userTurn),
    assistantTurn: cloneTurn(input.assistantTurn),
    savedAtMs: input.nowMs ?? Date.now(),
  };
  snapshots.delete(input.convId);
  snapshots.set(input.convId, entry);
  if (snapshots.size > MAX_SNAPSHOTS) {
    const oldest = snapshots.keys().next().value;
    if (oldest !== undefined) snapshots.delete(oldest);
  }
}

export function matchRunningTurnSnapshot(
  convId: string,
  opts: {
    question: string;
    startedAtSec?: number | null;
    serverEvents?: number | null;
    nowMs?: number;
  },
): RunningTurnSnapshot | null {
  const snap = snapshots.get(convId);
  if (!snap) return null;
  const nowMs = opts.nowMs ?? Date.now();
  if (nowMs - snap.savedAtMs > MAX_SNAPSHOT_AGE_MS) {
    snapshots.delete(convId);
    return null;
  }
  if (snap.lastId <= 0) return null;
  if (opts.question && snap.question && snap.question !== opts.question) return null;
  if (
    typeof opts.startedAtSec === "number" &&
    Number.isFinite(opts.startedAtSec) &&
    opts.startedAtSec > 0 &&
    snap.startedAtSec > 0 &&
    Math.abs(snap.startedAtSec - opts.startedAtSec) > START_TIME_TOLERANCE_SEC
  ) {
    return null;
  }
  // If the server has fewer frames than our cached cursor (e.g. a brand-new run), fall back to full replay from 0.
  if (typeof opts.serverEvents === "number" && Number.isFinite(opts.serverEvents) && opts.serverEvents > 0 && snap.lastId > opts.serverEvents) {
    return null;
  }
  return {
    ...snap,
    userTurn: cloneTurn(snap.userTurn),
    assistantTurn: cloneTurn(snap.assistantTurn),
  };
}

export function clearRunningTurnSnapshot(convId?: string | null): void {
  if (!convId) return;
  snapshots.delete(convId);
}

export function clearAllRunningTurnSnapshots(): void {
  snapshots.clear();
}
