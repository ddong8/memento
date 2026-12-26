// Slice locking, timestamps, throttling trackers & cache invalidation helpers
// extracted from ingest-service.ts.
import { and, eq, isNull, or, sql } from "drizzle-orm";

import type { Db } from "../../db/client";
import { documents, syncState } from "../../db/pulled/schema";
import { normalizeUuid } from "../../http";
import { pgMs } from "../../pytime";
import { invalidateBlueprintCopyCache } from "../business-blueprint";
import {
  dailyDatesPrefix,
  dailyDetailPrefix,
  dashboardPrefix,
  devicesStatsPrefix,
  projectBlueprintPrefix,
  projectConvPrefix,
  projectDetailPrefix,
  projectsListPrefix,
  projectTimelinePrefix,
  searchPrefix,
  userBlueprintKey,
} from "../cache-keys";
import type { StoredMessage } from "../conversation-parser";
import type { SyncStateRow } from "../project-exclusion";
import type { ExtractedTokenEvent } from "../token-usage";

export class OffsetMismatch extends Error {
  constructor(readonly expected: number) {
    super(`expected offset ${expected}`);
  }
}

export function sliceLockKey(machineId: string, toolId: string, relativePath: string): string {
  return `slice|${machineId}|${toolId}|${relativePath}`;
}

export async function lockSlice(db: Db, machineId: string, toolId: string, relativePath: string): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${sliceLockKey(machineId, toolId, relativePath)}, 0))`);
}

export type ClaimSliceResult =
  | { ok: true; claimed: [string, number] | null }
  | { ok: false; mismatch: number };

export async function claimSlice(
  db: Db,
  toolId: string,
  relativePath: string,
  machineId: string,
  mode: string,
  offset: number,
  endOffset: number,
  opts?: { alreadyLocked?: boolean; syncRow?: Pick<SyncStateRow, "lastEndOffset"> | null },
): Promise<ClaimSliceResult> {
  if (!opts?.alreadyLocked) {
    await lockSlice(db, machineId, toolId, relativePath);
  }
  if (mode !== "delta") return { ok: true, claimed: null };
  const mach = normalizeUuid(machineId);
  if (!mach) return { ok: false, mismatch: 0 };
  const [doc] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.toolId, toolId), eq(documents.relativePath, relativePath), or(eq(documents.machineId, mach), isNull(documents.machineId))))
    .limit(1);
  if (!doc) return { ok: false, mismatch: 0 };
  let st: Pick<SyncStateRow, "lastEndOffset"> | null | undefined;
  if (opts && "syncRow" in opts) {
    st = opts.syncRow;
  } else {
    const [fetched] = await db
      .select({ lastEndOffset: syncState.lastEndOffset })
      .from(syncState)
      .where(and(eq(syncState.toolId, toolId), eq(syncState.relativePath, relativePath), eq(syncState.machineId, mach)))
      .limit(1);
    st = fetched ?? null;
  }
  const end = st?.lastEndOffset ?? null;
  if (end === null || offset === end) return { ok: true, claimed: null };
  if (endOffset <= end) return { ok: true, claimed: [doc.id, end] };
  return { ok: false, mismatch: end };
}

export function latestTime(msgs: StoredMessage[]): Date | null {
  let best: Date | null = null;
  for (const m of msgs) {
    if (m.timestamp && (!best || m.timestamp.getTime() > best.getTime())) best = m.timestamp;
  }
  return best;
}

export function computeSourceTime(
  prevStr: string | null | undefined,
  category: string,
  timestamp: number | null | undefined,
  latestMsg: Date | null,
  now: Date,
  created: boolean,
): string | null | undefined {
  const cands: Date[] = [];
  if (timestamp) cands.push(new Date(timestamp * 1000));
  if (latestMsg) cands.push(latestMsg);
  if (!cands.length) {
    if (!created && category !== "conversation") return now.toISOString();
    return undefined;
  }
  const maxCand = cands.reduce((a, b) => (a.getTime() >= b.getTime() ? a : b));
  const when = maxCand.getTime() <= now.getTime() ? maxCand : now;
  let prev: Date | null = null;
  if (!(created && !timestamp) && prevStr) {
    const t = Date.parse(prevStr.includes("T") ? prevStr : prevStr.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
    if (!Number.isNaN(t)) prev = new Date(t);
  }
  return (!prev || when.getTime() > prev.getTime() ? when : prev).toISOString();
}

export function crossedCalendarDay(prevIso: string | null | undefined, nextIso: string | null | undefined): boolean {
  if (!prevIso || !nextIso) return true;
  const prevMs = pgMs(prevIso);
  const nextMs = pgMs(nextIso);
  if (prevMs === null || nextMs === null) return true;
  if (Math.floor(prevMs / 86_400_000) !== Math.floor(nextMs / 86_400_000)) return true;
  const cstOffsetMs = 8 * 3600_000;
  return Math.floor((prevMs + cstOffsetMs) / 86_400_000) !== Math.floor((nextMs + cstOffsetMs) / 86_400_000);
}

export interface DeferredTokenUsageWrite {
  toolId: string;
  documentId: string;
  machineId: string | null;
  userId: string | null;
  events: ExtractedTokenEvent[];
}

export interface IngestSideEffects {
  cachePrefixes: Set<string>;
  events: Array<{ type: string; payload: Record<string, unknown>; userId: string | null }>;
  timelineSyncs: Map<string, string>; // docId -> sid
  touchToolIds: Set<string>;
  touchProjectIds: Set<string>;
  confirmedToolIds: Set<string>;
  tokenUsageWrites: DeferredTokenUsageWrite[];
}

export function createIngestSideEffects(): IngestSideEffects {
  return {
    cachePrefixes: new Set(),
    events: [],
    timelineSyncs: new Map(),
    touchToolIds: new Set(),
    touchProjectIds: new Set(),
    confirmedToolIds: new Set(),
    tokenUsageWrites: [],
  };
}

export const TOOL_LAST_SYNC_TOUCH_MS = 60_000;
export const PROJECT_UPDATED_TOUCH_MS = 60_000;
export const SYNCED_AT_THROTTLE_MS = 60_000;
export const DOC_VERSION_THROTTLE_MS = 30 * 60_000;
const MAX_TOUCH_TRACK_ENTRIES = 2000;
export const lastToolSyncTouch = new Map<string, number>();
export const lastProjectUpdatedTouch = new Map<string, number>();
export const lastDocVersionWrite = new Map<string, number>();

export function resetDocVersionThrottleForTests(): void {
  lastDocVersionWrite.clear();
}

export function recordTouch(map: Map<string, number>, id: string, nowMs: number): void {
  map.delete(id);
  map.set(id, nowMs);
  while (map.size > MAX_TOUCH_TRACK_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function collectIngestCachePrefixes(opts: {
  userId: string;
  created: boolean;
  mode: string;
  offset: number;
  category: string;
  relativePath: string;
  machUuid: string | null;
  existingMachineId: string | null | undefined;
  existingProjectId: string | null | undefined;
  finalProjectId: string | null;
  projectCreated: boolean;
  syncRow: SyncStateRow | undefined;
  prevTimestampIso: string | null | undefined;
  nextTimestampIso: string;
}): string[] {
  const {
    userId,
    created,
    mode,
    offset,
    category,
    relativePath,
    machUuid,
    existingMachineId,
    existingProjectId,
    finalProjectId,
    projectCreated,
    syncRow,
    prevTimestampIso,
    nextTimestampIso,
  } = opts;
  const machineAssigned = Boolean(!created && machUuid && !existingMachineId);
  const isExistingDelta = !created && mode === "delta";
  const isBlueprintFile = ["CODE_BLUEPRINT.md", "PROJECT_BLUEPRINT.md", "BUSINESS_BLUEPRINT.md"].some((f) => relativePath.endsWith(f));
  const projectChanged = Boolean(!created && finalProjectId !== existingProjectId);
  const isFirstDelta = offset === 0 || !syncRow || syncRow.lastOffset === 0;
  const dayCrossed = crossedCalendarDay(prevTimestampIso, nextTimestampIso);

  // Note: `memory:stats` only queries knowledge_* / document_embeddings tables and is invalidated
  // directly when graph-service / embedding pipelines write rows, rather than on every raw ingest.
  const prefixes = [
    dailyDetailPrefix(userId),
    dashboardPrefix(userId),
    searchPrefix(userId),
  ];
  // Preserve 30-min `daily:dates` cache across same-day incremental deltas of an existing doc;
  // invalidate only on new docs, full overwrites, first delta, or calendar day rollover.
  if (!isExistingDelta || isFirstDelta || dayCrossed) {
    prefixes.push(dailyDatesPrefix(userId));
  }
  // Only bust `projects:list` when a new doc/project is created, project assignment changes,
  // device binding changes, or discovery updates tool/project inventory.
  if (created || projectCreated || projectChanged || machineAssigned || category === "discovery") {
    prefixes.push(projectsListPrefix(userId));
  }
  // Pure delta/content updates to an existing doc do not alter per-machine document counts or tool sets;
  // avoid busting devices:stats (which triggers expensive GROUP BY machine_id, tool_id) unless counts/tools can change.
  if (created || category === "discovery" || machineAssigned) {
    prefixes.push(devicesStatsPrefix(userId));
  }
  if (finalProjectId) {
    prefixes.push(
      projectConvPrefix(userId, finalProjectId),
      projectDetailPrefix(userId, finalProjectId),
      projectTimelinePrefix(userId, finalProjectId),
    );
    if (!isExistingDelta || isBlueprintFile) {
      prefixes.push(projectBlueprintPrefix(userId, finalProjectId));
    }
  }
  if (isBlueprintFile) {
    invalidateBlueprintCopyCache();
    prefixes.push(
      projectBlueprintPrefix(userId),
      projectConvPrefix(userId),
      projectDetailPrefix(userId),
      userBlueprintKey(userId),
    );
  }
  return prefixes;
}
