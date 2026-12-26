// One computer, one device record: merges duplicate machines left behind by a changed collector token,
// keeping an audit trail in machine_merges (server/server/services/device_merge.py).
import { eq, inArray, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { deviceTasks, documents, machineMerges, machines, syncState } from "../db/pulled/schema";
import { pgMs } from "../pytime";
import { invalidateMachineLookupCache } from "./device-cache";
import { normalizeDeviceName } from "./user-filter";
import { invalidateUserMachineIdsCache } from "./visibility";

export type MachineRow = typeof machines.$inferSelect;

const LOCK_KEY = 0x6d656d656e746f;
const BATCH = 200;

export function planMerges(allMachines: MachineRow[]): Array<[MachineRow, MachineRow[]]> {
  const groups = new Map<string, MachineRow[]>();
  for (const m of allMachines) {
    // An unlinked device (archived, its data kept) stays apart: folding it into the computer's current record put its
    // files back on an active device the user had unlinked it from, and it could no longer be restored (2026-12-04)
    if (m.mergedInto || !m.userId || m.isArchived) continue;
    const norm = normalizeDeviceName(m.name);
    if (!norm) continue;
    const key = `${m.userId}\0${norm}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(m);
  }
  const plans: Array<[MachineRow, MachineRow[]]> = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    members.sort((a, b) => {
      const hb = (pgMs(b.lastHeartbeat) ?? -Infinity) - (pgMs(a.lastHeartbeat) ?? -Infinity);
      if (hb !== 0) return hb;
      return (pgMs(b.createdAt) ?? -Infinity) - (pgMs(a.createdAt) ?? -Infinity);
    });
    plans.push([members[0]!, members.slice(1)]);
  }
  return plans;
}

async function moveScopedRows(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  table: typeof documents | typeof syncState,
  sourceId: string,
  targetId: string,
): Promise<[string[], string[]]> {
  const targetRows = await tx
    .select({ toolId: table.toolId, relativePath: table.relativePath })
    .from(table)
    .where(eq(table.machineId, targetId));
  const have = new Set(targetRows.map((r) => `${r.toolId}\0${r.relativePath}`));

  const sourceRows = await tx
    .select({ id: table.id, toolId: table.toolId, relativePath: table.relativePath })
    .from(table)
    .where(eq(table.machineId, sourceId));

  const movable: string[] = [];
  const kept: string[] = [];
  for (const r of sourceRows) {
    const id = String(r.id);
    if (have.has(`${r.toolId}\0${r.relativePath}`)) kept.push(id);
    else movable.push(id);
  }
  for (let i = 0; i < movable.length; i += BATCH) {
    const chunk = movable.slice(i, i + BATCH);
    if (table === documents) {
      await tx.update(documents).set({ machineId: targetId }).where(inArray(documents.id, chunk));
    } else {
      await tx
        .update(syncState)
        .set({ machineId: targetId })
        .where(inArray(syncState.id, chunk.map(Number)));
    }
  }
  return [movable, kept];
}

export interface MergedMachineSummary {
  from: string;
  into: string;
  name: string;
  moved_counts: { documents: number; sync_state: number; device_tasks: number };
  kept_counts: { documents: number; sync_state: number };
}

export async function mergeDuplicateMachines(db: Db): Promise<MergedMachineSummary[]> {
  const affectedUserIds = new Set<string>();
  const merged = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '15min'`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
    const all = await tx.select().from(machines);
    const done: MergedMachineSummary[] = [];
    for (const [keep, fold] of planMerges(all)) {
      if (keep.userId) affectedUserIds.add(keep.userId);
      for (const old of fold) {
        if (old.userId) affectedUserIds.add(old.userId);
        const [movedDocs, keptDocs] = await moveScopedRows(tx, documents, old.id, keep.id);
        const [movedSync, keptSync] = await moveScopedRows(tx, syncState, old.id, keep.id);
        const taskRows = await tx
          .select({ id: deviceTasks.id })
          .from(deviceTasks)
          .where(eq(deviceTasks.machineId, old.id));
        const taskIds = taskRows.map((r) => r.id);
        if (taskIds.length) {
          for (let i = 0; i < taskIds.length; i += BATCH) {
            await tx
              .update(deviceTasks)
              .set({ machineId: keep.id })
              .where(inArray(deviceTasks.id, taskIds.slice(i, i + BATCH)));
          }
        }
        const moved = { documents: movedDocs, sync_state: movedSync, device_tasks: taskIds };
        const kept = { documents: keptDocs, sync_state: keptSync };
        await tx.insert(machineMerges).values({
          fromMachineId: old.id,
          intoMachineId: keep.id,
          name: old.name,
          collectorTokenHash: old.collectorTokenHash,
          moved,
          kept,
        });
        await tx.update(machines).set({ mergedInto: keep.id }).where(eq(machines.id, old.id));
        done.push({
          from: old.id,
          into: keep.id,
          name: old.name,
          moved_counts: { documents: movedDocs.length, sync_state: movedSync.length, device_tasks: taskIds.length },
          kept_counts: { documents: keptDocs.length, sync_state: keptSync.length },
        });
      }
    }
    return done;
  });
  if (merged.length) {
    invalidateMachineLookupCache(db);
    if (affectedUserIds.size) {
      for (const uid of affectedUserIds) invalidateUserMachineIdsCache(uid);
    } else {
      invalidateUserMachineIdsCache();
    }
  }
  return merged;
}

export async function resolveMerged(db: Db, machine: MachineRow | null | undefined): Promise<MachineRow | null> {
  let cur: MachineRow | null = machine ?? null;
  let seen = 0;
  while (cur && cur.mergedInto && seen < 5) {
    const [next] = await db.select().from(machines).where(eq(machines.id, cur.mergedInto)).limit(1);
    cur = next ?? null;
    seen++;
  }
  return cur;
}
