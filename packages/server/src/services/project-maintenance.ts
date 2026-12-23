// Background maintenance helpers for projects: deduplication, consolidation & document reconciliation
// (server/server/services/project_maintenance.py).
import { randomUUID } from "node:crypto";

import { and, count, desc, eq, ilike, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";

import type { Db } from "../db/client";
import { documents, projects } from "../db/pulled/schema";
import { cluster } from "./cluster";
import {
  IGNORE_PROJECT_NAMES,
  isInvalidProjectName,
  isJunkOrUuidTitle,
  isJunkProject,
  prettifyProjectName,
} from "./ingest-service";

const lastReconcileTime = new Map<string, number>();
const MAX_RECONCILE_TRACK = 1000;
const RECONCILE_COOLDOWN_SEC = 120;
let lastConsolidationTime = 0;
const CONSOLIDATION_INTERVAL_SEC = 600;

export function resetReconcileCooldownForTests(): void {
  lastReconcileTime.clear();
}

function toPgTextArray(values: readonly string[]): string {
  return `{${values.map((v) => `"${v.replaceAll("\u0000", "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}

function toPgUuidArray(values: readonly string[]): string {
  return `{${values.join(",")}}`;
}

export async function consolidateProjectsIfNeeded(db: Db, force = false): Promise<void> {
  const now = Date.now() / 1000;
  if (!force && now - lastConsolidationTime < CONSOLIDATION_INTERVAL_SEC) return;
  lastConsolidationTime = now;
  if (!force && !(await cluster.tryLock("project-consolidation-due", CONSOLIDATION_INTERVAL_SEC))) return;
  const running = await cluster.mutex("project-consolidation");
  if (!running) return;
  try {
    const allProjects = await db.select().from(projects);
    for (const p of allProjects) {
      const rawName = p.slug.includes("/") ? p.slug.split("/").pop()! : p.slug;
      const stripAll = (s: string) => s.replace(/^[-_./\\"'` ]+|[-_./\\"'` ]+$/g, "");
      if (
        isInvalidProjectName(rawName) ||
        isInvalidProjectName(p.title) ||
        IGNORE_PROJECT_NAMES.has(p.title) ||
        !stripAll(p.title) ||
        !stripAll(rawName)
      ) {
        await db.update(documents).set({ projectId: null }).where(eq(documents.projectId, p.id));
        await db.delete(projects).where(eq(projects.id, p.id));
        continue;
      }

      const cleanName = rawName.replace(/^[-"'` ]+|[-"'` ]+$/g, "");
      const prettified = prettifyProjectName(cleanName).replace(/^[-"'` ]+|[-"'` ]+$/g, "");
      const cleanTitle = (p.title || "").replace(/^[-"'` ]+|[-"'` ]+$/g, "");
      const isDirty =
        prettified !== rawName ||
        p.title !== cleanTitle ||
        (p.title || "").includes('"') ||
        (p.title || "").includes("'") ||
        p.slug.includes('"') ||
        p.slug.includes("'");

      if (isDirty && !isInvalidProjectName(prettified)) {
        const canonicalSlug = `${p.toolId}/${prettified}`;
        const [canonical] = await db.select().from(projects).where(eq(projects.slug, canonicalSlug)).limit(1);
        if (canonical && canonical.id !== p.id) {
          await db.update(documents).set({ projectId: canonical.id }).where(eq(documents.projectId, p.id));
          await db.delete(projects).where(eq(projects.id, p.id));
        } else {
          await db.update(projects).set({ slug: canonicalSlug, title: prettified }).where(eq(projects.id, p.id));
        }
      }
    }

    // Deduplicate hyphen vs underscore equivalents
    const curProjs = await db.select().from(projects);
    const projBySlug = new Map(curProjs.map((p) => [p.slug, p]));
    const byEquiv = new Map<string, (typeof curProjs)[number][]>();
    for (const p of curProjs) {
      const k = `${p.toolId}|${(p.slug.split("/").pop() || "").replaceAll("-", "_").toLowerCase()}`;
      const list = byEquiv.get(k) ?? [];
      list.push(p);
      byEquiv.set(k, list);
    }

    for (const plist of byEquiv.values()) {
      if (plist.length <= 1) continue;
      const pids = plist.map((x) => x.id);
      const cntRows = await db
        .select({ pid: documents.projectId, n: count(documents.id) })
        .from(documents)
        .where(inArray(documents.projectId, pids))
        .groupBy(documents.projectId);
      const cntMap = new Map(cntRows.map((r) => [r.pid, Number(r.n ?? 0)]));
      const sorted = [...plist].sort((a, b) => (cntMap.get(b.id) ?? 0) - (cntMap.get(a.id) ?? 0));
      const canon = sorted[0]!;
      for (const redundant of sorted.slice(1)) {
        await db.update(documents).set({ projectId: canon.id }).where(eq(documents.projectId, redundant.id));
        await db.delete(projects).where(eq(projects.id, redundant.id));
        projBySlug.delete(redundant.slug);
      }
    }

    // Adopt orphaned conversation docs (bounded to recent 7d & 500 rows, projecting only metadata->>'project_hash')
    const recentSynced = sql`${documents.syncedAt} >= now() - interval '7 days'`;
    const orphaned = await db
      .select({
        id: documents.id,
        toolId: documents.toolId,
        projectHash: sql<string | null>`${documents.metadata}->>'project_hash'`,
        relativePath: documents.relativePath,
      })
      .from(documents)
      .where(and(isNull(documents.projectId), eq(documents.category, "conversation"), recentSynced))
      .orderBy(desc(documents.syncedAt))
      .limit(500);
    for (const od of orphaned) {
      let pCand = typeof od.projectHash === "string" ? od.projectHash : "";
      if (!pCand && od.relativePath.startsWith("projects/")) {
        const parts = od.relativePath.split("/");
        if (parts.length >= 3) pCand = parts[1]!;
      }
      if (pCand) {
        const prettified = prettifyProjectName(pCand);
        if (!isInvalidProjectName(prettified)) {
          const canon = projBySlug.get(`${od.toolId}/${prettified}`);
          if (canon) {
            await db.update(documents).set({ projectId: canon.id }).where(eq(documents.id, od.id));
          }
        }
      }
    }

    // Auto-heal misassigned conversation documents (bounded to recent 7d & 500 rows,
    // projecting only `metadata->>'project_hash'` and `metadata->>'project_path'`).
    const misassigned = await db
      .select({
        docId: documents.id,
        docToolId: documents.toolId,
        projectHash: sql<string | null>`${documents.metadata}->>'project_hash'`,
        projectPath: sql<string | null>`${documents.metadata}->>'project_path'`,
        curProjId: projects.id,
        curProjSlug: projects.slug,
        curProjTitle: projects.title,
      })
      .from(documents)
      .innerJoin(projects, eq(documents.projectId, projects.id))
      .where(and(eq(documents.category, "conversation"), isNotNull(documents.metadata), recentSynced))
      .orderBy(desc(documents.syncedAt))
      .limit(500);

    for (const row of misassigned) {
      let pCand = typeof row.projectHash === "string" ? row.projectHash : "";
      const projectPath = typeof row.projectPath === "string" ? row.projectPath : "";
      if (!pCand && projectPath) {
        pCand = projectPath.replaceAll("\\", "/").replace(/\/+$/, "").split("/").pop() || "";
      }
      if (!pCand) continue;
      const prettified = prettifyProjectName(String(pCand)).replace(/^[-"'` ]+|[-"'` ]+$/g, "");
      if (!prettified || isInvalidProjectName(prettified) || isJunkProject(prettified, projectPath || null)) {
        continue;
      }
      const curSlugName = (row.curProjSlug.split("/").pop() || "").toLowerCase();
      const candLower = prettified.toLowerCase();
      if (candLower !== row.curProjTitle.toLowerCase() && candLower !== curSlugName) {
        const correct = projBySlug.get(`${row.docToolId}/${prettified}`);
        if (correct && correct.id !== row.curProjId) {
          await db.update(documents).set({ projectId: correct.id }).where(eq(documents.id, row.docId));
        }
      }
    }
  } catch (e) {
    console.warn("[projects] consolidation error:", (e as Error).message);
  } finally {
    await running.release();
  }
}

export async function reconcileProjectDocuments(
  db: Db,
  targetProject: typeof projects.$inferSelect,
  targetMid: string | null = null,
  force = false,
): Promise<number> {
  const now = Date.now() / 1000;
  const last = lastReconcileTime.get(targetProject.id) ?? 0;
  if (!force && now - last < RECONCILE_COOLDOWN_SEC) return 0;
  lastReconcileTime.delete(targetProject.id);
  lastReconcileTime.set(targetProject.id, now);
  if (lastReconcileTime.size > MAX_RECONCILE_TRACK) {
    for (const [k, ts] of lastReconcileTime) {
      if (now - ts >= RECONCILE_COOLDOWN_SEC) lastReconcileTime.delete(k);
    }
    while (lastReconcileTime.size > MAX_RECONCILE_TRACK) {
      const oldest = lastReconcileTime.keys().next().value;
      if (oldest === undefined) break;
      lastReconcileTime.delete(oldest);
    }
  }
  if (!force && !(await cluster.tryLock(`reconcile:${targetProject.id}`, RECONCILE_COOLDOWN_SEC))) return 0;

  try {
    const toolId = targetProject.toolId;
    if (!toolId) return 0;
    const rawSlugName = targetProject.slug.includes("/") ? targetProject.slug.split("/").pop()! : targetProject.slug;
    const cleanTitle = prettifyProjectName(targetProject.title || rawSlugName);
    if (isInvalidProjectName(cleanTitle)) return 0;

    const candTitles = [...new Set([cleanTitle, cleanTitle.replaceAll("_", "-"), cleanTitle.replaceAll("-", "_")])].filter(
      (t) => t && !isInvalidProjectName(t),
    );
    const fragConds: SQL[] = [inArray(projects.slug, [`${toolId}/d:`, `${toolId}/c:`, `${toolId}/d`, `${toolId}/c`])];
    for (const ct of candTitles) {
      fragConds.push(
        ilike(projects.slug, `%-${ct}`),
        ilike(projects.slug, `%/${ct}`),
        ilike(projects.title, `%-${ct}`),
        ilike(projects.title, ct),
        ilike(projects.slug, `${toolId}/${ct}`),
      );
    }

    const fragRows = await db
      .select()
      .from(projects)
      .where(and(eq(projects.toolId, toolId), ne(projects.id, targetProject.id), or(...fragConds)));
    const fragIds = fragRows.map((fp) => fp.id);

    const docConds: SQL[] = [];
    for (const ct of candTitles) {
      docConds.push(
        ilike(documents.relativePath, `%/${ct}/%`),
        ilike(documents.relativePath, `%-${ct}/%`),
        sql`${documents.metadata}->>'project_hash' = ${ct}`,
        sql`${documents.metadata}->>'project_path' ILIKE ${`%${ct}`}`,
        sql`${documents.metadata}->>'project_path' ILIKE ${`%${ct}/%`}`,
        sql`${documents.metadata}->>'project_path' ILIKE ${`%${ct}\\%`}`,
      );
    }
    let adoptCond = or(...docConds)!;
    if (fragIds.length) adoptCond = or(adoptCond, inArray(documents.projectId, fragIds))!;

    const matchWhere: SQL[] = [
      eq(documents.toolId, toolId),
      eq(documents.category, "conversation"),
      fragIds.length ? or(isNull(documents.projectId), inArray(documents.projectId, fragIds))! : isNull(documents.projectId),
      adoptCond,
    ];
    if (targetMid) matchWhere.push(or(eq(documents.machineId, targetMid), isNull(documents.machineId))!);

    const docsToAdopt = await db
      .select({ id: documents.id, machineId: documents.machineId, metadata: documents.metadata })
      .from(documents)
      .where(and(...matchWhere))
      .orderBy(desc(documents.syncedAt))
      .limit(200);

    let adoptedCount = docsToAdopt.length;
    if (docsToAdopt.length) {
      const idsWithMachine: string[] = [];
      const idsNeedingMachine: string[] = [];
      for (const d of docsToAdopt) {
        if (targetMid && !d.machineId) idsNeedingMachine.push(d.id);
        else idsWithMachine.push(d.id);
      }
      if (idsWithMachine.length) {
        await db
          .update(documents)
          .set({ projectId: targetProject.id })
          .where(sql`${documents.id} = ANY(${toPgUuidArray(idsWithMachine)}::uuid[])`);
      }
      if (idsNeedingMachine.length && targetMid) {
        await db
          .update(documents)
          .set({ projectId: targetProject.id, machineId: targetMid })
          .where(sql`${documents.id} = ANY(${toPgUuidArray(idsNeedingMachine)}::uuid[])`);
      }
      const sids = [
        ...new Set(
          docsToAdopt
            .map((d) => (d.metadata && typeof d.metadata === "object" ? (d.metadata as Record<string, unknown>).session_id : null))
            .filter((s): s is string => typeof s === "string" && Boolean(s)),
        ),
      ];
      if (sids.length) {
        await db
          .update(documents)
          .set({ projectId: targetProject.id })
          .where(
            and(
              eq(documents.toolId, toolId),
              isNull(documents.projectId),
              sql`${documents.metadata}->>'session_id' = ANY(${toPgTextArray(sids)}::text[])`,
            ),
          );
      }
    }

    // Materialize missing parent conversation docs for subagents
    const subWhere: SQL[] = [
      eq(documents.projectId, targetProject.id),
      eq(documents.category, "conversation"),
      ilike(documents.relativePath, "%/subagents/%"),
    ];
    if (targetMid) subWhere.push(eq(documents.machineId, targetMid));
    const subRows = await db
      .select({
        id: documents.id,
        relativePath: documents.relativePath,
        title: documents.title,
        machineId: documents.machineId,
        syncedAt: documents.syncedAt,
        sourceModifiedAt: documents.sourceModifiedAt,
      })
      .from(documents)
      .where(and(...subWhere));

    const parentToSubs = new Map<string, typeof subRows>();
    for (const s of subRows) {
      const rp = s.relativePath || "";
      if (rp.includes("/subagents/")) {
        const parentBase = `${rp.split("/subagents/")[0]}.jsonl`;
        const list = parentToSubs.get(parentBase) ?? [];
        list.push(s);
        parentToSubs.set(parentBase, list);
      }
    }

    const parentBases = [...parentToSubs.keys()];
    if (parentBases.length) {
      const existingParents = await db
        .select({ id: documents.id, relativePath: documents.relativePath, projectId: documents.projectId })
        .from(documents)
        .where(inArray(documents.relativePath, parentBases));
      const existingByPath = new Map(existingParents.map((p) => [p.relativePath, p]));

      const existingIdsToAdopt: string[] = [];
      const missingEntries: { parentBase: string; sessionId: string; firstSub: (typeof subRows)[number] }[] = [];

      for (const [parentBase, sDocs] of parentToSubs) {
        const existing = existingByPath.get(parentBase);
        if (!existing) {
          const firstSub = sDocs[0]!;
          const sessionId = parentBase.split("/").pop()!.replace(/\.jsonl$/, "");
          missingEntries.push({ parentBase, sessionId, firstSub });
        } else if (existing.projectId !== targetProject.id) {
          existingIdsToAdopt.push(existing.id);
        }
      }

      if (existingIdsToAdopt.length) {
        await db
          .update(documents)
          .set({ projectId: targetProject.id })
          .where(sql`${documents.id} = ANY(${toPgUuidArray(existingIdsToAdopt)}::uuid[])`);
        adoptedCount += existingIdsToAdopt.length;
      }

      if (missingEntries.length) {
        const missingSids = [...new Set(missingEntries.map((e) => e.sessionId).filter(Boolean))];
        const memTitleBySid = new Map<string, string>();
        if (missingSids.length) {
          // Use indexed metadata->>'session_id' first (hits idx_documents_metadata_session_id, zero TOAST scan).
          const memByMeta = await db
            .select({
              sid: sql<string | null>`${documents.metadata}->>'session_id'`,
              title: documents.title,
            })
            .from(documents)
            .where(
              and(
                eq(documents.projectId, targetProject.id),
                eq(documents.category, "memory"),
                sql`${documents.metadata}->>'session_id' = ANY(${toPgTextArray(missingSids)}::text[])`,
              ),
            );
          for (const r of memByMeta) {
            if (r.sid && r.title && !memTitleBySid.has(r.sid)) {
              memTitleBySid.set(r.sid, r.title.trim().replaceAll("-", " "));
            }
          }

          // Fallback for memory docs referencing the session ID in text: use GIN-indexed document_search
          // instead of content ILIKE TOAST scans.
          const unmatchedSids = missingSids
            .filter((s) => !memTitleBySid.has(s) && /^[a-zA-Z0-9_-]{8,128}$/.test(s))
            .slice(0, 50);
          if (unmatchedSids.length) {
            const searchRows = (await db.execute(sql`
              SELECT s.sid, m.title
              FROM unnest(${toPgTextArray(unmatchedSids)}::text[]) AS s(sid)
              CROSS JOIN LATERAL (
                SELECT d.title
                FROM documents d
                INNER JOIN document_search ds ON ds.document_id = d.id
                WHERE d.project_id = ${targetProject.id}::uuid
                  AND d.category = 'memory'
                  AND ds.content_tsv @@ plainto_tsquery('simple', s.sid)
                LIMIT 1
              ) m
            `)) as unknown as { sid: string; title: string | null }[];
            for (const r of searchRows) {
              if (r.sid && r.title && !memTitleBySid.has(r.sid)) {
                memTitleBySid.set(r.sid, r.title.trim().replaceAll("-", " "));
              }
            }
          }
        }

        const toInsert: (typeof documents.$inferInsert)[] = [];
        for (const { parentBase, sessionId, firstSub } of missingEntries) {
          let parentTitle = memTitleBySid.get(sessionId) ?? "";
          if (!parentTitle && firstSub.title && !isJunkOrUuidTitle(firstSub.title, sessionId)) {
            parentTitle = firstSub.title;
          }
          if (!parentTitle || isJunkOrUuidTitle(parentTitle, sessionId)) {
            parentTitle = `${cleanTitle} 会话`;
          }
          toInsert.push({
            id: randomUUID(),
            projectId: targetProject.id,
            machineId: firstSub.machineId,
            toolId,
            category: "conversation",
            contentType: "jsonl",
            relativePath: parentBase,
            title: parentTitle,
            fileSizeBytes: 0,
            content: "",
            contentHash: `synthetic-${sessionId.slice(0, 8)}`,
            metadata: { session_id: sessionId, is_subagent: false, project_hash: cleanTitle, synthetic: true },
            visibility: "private",
            needsReview: false,
            embeddingStatus: "pending",
            embeddingAttempts: 0,
            knowledgeStatus: "pending",
            knowledgeAttempts: 0,
            syncedAt: firstSub.syncedAt,
            sourceModifiedAt: firstSub.sourceModifiedAt,
          });
        }
        if (toInsert.length) {
          await db.insert(documents).values(toInsert);
          adoptedCount += toInsert.length;
        }
      }
    }

    for (const fp of fragRows) {
      const [rem] = await db.select({ n: count(documents.id) }).from(documents).where(eq(documents.projectId, fp.id));
      if (!Number(rem?.n ?? 0)) {
        await db.delete(projects).where(eq(projects.id, fp.id));
      }
    }
    return adoptedCount;
  } catch {
    return 0;
  }
}
